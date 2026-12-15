/**
 * Type Equality for Type-C Type System
 *
 * Type identity (spec 3.2): whether two type descriptions denote the same type.
 * Aliases are expanded and generic arguments substituted before comparing; classes
 * and opaque types are nominal, every other type is structural.
 *
 * Recursive types are compared co-inductively over *fully substituted states*: a
 * state is a reference together with its generic arguments (`GrowingA<int[]>`), never
 * a bare declaration. Each comparison of two states expands both sides and compares
 * every field, payload or member before a later revisit of the same pair of states may
 * close the obligation. Templates whose arguments grow at every level never revisit a
 * state, so their identity is established by a finite symbolic proof instead (see
 * {@link IdentityProof}). A comparison that runs out of budget, or meets a type whose
 * generic substitution ran out of depth, is rejected as unfinished: no limit is ever
 * evidence of identity.
 */

import * as ast from '../generated/ast.js';
import {
    EnumTypeDescription,
    FunctionTypeDescription,
    GenericTypeDescription,
    InterfaceTypeDescription,
    isArrayType,
    isConstType,
    isChannelType,
    isClassType,
    isCoroutineType,
    isTupleType,
    isEnumType,
    isFunctionType,
    isGenericType,
    isInterfaceType,
    isJoinType,
    isNullableType,
    isProcessType,
    isReceiverType,
    isReferenceType,
    isSenderType,
    isSelfType,
    isStringEnumType,
    isStringLiteralType,
    isStructType,
    isSubstitutionLimitError,
    isTypeGuardType,
    isVariantType,
    MethodType, flowScalar, methodExports, methodFlows, methodFresh,
    ReferenceTypeDescription,
    StructTypeDescription,
    TypeDescription,
    TypeGuardTypeDescription,
    TypeKind,
    VariantTypeDescription,
} from './type-c-types.js';
import { NormalizedInterface, normalizeInterface, RequirementOps } from './interface-requirements.js';

// ============================================================================
// Type Check Result
// ============================================================================

export interface TypeCheckResult {
    success: boolean;
    message?: string;
    /**
     * Set on a failure that is not a proven difference: the comparison could not be
     * completed (budget or substitution depth exhausted). It is still a rejection.
     */
    incomplete?: boolean;
}

function success(): TypeCheckResult {
    return { success: true };
}

function failure(message: string): TypeCheckResult {
    return { success: false, message };
}

/** A failure explained by a nested failure; keeps the nested result's `incomplete` mark. */
function because(nested: TypeCheckResult, message: string): TypeCheckResult {
    return nested.incomplete ? { success: false, message, incomplete: true } : { success: false, message };
}

/**
 * A failure whose explanation is written when it is read. A comparison of nested named
 * types fails once per level on its way out, and only the outermost explanation is read.
 */
function explained(write: () => string, unfinished?: TypeCheckResult): TypeCheckResult {
    let message: string | undefined;
    const result: TypeCheckResult = {
        success: false,
        get message(): string { return message ??= write(); },
    };
    if (unfinished?.incomplete) result.incomplete = true;
    return result;
}

// ============================================================================
// Resolve callback type
// ============================================================================

export type ResolveIfReferenceFn = (type: TypeDescription) => TypeDescription;

/**
 * What the symbolic recursive proof needs beyond resolution: building a reference to a
 * declaration with given arguments, and an opaque type variable that is equal only to
 * itself. Without it, growing recursive templates cannot be proved identical and are
 * rejected when the budget runs out.
 */
export interface IdentitySymbolics {
    createReference(declaration: ast.TypeDeclaration, genericArgs: readonly TypeDescription[]): ReferenceTypeDescription;
    createSymbol(name: string): GenericTypeDescription;
    qualify?(type: TypeDescription): TypeDescription;
    /** Concrete Self is resolved at its own owner, never by a global name rewrite. */
    contextualSelf?(type: TypeDescription): TypeDescription | undefined;
}

/**
 * Upper bound on reference expansions in one identity comparison (shared by the
 * argument comparisons and symbolic proofs it starts).
 *
 * Why it suffices for finite proofs: every expansion either reaches a state pair
 * already on the comparison path (closed co-inductively), a declaration pair already on
 * the path (closed by the symbolic relation proved for it, which needs one expansion of
 * each template per declaration pair), or a genuinely new state pair. A comparison whose
 * reachable state pairs are finite therefore needs at most one expansion per reachable
 * pair, and a growing template whose arguments stay related needs a bounded number of
 * expansions for its symbolic proof. The budget (and {@link MAX_IDENTITY_DEPTH}) is
 * reachable only by templates whose arguments grow while no argument relation covers
 * them: a type parameter that reaches no compared field and only feeds its own growing
 * recursion (`type R<T> = struct { v: int, next: R<T[]>? }` compared as `R<int>`
 * against an identical template at `<string>`, or against one growing `T?`), a pair
 * whose concrete difference lies only behind such a growing branch that is explored
 * first, or a comparison with more than this many distinct state pairs. These are
 * rejected as unfinished, never accepted. For well-formed programs the limits are
 * therefore reached by equal-shaped types only through a parameter that feeds nothing
 * but its own growth (no proof can relate those arguments), and by some different
 * types, which are then reported as unfinished rather than with the difference. Generic
 * substitution has its own depth limit (50); meeting it here is the same rejection.
 */
export const MAX_IDENTITY_EXPANSIONS = 4096;

/**
 * Upper bound on nested expansions (the length of the comparison path). A chain of
 * distinct named types this deep only arises from arguments that grow without a
 * covering relation; it is rejected as unfinished like an exhausted budget.
 */
export const MAX_IDENTITY_DEPTH = 128;

function incomplete(a: TypeDescription, b: TypeDescription, reason: string): TypeCheckResult {
    return {
        success: false,
        incomplete: true,
        message: `the comparison of '${a.toString()}' and '${b.toString()}' could not be completed (${reason}); no finite identity proof was established`,
    };
}

// ============================================================================
// State keys
// ============================================================================

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function objectId(o: object): number {
    let id = objectIds.get(o);
    if (id === undefined) {
        id = nextObjectId++;
        objectIds.set(o, id);
    }
    return id;
}

const PRIMITIVE_KINDS = new Set<TypeKind>([
    TypeKind.Uint, TypeKind.Int, TypeKind.Byte, TypeKind.F32, TypeKind.F64, TypeKind.Bool,
    TypeKind.Void, TypeKind.String, TypeKind.Null, TypeKind.Never, TypeKind.Any,
]);

interface StateKey {
    readonly key: string;
    /**
     * The key spells the whole type out of parts that are identical exactly when their
     * keys are: basic types, type parameters, arrays, nullables and named types with
     * such arguments. Two such types with one key are identical without a comparison.
     */
    readonly spelled: boolean;
    /** Spelled, and without a named type: such types are identical only with one key. */
    readonly plain: boolean;
}

/** A type description never changes its declaration, arguments or component types. */
const stateKeys = new WeakMap<TypeDescription, StateKey>();

function keyed(key: string, spelled: boolean, plain = spelled): StateKey {
    return { key, spelled, plain };
}

function computeStateKey(t: TypeDescription): StateKey {
    if (isReferenceType(t)) {
        const args = t.genericArgs.map(stateKeyOf);
        return keyed(`R${objectId(t.declaration)}<${args.map(a => a.key).join(',')}>`, args.every(a => a.spelled), false);
    }
    if (isGenericType(t)) return keyed(`G:${t.name}`, true);
    if (isArrayType(t)) {
        const element = stateKeyOf(t.elementType);
        return keyed(`${element.key}[]`, element.spelled, element.plain);
    }
    if (isNullableType(t)) {
        const base = stateKeyOf(t.baseType);
        return keyed(`${base.key}?`, base.spelled, base.plain);
    }
    if (isConstType(t)) return keyed(`const(${stateKey(t.baseType)})`, false);
    if (isStringLiteralType(t)) return keyed(`L:${JSON.stringify(t.value)}`, false);
    if (PRIMITIVE_KINDS.has(t.kind)) return keyed(t.kind, true);
    if (isClassType(t) && t.node) return keyed(`C${objectId(t.node)}<${t.genericArgs.map(stateKey).join(',')}>`, false);
    return keyed(`O${objectId(t)}`, false);
}

function stateKeyOf(t: TypeDescription): StateKey {
    let known = stateKeys.get(t);
    if (!known) {
        known = computeStateKey(t);
        stateKeys.set(t, known);
    }
    return known;
}

/**
 * A key for a fully substituted type state. Equal keys mean the same declaration with
 * syntactically the same arguments, so they denote the same type. Anything this key
 * does not spell out is keyed by object identity: keys may miss an equality (costing
 * an extra expansion) but never invent one.
 */
function stateKey(t: TypeDescription): string {
    return stateKeyOf(t).key;
}

/** Two types written out the same way, part by part: identical, with nothing to expand. */
function spelledAlike(a: TypeDescription, b: TypeDescription): boolean {
    const left = stateKeyOf(a);
    if (!left.spelled) return false;
    const right = stateKeyOf(b);
    return right.spelled && left.key === right.key;
}

/**
 * Identity where the way two types are written settles it: written alike they are
 * identical, and two types without a named type are identical only when written alike.
 * Undefined when it takes a comparison.
 */
export function identityBySpelling(a: TypeDescription, b: TypeDescription): boolean | undefined {
    if (a === b) return true;
    const left = stateKeyOf(a);
    if (!left.spelled) return undefined;
    const right = stateKeyOf(b);
    if (!right.spelled) return undefined;
    if (left.key === right.key) return true;
    return left.plain && right.plain ? false : undefined;
}

let nextSymbol = 1;

// ============================================================================
// The identity proof
// ============================================================================

interface PathEntry {
    readonly key: string;
    readonly a?: ReferenceTypeDescription;
    readonly b?: ReferenceTypeDescription;
}

/** An argument relation between two templates' parameters: pairs (i, j) with a_i = b_j. */
type ArgumentRelation = ReadonlyArray<readonly [number, number]>;

interface Hypothesis {
    readonly declA: ast.TypeDeclaration;
    readonly declB: ast.TypeDeclaration;
    readonly relation: ArgumentRelation;
}

/**
 * One identity comparison.
 *
 * Visited state: the path holds the pairs of fully substituted states currently being
 * expanded. Reaching the same pair again closes that obligation co-inductively; the pair
 * is still being compared further up, so every field of it is compared before the
 * overall answer is known, and any difference anywhere fails the whole comparison.
 *
 * Symbolic relation: when a declaration pair (A, B) recurs on the path with different
 * arguments (arguments that grow, as in `GrowingA<T[]>`), the comparison relates the
 * current arguments: the pairs (i, j) whose arguments are identical. If every parameter
 * on both sides takes part, it proves the lemma "A<X> = B<Y> for every X, Y related this
 * way" once, with fresh opaque variables for the related arguments: it expands both
 * templates, compares every field, payload and member, and closes a recursive edge back
 * to (A, B) only when the edge's arguments satisfy the same relation after substitution.
 * A field, order, qualifier or argument-transformation difference therefore fails the
 * lemma, and so does a recurring declaration pair inside the proof that no relation
 * closes: a lemma never expands symbolic states without end. A proved lemma covers the
 * current pair and every deeper one; a failed lemma is no verdict, and the comparison
 * goes on expanding concrete states within the budget.
 */
class IdentityProof {
    private readonly path: PathEntry[] = [];
    private readonly hypotheses: Hypothesis[] = [];
    private readonly failedLemmas = new Set<string>();
    /** Set once the comparison reads what a Self denotes where it stands. */
    contextual = false;

    constructor(
        private readonly resolveIfReference: ResolveIfReferenceFn,
        private readonly symbolics: IdentitySymbolics | undefined,
        public remaining: number = MAX_IDENTITY_EXPANSIONS,
        /** Expansions already open in the comparisons that started this one. */
        private readonly outerDepth: number = 0,
        /** Normalized interfaces, shared by every comparison of one identity question. */
        private readonly normalized: Map<InterfaceTypeDescription, NormalizedInterface> = new Map(),
    ) {}

    /**
     * An independent comparison sharing this one's budget (argument relations, and the
     * comparisons that normalize an interface's requirements). Its expansions count
     * towards the depth of the comparison that started it.
     */
    private equalIndependently(a: TypeDescription, b: TypeDescription): boolean {
        const sub = new IdentityProof(
            this.resolveIfReference, this.symbolics, this.remaining,
            this.outerDepth + this.path.length, this.normalized,
        );
        const result = sub.equal(a, b);
        this.remaining = sub.remaining;
        this.contextual ||= sub.contextual;
        return result.success;
    }

    private identical(a: TypeDescription, b: TypeDescription): boolean {
        return identityBySpelling(a, b) ?? this.equal(a, b).success;
    }

    equal(a: TypeDescription, b: TypeDescription): TypeCheckResult {
        // Quick reference equality check
        if (a === b) return success();

        if (isSelfType(a) || isSelfType(b)) {
            this.contextual = true;
            const left = isSelfType(a) ? this.symbolics?.contextualSelf?.(a) ?? a : a;
            const right = isSelfType(b) ? this.symbolics?.contextualSelf?.(b) ?? b : b;
            if (left !== a || right !== b) {
                if (--this.remaining < 0) return incomplete(a, b, 'contextual Self resolution exhausted');
                return this.equal(left, right);
            }
            if (!isSelfType(a) || !isSelfType(b)) return incomplete(a, b, 'Self has no concrete owner instance');
        }

        if ((isArrayType(a) || isNullableType(a) || isReferenceType(a)) && a.kind === b.kind && spelledAlike(a, b)) {
            return success();
        }

        if (isReferenceType(a) || isReferenceType(b)) {
            return this.references(a, b);
        }

        // An interface join denotes the interface combining its operands' requirements.
        const interfaceA = this.asInterfaceLike(a);
        const interfaceB = this.asInterfaceLike(b);
        if (interfaceA && interfaceB) {
            return this.interfaces(interfaceA, interfaceB);
        }

        // Different kinds are never equal
        if (a.kind !== b.kind) {
            return failure(`expected '${b.toString()}', got '${a.toString()}'`);
        }

        // Handle each type kind
        switch (a.kind) {
            // Primitive types - kind equality is sufficient
            case TypeKind.Uint:
            case TypeKind.Int:
            case TypeKind.Byte:
            case TypeKind.F32:
            case TypeKind.F64:
            case TypeKind.Bool:
            case TypeKind.Void:
            case TypeKind.String:
            case TypeKind.StringLiteral:
            case TypeKind.Null:
            case TypeKind.Never:
            case TypeKind.Any:
                return success();

            case TypeKind.StringEnum: {
                if (!isStringEnumType(a) || !isStringEnumType(b)) {
                    return failure('Expected string enum types');
                }

                // String enums are equal if they have the same values
                if (a.values.length !== b.values.length) {
                    return failure(`String enum value count mismatch: ${a.values.length} vs ${b.values.length}`);
                }

                // Check all values match (order doesn't matter for structural equality)
                const aSet = new Set(a.values);
                const bSet = new Set(b.values);

                for (const val of a.values) {
                    if (!bSet.has(val)) {
                        return failure(`String enum value "${val}" not found in target enum`);
                    }
                }
                for (const val of b.values) {
                    if (!aSet.has(val)) {
                        return failure(`String enum value "${val}" not found in source enum`);
                    }
                }

                return success();
            }

            case TypeKind.Const: {
                if (!isConstType(a) || !isConstType(b)) return failure('Expected const-qualified types');
                const key = `const:${stateKey(a.baseType)}~${stateKey(b.baseType)}`;
                if (this.path.some(p => p.key === key)) return success();
                if (this.outerDepth + this.path.length >= MAX_IDENTITY_DEPTH || --this.remaining < 0) return incomplete(a, b, 'readonly identity proof exhausted');
                this.path.push({ key });
                try {
                    const resolve = (type: TypeDescription): TypeDescription | undefined => {
                        const seen = new Set<string>();
                        while (isReferenceType(type)) {
                            const state = stateKey(type);
                            if (seen.has(state) || --this.remaining < 0) return undefined;
                            seen.add(state);
                            type = this.resolveIfReference(type);
                        }
                        return type;
                    };
                    const left = resolve(a.baseType);
                    const right = resolve(b.baseType);
                    if (!left || !right) return incomplete(a, b, 'readonly alias normalization could not be completed');
                    // Only arrays normalize component permission under a readonly view.
                    // Nominal arguments and object field contracts remain unchanged.
                    if (isArrayType(left) && isArrayType(right) && this.symbolics?.qualify) {
                        return this.equal(this.symbolics.qualify(left.elementType), this.symbolics.qualify(right.elementType));
                    }
                    return this.equal(a.baseType, b.baseType);
                } finally { this.path.pop(); }
            }

            case TypeKind.Array: {
                if (!isArrayType(a) || !isArrayType(b)) {
                    return failure('Expected array types');
                }
                const result = this.equal(a.elementType, b.elementType);
                if (!result.success) {
                    return because(result, `Array element types differ: ${result.message}`);
                }
                return success();
            }

            case TypeKind.Nullable: {
                if (!isNullableType(a) || !isNullableType(b)) {
                    return failure('Expected nullable types');
                }
                const result = this.equal(a.baseType, b.baseType);
                if (!result.success) {
                    return because(result, `Nullable base types differ: ${result.message}`);
                }
                return success();
            }

            /**
             * - Unions are only used for generic constraints, so they are never equal to other types
             * - Joins are resolved prior to reaching this point, this condition should never be reached
             */
            case TypeKind.Union:
            case TypeKind.Join:
                return failure(`Type ${a.toString()} cannot be compared for equality`);

            case TypeKind.Tuple: {
                // Two equal-arity tuples with element-wise-equal types are equal; this is
                // required for e.g. coroutine<fn() -> (T, bool)> equality.
                if (!isTupleType(a) || !isTupleType(b)) {
                    return failure('Expected tuple types');
                }
                if (a.elementTypes.length !== b.elementTypes.length) {
                    return failure(`Tuple length mismatch: ${a.elementTypes.length} vs ${b.elementTypes.length}`);
                }
                for (let i = 0; i < a.elementTypes.length; i++) {
                    const r = this.equal(a.elementTypes[i], b.elementTypes[i]);
                    if (!r.success) {
                        return because(r, `Tuple element ${i + 1} type mismatch: ${r.message}`);
                    }
                }
                return success();
            }

            case TypeKind.Struct:
                if (!isStructType(a) || !isStructType(b)) {
                    return failure('Expected struct types');
                }
                return this.structs(a, b);

            case TypeKind.Class: {
                if (!isClassType(a) || !isClassType(b)) {
                    return failure('Expected class types');
                }
                // Classes use nominal typing - must be the exact same declaration
                if (a.node && b.node && a.node === b.node) {
                    // Same declaration — but for generic classes, different instantiations
                    // (e.g. Box<u32> vs Box<i32>) need to be distinguished.
                    // Prefer genericArgs comparison when available (more reliable).
                    if (a.genericArgs.length > 0 && b.genericArgs.length > 0) {
                        if (a.genericArgs.length !== b.genericArgs.length) {
                            return failure(`Class types differ: ${a.toString()} vs ${b.toString()}`);
                        }
                        for (let i = 0; i < a.genericArgs.length; i++) {
                            const argResult = this.equal(a.genericArgs[i], b.genericArgs[i]);
                            if (!argResult.success) {
                                return because(argResult, `Class types differ: ${a.toString()} vs ${b.toString()}`);
                            }
                        }
                        return success();
                    }
                    // Fallback: compare attributes for non-generic or unsubstituted classes
                    if (a.attributes.length !== b.attributes.length) {
                        return failure(`Class types differ: ${a.toString()} vs ${b.toString()}`);
                    }
                    for (let i = 0; i < a.attributes.length; i++) {
                        const attrResult = this.equal(a.attributes[i].type, b.attributes[i].type);
                        if (!attrResult.success) {
                            return because(attrResult, `Class types differ: ${a.toString()} vs ${b.toString()}`);
                        }
                    }
                    return success();
                }
                return failure(`Class types differ: ${a.toString()} vs ${b.toString()}`);
            }

            case TypeKind.Enum:
                if (!isEnumType(a) || !isEnumType(b)) {
                    return failure('Expected enum types');
                }
                return this.enums(a, b);

            case TypeKind.Opaque:
                // Nominal: same only if same AST node
                if (a.node && b.node && a.node === b.node) {
                    return success();
                }
                return failure(`Opaque types differ: ${a.toString()} vs ${b.toString()}`);

            case TypeKind.Function:
                if (!isFunctionType(a) || !isFunctionType(b)) {
                    return failure('Expected types');
                }
                return this.functions(a, b);

            case TypeKind.Generic:
                if (!isGenericType(a) || !isGenericType(b)) {
                    return failure('Expected generic types');
                }
                return areGenericTypesEqual(a, b);

            case TypeKind.TypeGuard:
                if (!isTypeGuardType(a) || !isTypeGuardType(b)) {
                    return failure('Expected type guard types');
                }
                return this.typeGuards(a, b);

            case TypeKind.Variant:
                if (!isVariantType(a) || !isVariantType(b)) {
                    return failure('Expected variant types');
                }
                return this.variants(a, b);

            case TypeKind.Process: {
                if (!isProcessType(a) || !isProcessType(b)) {
                    return failure('Expected process types');
                }
                if (!!a.isShared !== !!b.isShared) {
                    return failure('A shared handle is not a process handle');
                }
                const result = this.equal(a.valueType, b.valueType);
                if (!result.success) {
                    return because(result, `Process value types differ: ${result.message}`);
                }
                return success();
            }

            case TypeKind.Coroutine: {
                // Compare structurally: arity, parameter types, mutability, yield type.
                // Parameter names are not part of the type identity.
                if (!isCoroutineType(a) || !isCoroutineType(b)) {
                    return failure('Expected coroutine types');
                }
                if (a.parameters.length !== b.parameters.length) {
                    return failure(`Coroutine parameter count mismatch: ${a.parameters.length} vs ${b.parameters.length}`);
                }
                for (let i = 0; i < a.parameters.length; i++) {
                    const ap = a.parameters[i];
                    const bp = b.parameters[i];
                    const paramResult = this.equal(ap.type, bp.type);
                    if (!paramResult.success) {
                        return because(paramResult, `Coroutine parameter ${i + 1} type mismatch: ${paramResult.message}`);
                    }
                    if (!!ap.flows !== !!bp.flows && !flowScalar(ap.type, this.resolveIfReference)) {
                        return failure(`Coroutine parameter ${i + 1} flow mismatch`);
                    }
                    if (ap.isMut !== bp.isMut) {
                        return failure(`Coroutine parameter ${i + 1} mutability mismatch`);
                    }
                }
                const yieldResult = this.equal(a.yieldType, b.yieldType);
                if (!yieldResult.success) {
                    return because(yieldResult, `Coroutine yield types differ: ${yieldResult.message}`);
                }
                return success();
            }

            case TypeKind.Channel: {
                if (!isChannelType(a) || !isChannelType(b)) {
                    return failure('Expected channel types');
                }
                const result = this.equal(a.elementType, b.elementType);
                if (!result.success) {
                    return because(result, `Channel element types differ: ${result.message}`);
                }
                return success();
            }

            case TypeKind.Sender: {
                if (!isSenderType(a) || !isSenderType(b)) {
                    return failure('Expected sender types');
                }
                const result = this.equal(a.elementType, b.elementType);
                if (!result.success) {
                    return because(result, `Sender element types differ: ${result.message}`);
                }
                return success();
            }

            case TypeKind.Receiver: {
                if (!isReceiverType(a) || !isReceiverType(b)) {
                    return failure('Expected receiver types');
                }
                if (!!a.isInbox !== !!b.isInbox) {
                    return failure('An inbox receive end is not a receiver view');
                }
                const result = this.equal(a.elementType, b.elementType);
                if (!result.success) {
                    return because(result, `Receiver element types differ: ${result.message}`);
                }
                return success();
            }

            case TypeKind.Self:
                return success();

            // For other complex types, fall back to string comparison
            // (This is a simplified approach; real implementation would need deeper comparison)
            default:
                if (isSubstitutionLimitError(a) || isSubstitutionLimitError(b)) {
                    return incomplete(a, b, 'generic substitution ran out of depth');
                }
                if (a.toString() === b.toString()) {
                    return success();
                }
                return failure(`Types differ: ${a.toString()} vs ${b.toString()}`);
        }
    }

    // ------------------------------------------------------------------------
    // References: alias expansion, visited states and the symbolic relation
    // ------------------------------------------------------------------------

    references(a: TypeDescription, b: TypeDescription): TypeCheckResult {
        // The same declaration denotes the same type exactly when the arguments are
        // identical. Arguments are never dropped, on a recursion edge or anywhere else.
        if (isReferenceType(a) && isReferenceType(b) && a.declaration === b.declaration) {
            if (a.genericArgs.length !== b.genericArgs.length) {
                return failure(`Generic argument count mismatch: ${a.genericArgs.length} vs ${b.genericArgs.length}`);
            }
            for (let i = 0; i < a.genericArgs.length; i++) {
                const result = this.equal(a.genericArgs[i], b.genericArgs[i]);
                if (!result.success) {
                    return because(result, `Generic argument ${i + 1} mismatch: ${result.message}`);
                }
            }
            return success();
        }

        // Different declarations, or a name against a written-out type: compare what the
        // names stand for. Nominal types (classes, opaque) stay distinct through their
        // own cases once expanded; structural types match by shape.
        const key = `${stateKey(a)}~${stateKey(b)}`;
        if (this.path.some(entry => entry.key === key)) {
            // The same pair of substituted states is being compared further up; every
            // field of it is compared there.
            return success();
        }
        if (isReferenceType(a) && isReferenceType(b)) {
            const hypothesis = this.hypotheses.find(h => h.declA === a.declaration && h.declB === b.declaration);
            if (hypothesis) {
                // Inside the proof of a lemma for this declaration pair, a recursive edge
                // closes only through the lemma's own relation; one that leaves it means
                // the lemma, as stated, does not hold.
                return this.relationHolds(hypothesis.relation, a.genericArgs, b.genericArgs)
                    ? success()
                    : failure(`recursive arguments of '${a.toString()}' and '${b.toString()}' do not keep the argument relation`);
            }
            if (this.path.some(entry => entry.a?.declaration === a.declaration && entry.b?.declaration === b.declaration)) {
                if (this.closeBySymbolicRelation(a, b)) return success();
                // A lemma is a finite proof: inside one, a recurring declaration pair that
                // no relation closes is not expanded without end; the lemma fails and the
                // concrete comparison outside it goes on.
                if (this.hypotheses.length > 0) {
                    return failure(`recursive arguments of '${a.toString()}' and '${b.toString()}' are not related by any finite proof`);
                }
            }
        }
        return this.expandAndCompare(a, b, key);
    }

    private expandAndCompare(a: TypeDescription, b: TypeDescription, key: string): TypeCheckResult {
        if (this.remaining <= 0) {
            return incomplete(a, b, `more than ${MAX_IDENTITY_EXPANSIONS} recursive expansions`);
        }
        if (this.outerDepth + this.path.length >= MAX_IDENTITY_DEPTH) {
            return incomplete(a, b, `recursive expansion nested more than ${MAX_IDENTITY_DEPTH} levels`);
        }
        this.remaining--;

        const expandedA = this.expand(a, b);
        if ('result' in expandedA) return expandedA.result;
        const expandedB = this.expand(b, a);
        if ('result' in expandedB) return expandedB.result;

        this.path.push({
            key,
            a: isReferenceType(a) ? a : undefined,
            b: isReferenceType(b) ? b : undefined,
        });
        try {
            return this.equal(expandedA.type, expandedB.type);
        } finally {
            this.path.pop();
        }
    }

    /** Follow a reference through its alias chain to the type it stands for. */
    private expand(t: TypeDescription, other: TypeDescription): { type: TypeDescription } | { result: TypeCheckResult } {
        let current = t;
        const seen = new Set<ast.TypeDeclaration>();
        while (isReferenceType(current)) {
            if (seen.has(current.declaration)) {
                return { result: failure(`'${t.toString()}' does not name a type: its definition leads back to itself`) };
            }
            seen.add(current.declaration);
            const next = this.resolveIfReference(current);
            if (next === current) {
                const otherName = isReferenceType(other) ? other.declaration.name : other.toString();
                return { result: failure(`References point to different declarations: ${current.declaration.name} vs ${otherName}`) };
            }
            current = next;
        }
        if (isSubstitutionLimitError(current)) {
            return { result: incomplete(t, other, 'generic substitution ran out of depth') };
        }
        return { type: current };
    }

    /**
     * Close the obligation a = b, where the declaration pair of a and b already recurs
     * on the path and no lemma for it is open, by proving a lemma for the current
     * arguments' relation.
     */
    private closeBySymbolicRelation(a: ReferenceTypeDescription, b: ReferenceTypeDescription): boolean {
        if (!this.symbolics) return false;

        const n = a.declaration.genericParameters?.length ?? 0;
        const m = b.declaration.genericParameters?.length ?? 0;
        if (n === 0 || m === 0 || a.genericArgs.length !== n || b.genericArgs.length !== m) return false;

        // Arguments are related on this proof's path: an argument that is itself an instance
        // of the pair being compared (`NestA<NestA<T>>`) closes on it co-inductively.
        const relation: [number, number][] = [];
        for (let i = 0; i < n; i++) {
            for (let j = 0; j < m; j++) {
                if (this.identical(a.genericArgs[i], b.genericArgs[j])) relation.push([i, j]);
            }
        }
        // Every actual argument must be related to one on the other side; an argument
        // the relation leaves out is not covered by any proof.
        const coversA = Array.from({ length: n }, (_, i) => relation.some(([x]) => x === i)).every(Boolean);
        const coversB = Array.from({ length: m }, (_, j) => relation.some(([, y]) => y === j)).every(Boolean);
        if (!coversA || !coversB) return false;

        const signature = `${objectId(a.declaration)}~${objectId(b.declaration)}:${relation.map(([i, j]) => `${i}=${j}`).join(',')}`;
        if (this.failedLemmas.has(signature)) return false;
        if (this.proveLemma(a.declaration, b.declaration, relation, n, m)) return true;
        this.failedLemmas.add(signature);
        return false;
    }

    private relationHolds(relation: ArgumentRelation, argsA: readonly TypeDescription[], argsB: readonly TypeDescription[]): boolean {
        return relation.every(([i, j]) =>
            i < argsA.length && j < argsB.length && this.identical(argsA[i], argsB[j]));
    }

    /**
     * Prove A<X> = B<Y> for all arguments related by `relation`: one opaque variable per
     * class of related parameters, both templates expanded once, every field compared,
     * recursive edges back to (A, B) closed only through the same relation.
     */
    private proveLemma(
        declA: ast.TypeDeclaration,
        declB: ast.TypeDeclaration,
        relation: ArgumentRelation,
        n: number,
        m: number,
    ): boolean {
        const symbolics = this.symbolics!;
        const parent = Array.from({ length: n + m }, (_, i) => i);
        const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
        for (const [i, j] of relation) parent[find(i)] = find(n + j);

        const symbols = new Map<number, GenericTypeDescription>();
        const symbolFor = (x: number): GenericTypeDescription => {
            const root = find(x);
            let symbol = symbols.get(root);
            if (!symbol) {
                symbol = symbolics.createSymbol(`$${nextSymbol++}`);
                symbols.set(root, symbol);
            }
            return symbol;
        };
        const refA = symbolics.createReference(declA, Array.from({ length: n }, (_, i) => symbolFor(i)));
        const refB = symbolics.createReference(declB, Array.from({ length: m }, (_, j) => symbolFor(n + j)));

        this.hypotheses.push({ declA, declB, relation });
        try {
            return this.expandAndCompare(refA, refB, `${stateKey(refA)}~${stateKey(refB)}`).success;
        } finally {
            this.hypotheses.pop();
        }
    }

    // ------------------------------------------------------------------------
    // Composite kinds
    // ------------------------------------------------------------------------

    variants(a: VariantTypeDescription, b: VariantTypeDescription): TypeCheckResult {
        // Variants are equal if they have the same constructors with the same parameter types
        if (a.constructors.length !== b.constructors.length) {
            return failure(`Variant constructor count mismatch: ${a.constructors.length} vs ${b.constructors.length}`);
        }

        for (const aConstructor of a.constructors) {
            const bConstructor = b.constructors.find(c => c.name === aConstructor.name);
            if (!bConstructor) {
                return failure(`Constructor '${aConstructor.name}' not found in target variant`);
            }

            if (aConstructor.parameters.length !== bConstructor.parameters.length) {
                return failure(`Constructor '${aConstructor.name}' parameter count mismatch`);
            }

            for (let i = 0; i < aConstructor.parameters.length; i++) {
                const aParam = aConstructor.parameters[i];
                const bParam = bConstructor.parameters[i];
                if (aParam.name !== bParam.name) {
                    return failure(`Constructor '${aConstructor.name}' parameter name mismatch: ${aParam.name} vs ${bParam.name}`);
                }
                const typeResult = this.equal(aParam.type, bParam.type);
                if (!typeResult.success) {
                    return because(typeResult, `Constructor '${aConstructor.name}' parameter '${aParam.name}' type mismatch: ${typeResult.message}`);
                }
            }
        }

        return success();
    }

    enums(a: EnumTypeDescription, b: EnumTypeDescription): TypeCheckResult {
        if (a.cases.length !== b.cases.length) {
            return failure(`Enum case count mismatch: ${a.cases.length} vs ${b.cases.length}`);
        }

        // A case without a written value takes the previous value plus one, starting at zero
        const values = (e: EnumTypeDescription) => {
            let next = 0;
            return e.cases.map(c => {
                const value = c.value ?? next;
                next = value + 1;
                return value;
            });
        };
        const aValues = values(a);
        const bValues = values(b);
        for (let i = 0; i < a.cases.length; i++) {
            const aCase = a.cases[i];
            const bCase = b.cases[i];
            if (aCase.name !== bCase.name || aValues[i] !== bValues[i]) {
                return failure(
                    `Enum case mismatch at position ${i + 1}: ${aCase.name} vs ${bCase.name}`
                );
            }
        }

        if (a.encoding && b.encoding) {
            const encodingMatch = this.equal(a.encoding, b.encoding);
            if (!encodingMatch.success) {
                return because(encodingMatch, `Enum encoding mismatch: ${encodingMatch.message}`);
            }
        } else if (a.encoding || b.encoding) {
            return failure('Enum encoding mismatch');
        }

        return success();
    }

    /**
     * An interface, or a join whose operands are all interfaces (as the interface that
     * inherits from every operand). Anything else is not interface-like.
     */
    private asInterfaceLike(t: TypeDescription): InterfaceTypeDescription | undefined {
        if (isInterfaceType(t)) return t;
        if (!isJoinType(t) || !Array.isArray(t.types) || t.types.length === 0) return undefined;
        const allInterfaces = (type: TypeDescription, seen: Set<object>): boolean => {
            let current = type;
            while (isReferenceType(current) && !seen.has(current.declaration)) {
                seen.add(current.declaration);
                const next = this.resolveIfReference(current);
                if (next === current) return false;
                current = next;
            }
            if (isInterfaceType(current)) return true;
            return isJoinType(current) && current.types.every(member => allInterfaces(member, new Set(seen)));
        };
        if (!t.types.every(member => allInterfaces(member, new Set()))) return undefined;
        return {
            kind: TypeKind.Interface,
            methods: [],
            superTypes: t.types,
            node: t.node,
            toString: () => t.toString(),
        };
    }

    private normalize(iface: InterfaceTypeDescription): NormalizedInterface {
        let result = this.normalized.get(iface);
        if (!result) {
            const ops: RequirementOps = {
                resolve: this.resolveIfReference,
                equal: (x, y) => this.equalIndependently(x, y),
            };
            result = normalizeInterface(iface, ops);
            this.normalized.set(iface, result);
        }
        return result;
    }

    /**
     * Interfaces are identical when their normalized requirement sets are: the same
     * alias groups with the same parameter types, mut flags, purity and result,
     * regardless of declaration order or of which parent declared a requirement.
     * Parameter and result types are compared on this proof's path, so a result type
     * that names the interface again closes on the pair being compared.
     */
    interfaces(a: InterfaceTypeDescription, b: InterfaceTypeDescription): TypeCheckResult {
        const na = this.normalize(a);
        const nb = this.normalize(b);
        if (na.conflicts.length > 0 || nb.conflicts.length > 0) {
            return failure(`Interface '${(na.conflicts.length > 0 ? a : b).toString()}' combines conflicting requirements for '${(na.conflicts[0] ?? nb.conflicts[0]).name}'`);
        }
        if (na.requirements.length !== nb.requirements.length) {
            return failure(`Interface requirement count mismatch: ${na.requirements.length} vs ${nb.requirements.length}`);
        }
        const used = new Set<number>();
        for (const required of na.requirements) {
            let unfinished: TypeCheckResult | undefined;
            let matched = false;
            // Overloads of one alias group differ in their parameter types. Candidates whose
            // parameters have the same written shape are tried first, so that a candidate
            // differing only behind a growing recursion does not use up the budget first.
            const requiredShape = required.method.parameters.map(p => shapeKey(p.type));
            const candidates = nb.requirements
                .map((candidate, j) => ({ candidate, j }))
                .filter(({ candidate, j }) => !used.has(j)
                    && sameNameSet(required.names, candidate.names)
                    && required.method.parameters.length === candidate.method.parameters.length)
                .map(entry => ({ ...entry, score: entry.candidate.method.parameters.filter((p, i) => shapeKey(p.type) === requiredShape[i]).length }))
                .sort((x, y) => y.score - x.score);
            for (const { candidate, j } of candidates) {
                const result = this.methodContracts(required.method, candidate.method);
                if (result.success) {
                    used.add(j);
                    matched = true;
                    break;
                }
                if (result.incomplete) unfinished = result;
            }
            if (!matched) {
                return explained(() => `Requirement '${required.names.join(' | ')}' has no identical requirement in '${b.toString()}'`, unfinished);
            }
        }
        return success();
    }

    private methodContracts(a: MethodType, b: MethodType): TypeCheckResult {
        for (let i = 0; i < a.parameters.length; i++) {
            const typeResult = this.equal(a.parameters[i].type, b.parameters[i].type);
            if (!typeResult.success) {
                return explained(() => `parameter ${i + 1} type mismatch: ${typeResult.message}`, typeResult);
            }
            if (methodFlows(a, i) !== methodFlows(b, i) && !flowScalar(a.parameters[i].type, this.resolveIfReference)) {
                return failure(`parameter ${i + 1} flow mismatch`);
            }
            if (a.parameters[i].isMut !== b.parameters[i].isMut) {
                return failure(`parameter ${i + 1} mutability mismatch`);
            }
        }
        if (methodExports(a) !== methodExports(b) || methodFresh(a) !== methodFresh(b)) {
            return failure('Receiver flow or freshness mismatch');
        }
        if (a.isPure !== b.isPure) {
            return failure(`purity mismatch`);
        }
        const resultType = this.equal(a.returnType, b.returnType);
        if (!resultType.success) {
            return explained(() => `result type mismatch: ${resultType.message}`, resultType);
        }
        return success();
    }

    structs(a: StructTypeDescription, b: StructTypeDescription): TypeCheckResult {
        if (a.fields.length !== b.fields.length) {
            return failure(`Struct field count mismatch: ${a.fields.length} vs ${b.fields.length}`);
        }

        // Stored struct identity includes declaration order as well as names and types.
        for (const [index, aField] of a.fields.entries()) {
            const bField = b.fields[index];
            if (aField.name !== bField.name) {
                return failure(`Field '${aField.name}' does not match target field '${bField.name}' at position ${index + 1}`);
            }
            const typeResult = this.equal(aField.type, bField.type);
            if (!typeResult.success) {
                return because(typeResult, `Field '${aField.name}' type mismatch: ${typeResult.message}`);
            }
        }

        return success();
    }

    functions(a: FunctionTypeDescription, b: FunctionTypeDescription): TypeCheckResult {
        if (!!a.returnsNew !== !!b.returnsNew) return failure('Fresh result mismatch');
        if (a.fnType !== b.fnType) {
            return failure(`type mismatch: ${a.fnType} vs ${b.fnType}`);
        }
        if (a.parameters.length !== b.parameters.length) {
            return failure(`Parameter count mismatch: ${a.parameters.length} vs ${b.parameters.length}`);
        }

        // Check parameter types and mutability
        for (let i = 0; i < a.parameters.length; i++) {
            const aParam = a.parameters[i];
            const bParam = b.parameters[i];

            // Check parameter type
            const typeResult = this.equal(aParam.type, bParam.type);
            if (!typeResult.success) {
                return because(typeResult, `parameter ${i + 1} type mismatch: ${typeResult.message}`);
            }

            if (!!aParam.flows !== !!bParam.flows && !flowScalar(aParam.type, this.resolveIfReference)) {
                return failure(`parameter ${i + 1} flow mismatch`);
            }
            // Check parameter mutability (must match exactly for equality)
            if (aParam.isMut !== bParam.isMut) {
                return failure(`parameter ${i + 1} mutability mismatch: ${aParam.isMut ? 'mut' : 'immutable'} vs ${bParam.isMut ? 'mut' : 'immutable'}`);
            }
        }

        // Check return type
        const returnResult = this.equal(a.returnType, b.returnType);
        if (!returnResult.success) {
            return because(returnResult, `return type mismatch: ${returnResult.message}`);
        }

        return success();
    }

    typeGuards(a: TypeGuardTypeDescription, b: TypeGuardTypeDescription): TypeCheckResult {
        // Type guards are equal if they guard the same parameter and have the same guarded type
        if (a.parameterIndex !== b.parameterIndex) {
            return failure(`Type guards reference different parameters: parameter ${a.parameterIndex} vs parameter ${b.parameterIndex}`);
        }

        const guardedTypeResult = this.equal(a.guardedType, b.guardedType);
        if (!guardedTypeResult.success) {
            return because(guardedTypeResult, `Type guard types differ: ${guardedTypeResult.message}`);
        }

        return success();
    }
}

// ============================================================================
// Entry points
// ============================================================================

/**
 * Verdicts of whole comparisons, by the two type descriptions compared. A whole
 * comparison starts with an empty path and a full budget, so its verdict depends only
 * on what the two descriptions resolve to; the caller keeps the verdicts no longer
 * than that stays the same. Only comparisons that expanded a named type are kept, and
 * none that read what a Self denotes where it stands.
 */
export type IdentityVerdicts = WeakMap<TypeDescription, WeakMap<TypeDescription, TypeCheckResult>>;

/**
 * Verdicts of whole comparisons by how the two types are written (`stateKey`, both spelled out:
 * declarations by identity, with basic types, arrays, nullables and such named types as
 * arguments). Two descriptions built apart for one written type share a verdict, so a proof that
 * uses its whole budget runs once. The caller empties the map whenever a document changes, since
 * a verdict depends on what the declarations resolve to.
 */
export type SpelledVerdicts = Map<string, TypeCheckResult>;

function spelledPair(a: TypeDescription, b: TypeDescription): string | undefined {
    const left = stateKeyOf(a);
    if (!left.spelled) return undefined;
    const right = stateKeyOf(b);
    return right.spelled ? `${left.key}~${right.key}` : undefined;
}

/**
 * Checks if two types are exactly equal (type identity, spec 3.2).
 *
 * @param a First type
 * @param b Second type
 * @param resolveIfReference Callback to resolve reference types
 * @param symbolics Needed to prove growing recursive templates identical
 * @returns TypeCheckResult with success status and optional error message
 */
export function areTypesEqual(
    a: TypeDescription,
    b: TypeDescription,
    resolveIfReference: ResolveIfReferenceFn,
    symbolics?: IdentitySymbolics,
    verdicts?: IdentityVerdicts,
    spelled?: SpelledVerdicts,
    /** The two types as written, when `a` and `b` are what they resolve to: the key of the verdict. */
    written?: readonly [TypeDescription, TypeDescription]
): TypeCheckResult {
    const known = verdicts?.get(a)?.get(b);
    if (known) return known;
    // a verdict about what two written types resolve to is another question than one about the
    // written types themselves (`Id<int>` and `Id<string>` of `type Id<T> = int`): its own keys
    const plain = spelled ? spelledPair(written?.[0] ?? a, written?.[1] ?? b) : undefined;
    const pair = plain !== undefined && written ? `resolved:${plain}` : plain;
    const kept = pair !== undefined ? spelled!.get(pair) : undefined;
    if (kept) return kept;
    const proof = new IdentityProof(resolveIfReference, symbolics);
    const result = proof.equal(a, b);
    if (pair !== undefined && proof.remaining < MAX_IDENTITY_EXPANSIONS && !proof.contextual) spelled!.set(pair, result);
    if (verdicts && proof.remaining < MAX_IDENTITY_EXPANSIONS && !proof.contextual) {
        let row = verdicts.get(a);
        if (!row) {
            row = new WeakMap();
            verdicts.set(a, row);
        }
        row.set(b, result);
    }
    return result;
}

export function areStructTypesEqual(
    a: StructTypeDescription,
    b: StructTypeDescription,
    resolveIfReference: ResolveIfReferenceFn,
    symbolics?: IdentitySymbolics
): TypeCheckResult {
    return new IdentityProof(resolveIfReference, symbolics).structs(a, b);
}

export function areFunctionTypesEqual(
    a: FunctionTypeDescription,
    b: FunctionTypeDescription,
    resolveIfReference: ResolveIfReferenceFn,
    symbolics?: IdentitySymbolics
): TypeCheckResult {
    return new IdentityProof(resolveIfReference, symbolics).functions(a, b);
}

export function areReferenceTypesEqual(
    a: ReferenceTypeDescription,
    b: ReferenceTypeDescription,
    resolveIfReference: ResolveIfReferenceFn,
    symbolics?: IdentitySymbolics
): TypeCheckResult {
    return new IdentityProof(resolveIfReference, symbolics).references(a, b);
}

/**
 * The written shape of a type with declaration names left out (`W<int[]>` and `V<int[]>`
 * share one). Only an ordering hint for trying overload candidates; never a verdict.
 */
function shapeKey(t: TypeDescription): string {
    if (isReferenceType(t)) return `R<${t.genericArgs.map(shapeKey).join(',')}>`;
    if (isArrayType(t)) return `${shapeKey(t.elementType)}[]`;
    if (isNullableType(t)) return `${shapeKey(t.baseType)}?`;
    if (isConstType(t)) return `const(${shapeKey(t.baseType)})`;
    if (isGenericType(t)) return `G:${t.name}`;
    if (PRIMITIVE_KINDS.has(t.kind)) return t.kind;
    return t.kind;
}

function sameNameSet(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every(name => b.includes(name));
}

function areGenericTypesEqual(
    a: GenericTypeDescription,
    b: GenericTypeDescription
): TypeCheckResult {
    // Generics are equal if they have the same name
    // This is correct because generic type parameters are scoped by name, not by declaration.
    // When a class Pair<A, B> is instantiated with Pair<B, A> (using method generics),
    // the class's A and the method's A represent the same type variable in that context.
    if (a.name === b.name) {
        return success();
    }
    return failure(`Generic type name mismatch: ${a.name} vs ${b.name}`);
}
