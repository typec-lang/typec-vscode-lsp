/**
 * Type Utilities for Type-C Type System
 *
 * This module provides utilities for working with types:
 * - Type comparison and equality
 * - Type compatibility and assignability
 * - Type narrowing and widening
 * - Type substitution (for generics)
 * - Type simplification and normalization
 */

import { AstNode, AstUtils } from "langium";
import * as ast from '../generated/ast.js';
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "./type-c-type-provider.js";
import {
    ClassTypeDescription,
    FloatTypeDescription,
    FunctionTypeDescription,
    IntegerTypeDescription,
    InterfaceTypeDescription,
    isAnyType,
    isArrayType,
    isConstType,
    isCoroutineType,
    isChannelType,
    isClassType,
    isEnumType,
    isErrorType,
    isFloatType,
    isFunctionType,
    isGenericType,
    isImplementationType,
    isIntegerType,
    isInterfaceType,
    isJoinType,
    isMetaEnumType,
    isNeverType,
    isNullableType,
    isNumericType,
    isOpaqueType,
    isPrimitiveType,
    isProcessType,
    isReceiverType,
    isReferenceType,
    isSelfType,
    isSenderType,
    isStringEnumType,
    isStringLiteralType,
    isStructType,
    isTupleType,
    isTypeGuardType,
    isUnionType,
    isUnsetType,
    isVariantConstructorType,
    isVariantType,
    JoinTypeDescription,
    MethodType, flowScalar, methodExports, methodFlows, methodFresh,
    ReferenceTypeDescription,
    StringEnumTypeDescription,
    StructFieldType,
    StructTypeDescription,
    TypeDescription,
    TypeKind,
    UnionTypeDescription,
    VariantConstructorTypeDescription,
    VariantTypeDescription,
    isSubstitutionLimitError,
    SUBSTITUTION_LIMIT_CAUSE
} from "./type-c-types.js";
import { TypeCTypeFactory } from "./type-factory.js";
import { decideTypeTest, type TypeTestDecision } from './type-test.js';
import {
    collectOperandSources,
    collectRequirementSources,
    coversAliasGroup,
    InterfaceRequirement,
    NormalizedInterface,
    normalizeInterface,
    normalizeRequirements,
    RequirementOps,
    RequirementSource,
} from "./interface-requirements.js";
import {
    areTypesEqual as areTypesEqualStandalone,
    areStructTypesEqual as areStructTypesEqualStandalone,
    areFunctionTypesEqual as areFunctionTypesEqualStandalone,
    areReferenceTypesEqual as areReferenceTypesEqualStandalone,
    identityBySpelling,
    type IdentitySymbolics,
    type IdentityVerdicts,
    type SpelledVerdicts,
} from "./type-equality.js";
import {
    substituteGenerics as substituteGenericsStandalone,
    type SubstitutionDeps,
    type SubstitutionState,
} from "./type-substitution.js";



/**
 * An operand of a common type that came from an unsuffixed numeric literal or `[]`, and
 * so may take another operand's type instead of its own (3.4.4 rule 3, 2.9.20).
 */
export interface CommonTypeLiteral {
    adaptsTo(target: TypeDescription): boolean;
}

// ============================================================================
// Type Check Result
// ============================================================================

/**
 * Result of a type checking operation.
 * Contains success status and optional error message.
 */
export interface TypeCheckResult {
    /** Whether the type check succeeded */
    success: boolean;
    /** Optional error message explaining why the check failed */
    message?: string;
    /** A failure because the comparison could not be completed, not a proven difference */
    incomplete?: boolean;
    /** A matching signature asks for more access than its interface grants. */
    permissionMismatch?: boolean;
}

/**
 * Creates a successful type check result.
 */
export function success(): TypeCheckResult {
    return { success: true };
}

/**
 * Creates a failed type check result with an error message.
 */
export function failure(message: string, incomplete = false): TypeCheckResult {
    return { success: false, message, ...(incomplete ? { incomplete: true } : {}) };
}

export function permissionFailure(method: MethodType): TypeCheckResult {
    return {
        success: false,
        permissionMismatch: true,
        message: `method '${method.names[0]}' does not satisfy the interface's mutation, flow or freshness contract`
    };
}

interface LemmaStatement {
    readonly fromRef: ReferenceTypeDescription;
    readonly toRef: ReferenceTypeDescription;
}

export class TypeCTypeUtils {
    // Lazy, due to circular dependencies
    readonly typeProvider: () => TypeCTypeProvider;
    readonly typeFactory: TypeCTypeFactory;
    readonly pendingChecks: Array<{ from: TypeDescription; to: TypeDescription }> = [];
    
    /**
     * Tracks reference types currently being resolved during substitution.
     * This prevents infinite recursion when substituteGenerics tries to resolve
     * a reference that is already being substituted.
     *
     * Key: A unique identifier for the reference (declaration + generic args)
     */
    private readonly resolvingReferences = new Set<string>();

    /** Dependencies for the standalone substitution engine. */
    private readonly substitutionDeps: SubstitutionDeps;
    /** Mutable depth tracking state for the substitution engine. */
    private readonly substitutionState: SubstitutionState;

    constructor(services: TypeCServices) {
        this.typeProvider = () => services.typing.TypeProvider;
        this.typeFactory = services.typing.TypeFactory;

        // Initialize substitution engine dependencies (bound lazily where needed)
        this.substitutionDeps = {
            typeFactory: this.typeFactory,
            isTypeBasic: (type) => this.isTypeBasic(type),
            areTypesEqual: (a, b) => this.areTypesEqual(a, b),
            resolveReference: (type) => this.typeProvider().resolveReference(type),
            resolvingReferences: this.resolvingReferences,
            normalizingAliases: new Set<object>(),
            eagerlyCheckedDeclarations: new Set<object>(),
            pendingChecks: this.pendingChecks,
            addPendingCheck: (from, to) => this.addPendingCheck(from, to),
            removePendingCheck: (from, to) => this.removePendingCheck(from, to),
        };
        this.substitutionState = { depth: 0, maxDepth: 150 };
    }

    // ============================================================================
    // Type Resolution Helper
    // ============================================================================

    /**
     * Resolves a type if it's a reference type (one level), otherwise returns as-is.
     *
     * Note: When reporting errors, use the original type for better error messages
     * (avoids printing large resolved structs instead of the original type name).
     *
     * @param type The type to potentially resolve
     * @returns The resolved type if it was a reference, otherwise the original type
     */
    resolveIfReference(type: TypeDescription): TypeDescription {
        return isReferenceType(type) ? this.typeProvider().resolveReference(type) : type;
    }

    /** A constructor test without arguments takes them from the same source variant. */
    contextualizeConstructorType(source: TypeDescription, target: TypeDescription): TypeDescription {
        if (!isVariantConstructorType(target) || target.genericArgs.length || !target.variantDeclaration) return target;
        const seen = new Set<ast.TypeDeclaration>();
        while (isReferenceType(source) || isNullableType(source) || isConstType(source)) {
            if (isNullableType(source) || isConstType(source)) { source = source.baseType; continue; }
            if (source.declaration === target.variantDeclaration && source.genericArgs.length) {
                return this.typeFactory.createVariantConstructorType(target.baseVariant, target.constructorName,
                    target.parentConstructor, source.genericArgs, target.node, target.variantDeclaration);
            }
            if (seen.has(source.declaration)) return target;
            seen.add(source.declaration);
            source = this.resolveIfReference(source);
        }
        if (isVariantConstructorType(source) && source.variantDeclaration === target.variantDeclaration && source.genericArgs.length) {
            return this.typeFactory.createVariantConstructorType(target.baseVariant, target.constructorName,
                target.parentConstructor, source.genericArgs, target.node, target.variantDeclaration);
        }
        return target;
    }

    /** Membership is distinct from numeric conversion and mutation permission. */
    decideTypeTest(source: TypeDescription, target: TypeDescription): TypeTestDecision {
        return decideTypeTest(source, target, this);
    }

    /** Resolve concrete contextual Self without treating an implementation view as a class. */
    typeTestContext(type: TypeDescription): TypeDescription | undefined {
        if (isSelfType(type)) {
            const context = this.typeProvider().selfContextType(type);
            if (!context || !isClassType(context)) return undefined;
            type = context;
        }
        if (isClassType(type) && type.genericArgs.length === 0) {
            const declaration = type.node?.$container;
            if (declaration && ast.isTypeDeclaration(declaration) && declaration.genericParameters.length) {
                return this.typeFactory.createReferenceType(declaration,
                    declaration.genericParameters.map(p => this.typeProvider().getType(p)), type.node);
            }
        }
        return type;
    }

    private selfOwner(node: AstNode): AstNode | undefined {
        return AstUtils.getContainerOfType(node,
            n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isInterfaceType(n));
    }

    /** Nested class/interface/impl contracts bind their Self independently. */
    containsOwnedSelf(node: AstNode, context: AstNode): boolean {
        const owner = this.selfOwner(context);
        return !!owner && AstUtils.streamAst(node).some(n => ast.isSelfType(n) && this.selfOwner(n) === owner);
    }

    /** Specialize only the owner's type syntax, never independent declaration bodies. */
    specializeOwnedSelf(type: TypeDescription, replacement: TypeDescription, context = type.node): TypeDescription {
        const owner = context && this.selfOwner(context);
        if (!owner) return type;
        return this.mapSignatureSelf(type, self => self.node && this.selfOwner(self.node) === owner ? replacement : self);
    }

    private mapSignatureSelf(type: TypeDescription, replace: (self: TypeDescription) => TypeDescription): TypeDescription {
        const memo = new Map<TypeDescription, TypeDescription>();
        const f = this.typeFactory;
        const visit = (type: TypeDescription): TypeDescription => {
            const previous = memo.get(type);
            if (previous) return previous;
            // Normally only references can close a cycle. Preserve an explicit
            // unfinished result if an internal description instead cycles inline.
            memo.set(type, f.createErrorType('Cyclic inline Self signature', SUBSTITUTION_LIMIT_CAUSE, type.node));
            // References are boundaries: only their explicit arguments belong to this
            // signature. An independent interface has its own abstract Self binder.
            let result = type;
            if (isSelfType(type)) {
                result = replace(type);
            } else if (isReferenceType(type)) result = f.createReferenceType(type.declaration, type.genericArgs.map(visit), type.node);
            else if (isConstType(type)) result = f.createConstType(visit(type.baseType), type.node);
            else if (isNullableType(type)) result = f.createNullableType(visit(type.baseType), type.node);
            else if (isArrayType(type)) result = f.createArrayType(visit(type.elementType), type.node);
            else if (isTupleType(type)) result = f.createTupleType(type.elementTypes.map(visit), type.node);
            else if (isUnionType(type)) result = f.createUnionType(type.types.map(visit), type.node);
            else if (isJoinType(type)) result = f.createJoinType(type.types.map(visit), type.node);
            else if (isStructType(type)) result = f.createStructType(type.fields.map(p => ({ ...p, type: visit(p.type) })), type.isAnonymous, type.node);
            else if (isFunctionType(type)) result = f.createFunctionType(type.parameters.map(p => ({ ...p, type: visit(p.type) })), visit(type.returnType), type.fnType, type.genericParameters, type.node, type.returnsNew);
            else if (isCoroutineType(type)) result = f.createCoroutineType(type.parameters.map(p => ({ ...p, type: visit(p.type) })), visit(type.yieldType), type.node);
            else if (isChannelType(type)) result = f.createChannelType(visit(type.elementType), type.node);
            else if (isSenderType(type)) result = f.createSenderType(visit(type.elementType), type.node);
            else if (isReceiverType(type)) result = f.createReceiverType(visit(type.elementType), type.node, type.isInbox);
            else if (isProcessType(type)) result = f.createProcessType(visit(type.valueType), type.node, type.isShared);
            else if (isTypeGuardType(type)) result = f.createTypeGuardType(type.parameterName, type.parameterIndex, visit(type.guardedType), type.node);
            // Class/interface/impl bodies introduce another binder and are not visited.
            if (result !== type && type.errors) result = { ...result, errors: type.errors };
            memo.set(type, result);
            return result;
        };
        return visit(type);
    }

    private methodSelfOwners(method: MethodType): ReadonlySet<AstNode> {
        const owner = method.node && this.selfOwner(method.node);
        return new Set(method.selfOwners ?? (owner ? [owner] : []));
    }

    containsMethodSelf(type: TypeDescription, method: MethodType): boolean {
        const owners = this.methodSelfOwners(method);
        let found = false;
        this.mapSignatureSelf(type, self => {
            if (self.node && owners.has(this.selfOwner(self.node)!)) found = true;
            return self;
        });
        return found;
    }

    specializeMethodSlot(type: TypeDescription, replacement: TypeDescription, method: MethodType): TypeDescription {
        const owners = this.methodSelfOwners(method);
        return this.mapSignatureSelf(type, self =>
            self.node && owners.has(this.selfOwner(self.node)!) ? replacement : self);
    }

    /** Inherited arguments and the declaring method can bind the same receiver Self. */
    specializeMethodSelf(method: MethodType, receiver: TypeDescription): MethodType {
        return { ...method,
            parameters: method.parameters.map(p => ({ ...p, type: this.specializeMethodSlot(p.type, receiver, method) })),
            returnType: this.specializeMethodSlot(method.returnType, receiver, method) };
    }

    /** Which coalescing value paths the left type permits; unknowns retain both. */
    coalescingSide(type: TypeDescription): 'left' | 'right' | 'both' {
        const resolved = this.resolveDeepIfReference(this.accessType(type));
        if (resolved.kind === TypeKind.Null) return 'right';
        if (isNullableType(resolved) || isGenericType(resolved) || isReferenceType(resolved) || isErrorType(resolved) ||
            resolved.kind === TypeKind.Any || resolved.kind === TypeKind.Unset) return 'both';
        return 'left';
    }

    /** `type` with every const qualification written in it removed, also inside contained types. */
    withoutConst(type: TypeDescription): TypeDescription {
        const memo = new Map<TypeDescription, TypeDescription>();
        const f = this.typeFactory;
        const visit = (type: TypeDescription): TypeDescription => {
            const previous = memo.get(type);
            if (previous) return previous;
            memo.set(type, type);
            let result = type;
            if (isConstType(type)) result = visit(type.baseType);
            else if (isReferenceType(type)) {
                const resolved = this.resolveDeepIfReference(type);
                if (resolved !== type && this.isConstQualified(resolved)) result = visit(resolved);
                else {
                    const args = type.genericArgs.map(visit);
                    if (args.some((arg, i) => arg !== type.genericArgs[i])) result = f.createReferenceType(type.declaration, args, type.node);
                }
            }
            else if (isNullableType(type)) result = f.createNullableType(visit(type.baseType), type.node);
            else if (isArrayType(type)) result = f.createArrayType(visit(type.elementType), type.node);
            else if (isTupleType(type)) result = f.createTupleType(type.elementTypes.map(visit), type.node);
            else if (isUnionType(type)) result = f.createUnionType(type.types.map(visit), type.node);
            else if (isStructType(type)) result = f.createStructType(type.fields.map(p => ({ ...p, type: visit(p.type) })), type.isAnonymous, type.node);
            else if (isFunctionType(type)) result = f.createFunctionType(type.parameters.map(p => ({ ...p, type: visit(p.type) })), visit(type.returnType), type.fnType, type.genericParameters, type.node, type.returnsNew);
            else if (isCoroutineType(type)) result = f.createCoroutineType(type.parameters.map(p => ({ ...p, type: visit(p.type) })), visit(type.yieldType), type.node);
            else if (isChannelType(type)) result = f.createChannelType(visit(type.elementType), type.node);
            else if (isSenderType(type)) result = f.createSenderType(visit(type.elementType), type.node);
            else if (isReceiverType(type)) result = f.createReceiverType(visit(type.elementType), type.node, type.isInbox);
            else if (isProcessType(type)) result = f.createProcessType(visit(type.valueType), type.node, type.isShared);
            memo.set(type, result);
            return result;
        };
        return visit(type);
    }

    /**
     * True when `from` does not fit `to` only because fitting it would discard a const
     * qualification, also one inside a contained type (3.7.1).
     */
    discardsOnlyConst(from: TypeDescription, to: TypeDescription): boolean {
        const source = this.resolveIfReference(from);
        const target = this.resolveIfReference(to);
        if (this.isAssignable(source, target).success) return false;
        const bare = this.withoutConst(source);
        return bare !== source && this.isAssignable(this.resolveIfReference(bare), target).success;
    }

    /** Persistent referent permission, independent of fixed bindings and invocation effects. */
    isConstQualified(type: TypeDescription): boolean {
        const resolved = this.resolveDeepIfReference(type);
        return isConstType(resolved) || (isNullableType(resolved) && isConstType(this.resolveDeepIfReference(resolved.baseType)));
    }

    /** Permission of a value alternative, not of fields inside a mutable container. */
    hasConstAlternative(type: TypeDescription, seen = new Set<TypeDescription>()): boolean {
        const resolved = this.typeFactory.qualifierBase(type);
        if (seen.has(resolved)) return true; // a recursive alias cannot establish permission
        const next = new Set(seen).add(resolved);
        if (isConstType(resolved)) return true;
        if (isNullableType(resolved)) return this.hasConstAlternative(resolved.baseType, next);
        if (isUnionType(resolved)) return resolved.types.some(t => this.hasConstAlternative(t, next));
        if (isGenericType(resolved) && resolved.constraint) return this.hasConstAlternative(resolved.constraint, next);
        return false;
    }

    /** A destination must represent every restriction, including independent origins. */
    canReceiveReadOnly(source: TypeDescription, target: TypeDescription, independent: boolean): boolean {
        if (!this.hasConstAlternative(target)) return false;
        return this.isAssignable(independent ? this.typeFactory.createConstType(source) : source, target).success;
    }

    /**
     * The type an argument meets in a parameter (the compiler's `arg_receiver`, 3.7): a
     * read-only value given to a parameter without `mut` meets the const view of the
     * parameter's type, as the call only reads it; any other value meets the parameter's type.
     * The same holds for an operand of an operator method, an index, a `[]=` value and the
     * right side of a compound assignment.
     */
    argumentReceiver(argument: TypeDescription, parameter: { readonly isMut: boolean }, parameterType: TypeDescription, kept = false): TypeDescription {
        return !parameter.isMut && (this.hasConstAlternative(argument) || (!kept && this.holdsReadOnly(argument)))
            ? this.typeFactory.createConstType(parameterType) : parameterType;
    }

    /**
     * An array whose elements are read-only (the compiler's `sem_holds_readonly`): a slice, a
     * spread or a literal of const values. A parameter without `mut` takes it in its const form,
     * as it takes the const array itself; an array's own methods keep their arguments
     * (`kept`), so they do not.
     */
    holdsReadOnly(type: TypeDescription): boolean {
        let t = this.resolveDeepIfReference(type);
        if (isNullableType(t)) t = this.resolveDeepIfReference(t.baseType);
        return isArrayType(t) && (this.hasConstAlternative(t.elementType) || this.holdsReadOnly(t.elementType));
    }

    /**
     * What is read out of a value of type `from` (a field, an element, a field a spread
     * copies): the const view of `result` when `from` is read-only (the compiler's
     * `read_through`, 3.7), `result` otherwise.
     */
    readThrough(from: TypeDescription, result: TypeDescription): TypeDescription {
        return this.isConstQualified(from) ? this.typeFactory.createConstType(result) : result;
    }

    /** Strip only the access wrapper for lookup, retaining nominal arguments and slot types. */
    accessType(type: TypeDescription): TypeDescription {
        const resolved = this.resolveDeepIfReference(type);
        if (isConstType(resolved)) return resolved.baseType;
        if (isNullableType(resolved) && this.isConstQualified(resolved)) {
            return this.typeFactory.createNullableType(this.accessType(resolved.baseType));
        }
        return type;
    }

    /**
     * A runtime test changes shape, never the permission of a surviving alternative.
     * Keep alternatives separate: const A | B narrowed to a distinct nominal B is B,
     * while a common interface can still denote the const A. Only a proved disjoint
     * nominal class excludes a source here; uncertain overlaps retain permission.
     * Ordinary conversions do not select alternatives and retain every restriction.
     */
    preserveConstInView(source: TypeDescription, view: TypeDescription, selectsAlternatives = true): TypeDescription {
        const protectedShapes: TypeDescription[] = [];
        const collect = (type: TypeDescription, seen: Set<TypeDescription>, readonly = false): void => {
            const resolved = this.typeFactory.qualifierBase(type);
            if (seen.has(resolved) || isErrorType(resolved)) {
                protectedShapes.push(this.typeFactory.createAnyType());
                return;
            }
            const next = new Set(seen).add(resolved);
            if (isConstType(resolved)) collect(resolved.baseType, next, true);
            else if (isNullableType(resolved)) collect(resolved.baseType, next, readonly);
            else if (isUnionType(resolved)) resolved.types.forEach(t => collect(t, next, readonly));
            else if (isGenericType(resolved) && resolved.constraint) collect(resolved.constraint, next, readonly);
            else if (readonly) protectedShapes.push(resolved);
        };
        collect(source, new Set());
        if (protectedShapes.length === 0) return view;
        const project = (type: TypeDescription, seen: Set<TypeDescription>): TypeDescription => {
            const resolved = this.typeFactory.qualifierBase(type);
            if (seen.has(resolved)) return this.typeFactory.createErrorType('Cannot project permission through a recursive union alias');
            const next = new Set(seen).add(resolved);
            if (isConstType(resolved)) return type;
            if (isNullableType(resolved)) return this.typeFactory.createNullableType(project(resolved.baseType, next));
            if (isUnionType(resolved)) return this.typeFactory.createUnionType(resolved.types.map(t => project(t, next)));
            const mayBeConst = !selectsAlternatives || protectedShapes.some(shape => !(isClassType(shape) && isClassType(resolved) &&
                ast.isClassType(shape.node) && ast.isClassType(resolved.node) && shape.node !== resolved.node));
            return mayBeConst ? this.typeFactory.createConstType(type) : type;
        };
        return project(view, new Set());
    }

    /** Runtime shape overlap is existential for unions; qualifiers are not runtime tags. */
    hasRuntimeTypeRelationship(from: TypeDescription, to: TypeDescription): boolean {
        const visited = new Map<TypeDescription, Set<TypeDescription>>();
        const relate = (a: TypeDescription, b: TypeDescription): boolean => {
            a = this.typeFactory.qualifierBase(a);
            b = this.typeFactory.qualifierBase(b);
            const prior = visited.get(a) ?? new Set<TypeDescription>();
            // An unresolved cyclic shape cannot establish that a runtime test always fails.
            if (prior.has(b) || isErrorType(a) || isErrorType(b)) return true;
            visited.set(a, prior);
            prior.add(b);
            try {
                if (isConstType(a) || isNullableType(a)) return relate(a.baseType, b);
                if (isConstType(b) || isNullableType(b)) return relate(a, b.baseType);
                if (isGenericType(a)) return !a.constraint || relate(a.constraint, b);
                if (isGenericType(b)) return !b.constraint || relate(a, b.constraint);
                if (isUnionType(a)) return a.types.some(t => relate(t, b));
                if (isUnionType(b)) return b.types.some(t => relate(a, t));
                return this.canCastTypes(a, b).success || this.canCastTypes(b, a).success;
            } finally {
                // A repeated sibling is not recursion and must retain its own verdict.
                prior.delete(b);
            }
        };
        return relate(from, to);
    }

    /**
     * Resolves a type through the full alias chain until a concrete
     * (non-reference) type is reached. Use this when you need the
     * underlying type kind (e.g., for type-kind dispatch with isClassType,
     * isInterfaceType, etc.) through multi-level aliases.
     *
     * @param type The type to potentially resolve
     * @returns The fully resolved concrete type, or the original type if not a reference
     */
    resolveDeepIfReference(type: TypeDescription): TypeDescription {
        return isReferenceType(type) ? this.resolveReferenceChain(type) : type;
    }

    /**
     * The type a pattern reads its subject as (2.11): a type parameter bounded by a variant,
     * an enum or a struct holds a value of that bound in every instance, so it is matched as
     * the bound. Any other type is returned unchanged.
     */
    patternSubject(type: TypeDescription): TypeDescription {
        let current = type;
        for (let i = 0; i < 8; i++) {
            const resolved = this.resolveDeepIfReference(current);
            if (!isGenericType(resolved) || !resolved.constraint) return type;
            const bound = this.resolveDeepIfReference(resolved.constraint);
            if (isVariantType(bound) || isEnumType(bound) || isStructType(bound)) return resolved.constraint;
            if (!isGenericType(bound)) return type;
            current = resolved.constraint;
        }
        return type;
    }

    /**
     * Resolves chained reference aliases until a non-reference type is reached.
     * Handles cycle detection and a depth limit of 64.
     */
    resolveReferenceChain(type: TypeDescription): TypeDescription {
        let current = type;
        // A state is a declaration with its arguments: `Id<Id<int>>` passes `Id` twice.
        const seenStates = new Set<string>();
        const MAX_REFERENCE_RESOLUTION_DEPTH = 64;

        for (let i = 0; i < MAX_REFERENCE_RESOLUTION_DEPTH && isReferenceType(current); i++) {
            const state = current.toString();
            if (seenStates.has(state)) {
                break;
            }
            seenStates.add(state);

            const resolved = this.typeProvider().resolveReference(current);
            if (resolved === current) {
                break;
            }
            current = resolved;
        }

        return current;
    }

    /**
     * Resolves a type if it's a generic type with a constraint, otherwise returns the type as-is.
     * This is a convenience helper for constraint-based member access and operator resolution.
     *
     * When a generic type parameter has a constraint (e.g., T: ComparableObject),
     * this method returns the constraint type to enable member access on the generic.
     *
     * This mimics Java's bounded type parameter behavior where constrained generics
     * can access members/methods defined in their bounds.
     *
     * @param type The type to potentially resolve
     * @returns The constraint type if it was a generic with constraint, otherwise the original type
     *
     * @example
     * ```
     * // T: ComparableObject
     * resolveIfGeneric(T) → ComparableObject
     * // T (no constraint)
     * resolveIfGeneric(T) → T
     * // u32 (not generic)
     * resolveIfGeneric(u32) → u32
     * ```
     */
    resolveIfGeneric(type: TypeDescription): TypeDescription {
        return isGenericType(type) && type.constraint ? type.constraint : type;
    }

    // ============================================================================
    // Pending Type Checks (for handling circular references)
    // ============================================================================

    /**
     * Recursive assignability through growing generic arguments.
     *
     * A pending check is a pair of substituted states, so `Box<int>` against `Get<int>`
     * never stands in for `Box<int[]>` against `Get<int[]>`. When the same declaration
     * pair recurs with different arguments (a method of `C<T>` returning `C<T[]>` where
     * `I<T>` expects `I<T[]>`), the arguments are related (pairs of identical arguments),
     * and if the relation covers every argument on both sides, the lemma "every state
     * pair related this way fits" is proved once with opaque type variables: both
     * templates are expanded and compared, and a recursive edge back to the declaration
     * pair closes only when its arguments satisfy the same relation. Otherwise the
     * comparison goes on expanding, and one that nests more than
     * {@link MAX_RECURSIVE_ASSIGNABILITY_DEPTH} recurring pairs is rejected as unfinished.
     */
    private readonly assignabilityHypotheses: Array<{
        readonly fromDecl: ast.TypeDeclaration;
        readonly toDecl: ast.TypeDeclaration;
        readonly relation: ReadonlyArray<readonly [number, number]>;
    }> = [];

    /** Nesting of pending checks beyond which a recurring, unproved comparison is rejected. */
    static readonly MAX_RECURSIVE_ASSIGNABILITY_DEPTH = 128;

    private static nextAssignabilitySymbol = 1;

    /** The declaration and arguments of a reference or class state. */
    private declarationState(type: TypeDescription): { decl: ast.TypeDeclaration; args: readonly TypeDescription[] } | undefined {
        if (isReferenceType(type)) return { decl: type.declaration, args: type.genericArgs };
        if (isClassType(type)) {
            const container = type.node?.$container;
            if (ast.isTypeDeclaration(container) && container.definition === type.node) {
                return { decl: container, args: type.genericArgs };
            }
        }
        return undefined;
    }

    private closeRecursiveAssignability(from: TypeDescription, to: ReferenceTypeDescription): TypeCheckResult | undefined {
        const fromState = this.declarationState(from);
        if (!fromState) return undefined;
        const toDecl = to.declaration;
        const related = (relation: ReadonlyArray<readonly [number, number]>, x: readonly TypeDescription[], y: readonly TypeDescription[]) =>
            relation.every(([i, j]) => i < x.length && j < y.length && this.areIdentical(x[i], y[j]));

        const hypothesis = this.assignabilityHypotheses.find(h => h.fromDecl === fromState.decl && h.toDecl === toDecl);
        if (hypothesis) {
            // Inside the lemma for this declaration pair, a recursive edge closes only
            // through the lemma's relation; one that leaves it fails the lemma.
            return related(hypothesis.relation, fromState.args, to.genericArgs)
                ? success()
                : failure(`recursive arguments of '${from.toString()}' and '${to.toString()}' do not keep the argument relation`);
        }

        const recurring = this.pendingChecks.some(pair =>
            this.declarationState(pair.from)?.decl === fromState.decl && isReferenceType(pair.to) && pair.to.declaration === toDecl);
        if (!recurring) return undefined;

        const n = fromState.decl.genericParameters?.length ?? 0;
        const m = toDecl.genericParameters?.length ?? 0;
        if (n > 0 && m > 0 && fromState.args.length === n && to.genericArgs.length === m) {
            const relation: [number, number][] = [];
            for (let i = 0; i < n; i++) {
                for (let j = 0; j < m; j++) {
                    if (this.areIdentical(fromState.args[i], to.genericArgs[j])) relation.push([i, j]);
                }
            }
            const covers = Array.from({ length: n }, (_, i) => relation.some(([x]) => x === i)).every(Boolean)
                && Array.from({ length: m }, (_, j) => relation.some(([, y]) => y === j)).every(Boolean);
            if (covers && this.proveAssignabilityLemma(fromState.decl, toDecl, relation, n, m)) {
                return success();
            }
        }

        if (this.pendingChecks.length > TypeCTypeUtils.MAX_RECURSIVE_ASSIGNABILITY_DEPTH) {
            return failure(`the comparison of '${from.toString()}' and '${to.toString()}' could not be completed (recursive arguments keep changing); no finite proof was established`, true);
        }
        return undefined;
    }

    /**
     * The lemmas stated by the recursive comparison in progress, by declaration pair and
     * relation. They go with the last pending check.
     */
    private lemmaStatements: Map<ast.TypeDeclaration, Map<ast.TypeDeclaration, Map<string, LemmaStatement>>> | undefined;

    /**
     * The two symbolic states of a lemma: each declaration applied to opaque type
     * variables, one per class of related parameters. A lemma for a declaration pair is
     * never open twice at once, so a recursive comparison that meets the same lemma at
     * every level states it with the same two states each time.
     */
    private lemmaStatement(
        fromDecl: ast.TypeDeclaration,
        toDecl: ast.TypeDeclaration,
        relation: ReadonlyArray<readonly [number, number]>,
        n: number,
        m: number,
    ): LemmaStatement {
        let byRelation: Map<string, LemmaStatement> | undefined;
        if (this.pendingChecks.length > 0) {
            this.lemmaStatements ??= new Map();
            let byTarget = this.lemmaStatements.get(fromDecl);
            if (!byTarget) {
                byTarget = new Map();
                this.lemmaStatements.set(fromDecl, byTarget);
            }
            byRelation = byTarget.get(toDecl);
            if (!byRelation) {
                byRelation = new Map();
                byTarget.set(toDecl, byRelation);
            }
        }
        const signature = relation.map(([i, j]) => `${i}=${j}`).join(',');
        const stated = byRelation?.get(signature);
        if (stated) return stated;

        const parent = Array.from({ length: n + m }, (_, i) => i);
        const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
        for (const [i, j] of relation) parent[find(i)] = find(n + j);
        const symbols = new Map<number, TypeDescription>();
        const symbolFor = (x: number) => {
            const root = find(x);
            let symbol = symbols.get(root);
            if (!symbol) {
                symbol = this.typeFactory.createGenericType(`$${TypeCTypeUtils.nextAssignabilitySymbol++}`);
                symbols.set(root, symbol);
            }
            return symbol;
        };
        const statement: LemmaStatement = {
            fromRef: this.typeFactory.createReferenceType(fromDecl, Array.from({ length: n }, (_, i) => symbolFor(i))),
            toRef: this.typeFactory.createReferenceType(toDecl, Array.from({ length: m }, (_, j) => symbolFor(n + j))),
        };
        byRelation?.set(signature, statement);
        return statement;
    }

    private proveAssignabilityLemma(
        fromDecl: ast.TypeDeclaration,
        toDecl: ast.TypeDeclaration,
        relation: ReadonlyArray<readonly [number, number]>,
        n: number,
        m: number,
    ): boolean {
        const { fromRef, toRef } = this.lemmaStatement(fromDecl, toDecl, relation, n, m);

        this.assignabilityHypotheses.push({ fromDecl, toDecl, relation });
        try {
            const resolvedFrom = this.typeProvider().resolveReference(fromRef);
            const resolvedTo = this.typeProvider().resolveReference(toRef);
            return this.isAssignable(resolvedFrom, resolvedTo).success;
        } finally {
            this.assignabilityHypotheses.pop();
        }
    }

    /**
     * Tracks type pairs currently being checked for assignability.
     * This prevents infinite recursion when checking circular/recursive types.
     *
     * Example: when checking if Array is assignable to Container:
     * - Check if Array.slice() -> Array is assignable to Container.slice() -> Container
     * - This requires checking if Array is assignable to Container again (circular!)
     * - By tracking this pair, we can assume compatibility and break the cycle
     */
    isPendingCheck(from: TypeDescription, to: TypeDescription): boolean {
        return this.pendingChecks.some(pair =>
            this.areSameTypeForCycleDetection(pair.from, from) &&
            this.areSameTypeForCycleDetection(pair.to, to)
        );
    }

    /**
     * Checks if two types are the same state for cycle detection purposes: the same
     * declaration with identical generic arguments. A declaration alone is never a
     * state, so `Box<int>` against an interface does not stand in for `Box<string>`.
     */
    private areSameTypeForCycleDetection(a: TypeDescription, b: TypeDescription): boolean {
        // Quick identity check
        if (a === b) return true;

        const sameArguments = (x: readonly TypeDescription[], y: readonly TypeDescription[]) =>
            x.length === y.length && x.every((arg, i) => this.areIdentical(arg, y[i]));

        // For reference types, compare by declaration and generic args
        if (isReferenceType(a) && isReferenceType(b)) {
            return a.declaration === b.declaration && sameArguments(a.genericArgs, b.genericArgs);
        }

        // Classes: the same declaration instantiated with identical arguments
        if (isClassType(a) && isClassType(b)) {
            return a.node !== undefined && a.node === b.node && sameArguments(a.genericArgs, b.genericArgs);
        }

        // Interfaces: the same declaration with an identical substituted contract
        if (isInterfaceType(a) && isInterfaceType(b)) {
            return a.node !== undefined && a.node === b.node && this.areTypesEqual(a, b).success;
        }

        // Type parameters: the same declaration
        if (isGenericType(a) && isGenericType(b)) {
            return a.declaration !== undefined && a.declaration === b.declaration && a.name === b.name;
        }

        // Default: use strict equality
        return false;
    }

    addPendingCheck(from: TypeDescription, to: TypeDescription): void {
        this.pendingChecks.push({ from, to });
    }

    removePendingCheck(from: TypeDescription, to: TypeDescription): void {
        const index = this.pendingChecks.findIndex(pair => pair.from === from && pair.to === to);
        if (index !== -1) {
            this.pendingChecks.splice(index, 1);
        }
        if (this.pendingChecks.length === 0) {
            this.identityVerdicts = undefined;
            this.lemmaStatements = undefined;
        }
    }

    // ============================================================================
    // Type Equality (delegates to standalone functions in type-equality.ts)
    // ============================================================================

    /** Lets identity prove growing recursive templates with opaque type variables. */
    private readonly identitySymbolics: IdentitySymbolics = {
        createReference: (declaration, genericArgs) => this.typeFactory.createReferenceType(declaration, genericArgs),
        createSymbol: (name) => this.typeFactory.createGenericType(name),
        qualify: (type) => this.typeFactory.createConstType(type),
        contextualSelf: (type) => isSelfType(type) ? this.typeTestContext(type) : undefined,
    };

    private readonly resolveForIdentity = (t: TypeDescription) => this.resolveIfReference(t);

    /**
     * Identity verdicts of the recursive comparison in progress. One level of such a
     * comparison asks for the identity of the same two states several times, and each
     * answer is a whole comparison of its own. The verdicts live while a check is
     * pending and go when the last one ends.
     */
    private identityVerdicts: IdentityVerdicts | undefined;

    /** Verdicts by how the two types are written, kept until a document changes (`forgetIdentityVerdicts`). */
    private readonly spelledVerdicts: SpelledVerdicts = new Map();

    /** A document changed: what a declaration resolves to may differ. */
    forgetIdentityVerdicts(): void {
        this.spelledVerdicts.clear();
    }

    /**
     * `written`: the two types as the program writes them, when `a` and `b` are what they resolve
     * to. A resolved type is a new description each time, so the verdict is kept by the written pair.
     */
    areTypesEqual(a: TypeDescription, b: TypeDescription, written?: readonly [TypeDescription, TypeDescription]): TypeCheckResult {
        if (this.resolvingReferences.size > 0 || this.substitutionState.depth > 0) {
            return areTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics);
        }
        if (this.pendingChecks.length === 0) {
            return areTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics, undefined, this.spelledVerdicts, written);
        }
        this.identityVerdicts ??= new WeakMap();
        return areTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics, this.identityVerdicts, this.spelledVerdicts, written);
    }

    /** Identity as a yes or no, without the explanation of a difference. */
    private areIdentical(a: TypeDescription, b: TypeDescription): boolean {
        return identityBySpelling(a, b) ?? this.areTypesEqual(a, b).success;
    }

    areStructTypesEqual(a: StructTypeDescription, b: StructTypeDescription): TypeCheckResult {
        return areStructTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics);
    }

    areFunctionTypesEqual(a: FunctionTypeDescription, b: FunctionTypeDescription): TypeCheckResult {
        return areFunctionTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics);
    }

    areReferenceTypesEqual(a: ReferenceTypeDescription, b: ReferenceTypeDescription): TypeCheckResult {
        return areReferenceTypesEqualStandalone(a, b, this.resolveForIdentity, this.identitySymbolics);
    }

    // ============================================================================
    // Type Compatibility (Assignability)
    // ============================================================================

    /**
     * Checks if a value of type 'from' can be assigned to a variable of type 'to'.
     * This implements subtyping rules for Type-C.
     *
     * @param from Source type
     * @param to Target type
     * @returns TypeCheckResult with success status and optional error message
     */
    isAssignable(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        // A class-owned Self denotes that exact owner instance, including its
        // generic arguments. Resolve it before abstract Self compatibility rules.
        const contextualFrom = isSelfType(from) ? this.typeTestContext(from) ?? from : from;
        const contextualTo = isSelfType(to) ? this.typeTestContext(to) ?? to : to;
        if (contextualFrom !== from || contextualTo !== to) return this.isAssignable(contextualFrom, contextualTo);

        // Check if we're already checking this type pair (circular reference detection)
        // If so, assume compatibility to break the cycle (TypeScript-style approach)
        if (this.isPendingCheck(from, to)) {
            return success();
        }

        // Exact equality
        const equalityResult = this.areTypesEqual(from, to);
        if (equalityResult.success) {
            return success();
        }
        let unresolved = equalityResult.incomplete ? equalityResult : undefined;

        // Any type accepts everything, everything is assignable to Any
        if (isAnyType(to)) return success();
        if (isAnyType(from)) return success();

        // Never type is assignable to everything
        if (isNeverType(from)) return success();

        // Nothing is assignable to Never
        if (isNeverType(to)) return failure(`Cannot assign ${from.toString()} to never type`);

        // A type whose generic substitution ran out of depth is an unfinished comparison,
        // not a recovery sentinel: reject it.
        if (isSubstitutionLimitError(from) || isSubstitutionLimitError(to)) {
            return failure(`the comparison of '${from.toString()}' and '${to.toString()}' could not be completed (generic substitution ran out of depth); no finite proof was established`, true);
        }

        // Error types propagate
        if (isErrorType(from) || isErrorType(to)) return success();

        // Unset types - treat as assignable for now (they should be resolved)
        if (isUnsetType(from) || isUnsetType(to)) return success();

        // Self type assignability:
        // - Self → Self: always compatible (contextual placeholders)
        // - ImplementationType → Self: valid (impl body returning `this` as Self)
        // - Self → Interface/Class: valid if Self's target types satisfy the target
        if (isSelfType(from) && isSelfType(to)) return success();

        if (isSelfType(to) && isImplementationType(from) && to.node &&
            this.selfOwner(to.node) === from.node) return success();

        if (isSelfType(from)) {
            const resolvedTo = this.resolveIfReference(to);
            for (const targetType of from.targetTypes) {
                const resolvedTarget = this.resolveIfReference(targetType);
                const result = this.isAssignable(resolvedTarget, resolvedTo);
                if (result.success) {
                    return success();
                }
                if (result.incomplete) unresolved = result;
            }
        }

        // A value satisfying Self's required interfaces is not thereby the
        // hidden implementing/adopting type. Only the forward capability relation
        // above is valid; arbitrary values cannot use those bounds to enter Self.

        // CRITICAL: Generic types with constraints are assignable to their constraints
        // This enables passing constrained generics to methods expecting the constraint type
        // Example: fn<T: ComparableObject>(a: T, b: T) -> a.eq(b) where eq expects ComparableObject
        if (isGenericType(from) && from.constraint) {
            // Resolve both constraint and target in case they're reference types. The pair is
            // pending while the bound is compared, so a bound that leads back to the parameter
            // (`T: Shape<T>` against `interface { fn next() -> Cycle }`) closes on it.
            const resolvedConstraint = this.resolveIfReference(from.constraint);
            const resolvedTo = this.resolveIfReference(to);
            this.addPendingCheck(from, to);
            this.addPendingCheck(from, resolvedTo);
            let constraintResult: TypeCheckResult;
            try {
                constraintResult = this.isAssignable(resolvedConstraint, resolvedTo);
            } finally {
                this.removePendingCheck(from, resolvedTo);
                this.removePendingCheck(from, to);
            }
            if (constraintResult.success) {
                return success();
            }
            if (constraintResult.incomplete) unresolved = constraintResult;
            // If constraint didn't match, continue with other checks
        }

        // Numeric promotions
        if (isNumericType(from) && isNumericType(to)) {
            return this.isNumericPromotionValid(from, to);
        }

        // String literal to string enum: check if literal value is in enum
        if (isStringLiteralType(from) && isStringEnumType(to)) {
            if (to.values.includes(from.value)) {
                return success();
            }
            return failure(`String literal "${from.value}" is not assignable to ${to.values.map(v => `"${v}"`).join(' | ')}`);
        }

        // String literal to string: always valid (string literal is a subtype of string)
        if (isStringLiteralType(from) && to.kind === TypeKind.String) {
            return success();
        }

        // String enum to string: always valid (string enum is a subtype of string)
        if (isStringEnumType(from) && to.kind === TypeKind.String) {
            return success();
        }

        // String enum to string literal: only if enum has exactly that value
        if (isStringEnumType(from) && isStringLiteralType(to)) {
            // This is generally not assignable unless the enum is a single-value enum
            if (from.values.length === 1 && from.values[0] === to.value) {
                return success();
            }
            return failure(`String enum ${from.values.map(v => `"${v}"`).join(' | ')} is not assignable to literal "${to.value}"`);
        }

        // Resolve aliases at qualifier boundaries before structural/storage dispatch.
        // Otherwise an alias of const T can look like an unqualified target reference.
        if (isReferenceType(from) || isReferenceType(to)) {
            const source = this.resolveDeepIfReference(from);
            const target = this.resolveDeepIfReference(to);
            if (this.isConstQualified(source) || this.isConstQualified(target) || isUnionType(source) || isUnionType(target)) {
                if (source !== from || target !== to) return this.isAssignable(source, target);
            }
        }

        // Null can be assigned to nullable types
        if (from.kind === TypeKind.Null && isNullableType(to)) {
            return success();
        }

        // Both nullable: T? can be assigned to U? if T can be assigned to U
        // This handles cases like u32[]? -> u32?[]? (nullable array with non-nullable elements
        // to nullable array with nullable elements)
        if (isNullableType(from) && isNullableType(to)) {
            return this.isAssignable(this.resolveIfReference(from.baseType), this.resolveIfReference(to.baseType));
        }

        // T can be assigned to T?
        if (isNullableType(to)) {
            return this.isAssignable(from, this.resolveIfReference(to.baseType));
        }

        // Union type handling
        if (isUnionType(from)) {
            // All union members must be assignable to target
            for (const t of from.types) {
                const result = this.isAssignable(t, to);
                if (!result.success) {
                    return failure(`Union member ${t.toString()} is not assignable to ${to.toString()}: ${result.message}`, result.incomplete);
                }
            }
            return success();
        }

        if (isUnionType(to)) {
            // Source must be assignable to at least one union member
            for (const t of to.types) {
                const result = this.isAssignable(from, t);
                if (result.success) {
                    return success();
                }
                if (result.incomplete) unresolved = result;
            }
            return failure(unresolved?.message ?? `${from.toString()} is not assignable to any member of union ${to.toString()}`, !!unresolved);
        }

        if (isConstType(to)) {
            const source = isConstType(from) ? from.baseType : from;
            const sourceBase = this.resolveDeepIfReference(source);
            const targetBase = this.resolveDeepIfReference(to.baseType);
            if (isArrayType(sourceBase) && isArrayType(targetBase)) {
                // This adds readonly access, never an element-supertype view.
                return this.areTypesEqual(this.typeFactory.createConstType(sourceBase.elementType),
                    this.typeFactory.createConstType(targetBase.elementType));
            }
            return this.isAssignable(source, to.baseType);
        }
        if (isConstType(from)) return failure(`Const reference '${from.toString()}' cannot escape into mutable type '${to.toString()}'`);

        // Array element type compatibility: an element is a mutable position, so the
        // element types must be the same (structurally, for structs) — see
        // isInvariantPositionAssignable
        if (isArrayType(from) && isArrayType(to)) {
            const elementResult = this.isFreshLiteral(from)
                ? this.isAssignable(from.elementType, to.elementType)
                : this.isInvariantPositionAssignable(from.elementType, to.elementType);
            if (!elementResult.success) {
                return failure(`Array element types are not compatible: ${elementResult.message}`, elementResult.incomplete);
            }
            return success();
        }

        // Channel → Sender/Receiver assignability (one-way, invariant in T)
        if (isChannelType(from) && isSenderType(to)) {
            const result = this.areTypesEqual(from.elementType, to.elementType);
            if (!result.success) {
                return failure(`Channel element type '${from.elementType.toString()}' is not equal to sender element type '${to.elementType.toString()}'`, result.incomplete);
            }
            return success();
        }
        if (isChannelType(from) && isReceiverType(to) && !to.isInbox) {
            const result = this.areTypesEqual(from.elementType, to.elementType);
            if (!result.success) {
                return failure(`Channel element type '${from.elementType.toString()}' is not equal to receiver element type '${to.elementType.toString()}'`, result.incomplete);
            }
            return success();
        }

        // Process assignability (invariant in T)
        if (isProcessType(from) && isProcessType(to)) {
            if (!!from.isShared !== !!to.isShared) {
                return failure(`'${from.toString()}' does not fit '${to.toString()}': a shared handle is not a process handle`);
            }
            const result = this.areTypesEqual(from.valueType, to.valueType);
            if (!result.success) {
                return failure(`Process value types differ: ${result.message}`, result.incomplete);
            }
            return success();
        }

        // Channel/Sender/Receiver self-assignability (invariant in T)
        if (isChannelType(from) && isChannelType(to)) {
            const result = this.areTypesEqual(from.elementType, to.elementType);
            if (!result.success) {
                return failure(`Channel element types differ: ${result.message}`, result.incomplete);
            }
            return success();
        }
        if (isSenderType(from) && isSenderType(to)) {
            const result = this.areTypesEqual(from.elementType, to.elementType);
            if (!result.success) {
                return failure(`Sender element types differ: ${result.message}`, result.incomplete);
            }
            return success();
        }
        if (isReceiverType(from) && isReceiverType(to)) {
            if (!!from.isInbox !== !!to.isInbox) {
                return failure(`'${from.toString()}' does not fit '${to.toString()}': an inbox receive end is not a receiver view`);
            }
            const result = this.areTypesEqual(from.elementType, to.elementType);
            if (!result.success) {
                return failure(`Receiver element types differ: ${result.message}`, result.incomplete);
            }
            return success();
        }

        // Tuple assignability
        if (isTupleType(from) && isTupleType(to)) {
            if (from.elementTypes.length !== to.elementTypes.length) {
                return failure(`Tuple length mismatch: ${from.elementTypes.length} vs ${to.elementTypes.length}`);
            }
            for (let i = 0; i < from.elementTypes.length; i++) {
                const result = this.isAssignable(from.elementTypes[i], to.elementTypes[i]);
                if (!result.success) {
                    return failure(`Tuple element ${i + 1} is not assignable: ${result.message}`, result.incomplete);
                }
            }
            return success();
        }

        // Struct assignability (structural typing)
        // Handle both direct structs and join types that resolve to structs
        const fromStruct = this.asStructType(from);
        const toStruct = this.asStructType(to);
        
        if (fromStruct && toStruct) {
            return this.isStructAssignable(fromStruct, toStruct);
        }

        // Struct to named struct reference (structural typing)
        // Anonymous struct {x: 5.0, y: 10.0} can be assigned to Point if structurally compatible
        if (fromStruct && isReferenceType(to)) {
            // Resolve the reference to get the actual struct type (deep to handle alias chains)
            const resolvedTo = this.resolveDeepIfReference(to);
            const toResolvedStruct = this.asStructType(resolvedTo);
            
            if (toResolvedStruct) {
                // Both are structs - use structural typing
                return this.isStructAssignable(fromStruct, toResolvedStruct);
            }
            
            // If reference doesn't resolve to a struct, not compatible
            return failure(`Cannot assign struct to non-struct type '${to.toString()}'`);
        }

        // Type guard to boolean compatibility
        // (x: unknown) => x is string is assignable to (x: unknown) => boolean
        if (isTypeGuardType(from) && to.kind === TypeKind.Bool) {
            return success();
        }

        // Boolean to type guard compatibility
        // (x: unknown) => boolean is assignable to (x: unknown) => x is T
        // This allows functions that return boolean expressions to be used as type guards
        if (from.kind === TypeKind.Bool && isTypeGuardType(to)) {
            return success();
        }

        // Type guard to any/unknown compatibility
        if (isTypeGuardType(from) && isAnyType(to)) {
            return success();
        }

        // Type guard to type guard compatibility
        // Same parameter index and compatible guarded types
        if (isTypeGuardType(from) && isTypeGuardType(to)) {
            if (from.parameterIndex !== to.parameterIndex) {
                return failure(`Type guards reference different parameters: parameter ${from.parameterIndex} vs parameter ${to.parameterIndex}`);
            }
            
            // A guard fits a guard whose claimed type its own claim fits (3.3.4): the claim is
            // a fact about the tested value, so `is int` fits `is int?` with nothing converted.
            const guardedTypeResult = this.isAssignable(from.guardedType, to.guardedType);
            if (!guardedTypeResult.success) {
                return failure(`Type guard guarded types are not compatible: ${guardedTypeResult.message}`, guardedTypeResult.incomplete);
            }
            
            return success();
        }

        // Function assignability (contravariant in parameters, covariant in return type)
        // Handle both direct function types and references to function types
        const fromFunc = isFunctionType(from) ? from :
                        this.resolveIfReference(from);
        const toFunc = isFunctionType(to) ? to :
                      this.resolveIfReference(to);
        
        if (fromFunc && isFunctionType(fromFunc) && toFunc && isFunctionType(toFunc)) {
            return this.isFunctionAssignable(fromFunc, toFunc);
        }

        // String enum to string enum: check if all values in 'from' are in 'to'
        if (isStringEnumType(from) && isStringEnumType(to)) {
            // All values in 'from' must be present in 'to'
            for (const value of from.values) {
                if (!to.values.includes(value)) {
                    return failure(`String enum value "${value}" from ${from.toString()} is not in target enum ${to.toString()}`);
                }
            }
            return success();
        }

        // Join (intersection) type handling
        if (isJoinType(from)) {
            // At least one join member must be assignable to target
            for (const t of from.types) {
                const result = this.isAssignable(t, to);
                if (result.success) {
                    return success();
                }
                if (result.incomplete) unresolved = result;
            }
            return failure(unresolved?.message ?? `No member of intersection ${from.toString()} is assignable to ${to.toString()}`, !!unresolved);
        }

        if (isJoinType(to)) {
            // Source must be assignable to all join members
            for (const t of to.types) {
                const result = this.isAssignable(from, t);
                if (!result.success) {
                    return failure(`${from.toString()} is not assignable to intersection member ${t.toString()}: ${result.message}`, result.incomplete);
                }
            }
            return success();
        }

        // Class/Interface subtyping
        if (isClassType(from) && isClassType(to)) {
            // Classes use nominal typing — delegate to areTypesEqual which handles
            // both node identity AND attribute comparison for generic instantiations
            return this.areTypesEqual(from, to);
        }
        
        // Handle class to reference type (which may resolve to an interface)
        // This is critical for: fn serialize() = this, where 'this' is class type
        // and interface expects 'Serializable' (a ReferenceType)
        if (isClassType(from) && isReferenceType(to)) {
            // Check if we're already checking this pair (circular reference detection)
            if (this.isPendingCheck(from, to)) {
                return success(); // Assume compatibility to break the cycle
            }
            const recursive = this.closeRecursiveAssignability(from, to);
            if (recursive) return recursive;
            
            // Add to pending checks before recursing
            this.addPendingCheck(from, to);
            
            try {
                const resolvedTo = this.typeProvider().resolveReference(to);
                // Recursively check if class is assignable to the resolved type
                return this.isAssignable(from, resolvedTo);
            } finally {
                this.removePendingCheck(from, to);
            }
        }
        
        // Handle class to interface (including join types that resolve to interfaces)
        const toInterface = this.asInterfaceType(to);
        if (isClassType(from) && toInterface) {
            // The conformance check records the pair of states it is checking, so a
            // method result leading back to the same class and interface closes on it.
            // A pending check of the class against some other target is no evidence.
            return this.isClassAssignableToInterface(from, toInterface);
        }

        // Handle interface to interface (including join types)
        const fromInterface = this.asInterfaceType(from);
        if (fromInterface && toInterface) {
            return this.isInterfaceAssignableToInterface(fromInterface, toInterface);
        }

        // Variant constructor assignability
        // A variant constructor (e.g., Result.Ok<i32, never>) is assignable to its base variant
        // with compatible generic arguments (e.g., Result<i32, string>)
        //
        // Key rules:
        // 1. Result.Ok<i32, never> <: Result<i32, E> for any E (never is compatible with any type)
        // 2. Result.Ok<i32, string> <: Result<i32, string> (exact match)
        // 3. Result.Ok<i32, string> is NOT assignable to Result.Err<i32, string> (different constructors)
        if (isVariantConstructorType(from)) {
            // Target can be either a VariantType or a ReferenceType pointing to a variant
            if (isVariantType(to)) {
                return this.isVariantConstructorAssignableToVariant(from, to);
            }
            if (isReferenceType(to)) {
                return this.isVariantConstructorAssignableToVariantRef(from, to);
            }
        }

        // Variant constructor to variant constructor assignability
        // Result.Ok<i32, never> <: Result.Ok<i32, string> (never is compatible)
        // Result.Ok<i32, string> is NOT assignable to Result.Err<i32, string> (different constructors)
        if (isVariantConstructorType(from) && isVariantConstructorType(to)) {
            return this.isVariantConstructorAssignableToVariantConstructor(from, to);
        }

        // Variant type to variant type assignability (CRITICAL for covariance!)
        // variant { Ok(value: i32), Err(message: never) } <: variant { Ok(value: i32), Err(message: string) }
        // This happens when Result<i32, never> and Result<i32, string> are both resolved to VariantTypes
        if (isVariantType(from) && isVariantType(to)) {
            return this.isVariantAssignableToVariant(from, to);
        }

        // Reference type assignability
        // Result<i32, never> <: Result<i32, string> (never is compatible with any type)
        if (isReferenceType(from) && isReferenceType(to)) {
            return this.isReferenceAssignableToReference(from, to);
        }

        // Resolve type alias references as a fallback before giving up.
        // This handles cases like `i32[]` vs `List<i32>` (where List<T> = T[]),
        // or any other type alias that wasn't caught by the specific checks above.
        {
            // A name whose alias chain leads back to itself names no type (2.3.3); that is
            // reported at its declaration, not at each use.
            if (this.isCyclicAlias(from) || this.isCyclicAlias(to)) return success();
            const resolvedFrom = this.resolveIfReference(from);
            const resolvedTo = this.resolveIfReference(to);
            if (resolvedFrom !== from || resolvedTo !== to) {
                return this.isAssignable(resolvedFrom, resolvedTo);
            }
        }

        // Default: not assignable
        return failure(unresolved?.message ?? `${from.toString()} is not assignable to ${to.toString()}`, !!unresolved);
    }

    /** The reference's alias chain leads back to a declaration already on it. */
    private isCyclicAlias(type: TypeDescription): boolean {
        const seen = new Set<ast.TypeDeclaration>();
        let current = type;
        while (isReferenceType(current)) {
            if (seen.has(current.declaration)) return true;
            seen.add(current.declaration);
            const next = this.resolveIfReference(current);
            if (next === current) return false;
            current = next;
        }
        return false;
    }

    /** Numbers never convert implicitly (3.3.6): a number fits only its own type. */
    isNumericPromotionValid(from: IntegerTypeDescription | FloatTypeDescription, to: IntegerTypeDescription | FloatTypeDescription): TypeCheckResult {
        if (from.kind === to.kind) {
            return success();
        }
        return failure(`Cannot implicitly convert ${from.toString()} to ${to.toString()}`);
    }

    isStructAssignable(from: StructTypeDescription, to: StructTypeDescription): TypeCheckResult {
        // A stored struct exposes an ordered prefix; construction may arrange fresh fields.
        for (const [index, toField] of to.fields.entries()) {
            const fromField = this.isFreshLiteral(from)
                ? from.fields.find(f => f.name === toField.name)
                : from.fields[index]?.name === toField.name ? from.fields[index] : undefined;
            if (!fromField) {
                return failure(this.isFreshLiteral(from)
                    ? `Field '${toField.name}' missing in source struct`
                    : `Ordered struct prefix requires field '${toField.name}' at position ${index + 1}`);
            }
            const result = this.isFreshLiteral(from)
                ? this.isAssignable(fromField.type, toField.type)
                : this.isInvariantPositionAssignable(fromField.type, toField.type);
            if (!result.success) {
                return failure(`Field '${toField.name}' type mismatch: ${result.message}`, result.incomplete);
            }
        }
        return success();
    }

    /**
     * Types of array and struct LITERALS that nothing else references yet.
     *
     * A literal is a new value: its elements and fields are fresh slots, so checking them
     * against a target at depth 0 cannot create an alias — `let xs: Small[] = [big]` and
     * `let r: {v: Result<int, string>} = {v: Result.Ok(1)}` are sound. Once a literal is
     * bound to a name (an unannotated `let`, an inferred return type) it can be reached a
     * second way, so `settleLiteral` removes the mark and the invariant rules apply.
     */
    private readonly freshLiteralTypes = new WeakSet<TypeDescription>();

    markFreshLiteral<T extends TypeDescription>(type: T): T {
        this.freshLiteralTypes.add(type);
        return type;
    }

    isFreshLiteral(type: TypeDescription): boolean {
        return this.freshLiteralTypes.has(type);
    }

    /** Remove the fresh-literal mark from `type` and every array/struct/nullable inside it. */
    settleLiteral(type: TypeDescription, visited: Set<TypeDescription> = new Set()): TypeDescription {
        if (visited.has(type)) return type;
        visited.add(type);
        this.freshLiteralTypes.delete(type);
        if (isArrayType(type)) this.settleLiteral(type.elementType, visited);
        else if (isNullableType(type)) this.settleLiteral(type.baseType, visited);
        else if (isStructType(type)) type.fields.forEach(f => this.settleLiteral(f.type, visited));
        return type;
    }

    /** Generic arguments describe existing slots, including nested constructor payloads. */
    private isGenericArgumentAssignable(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        return this.isInvariantPositionAssignable(from, to);
    }

    /** Value conversions cannot change the type of an existing writable slot. */
    isInvariantPositionAssignable(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        const source = this.resolveDeepIfReference(from);
        const target = this.resolveDeepIfReference(to);
        if (isSubstitutionLimitError(source) || isSubstitutionLimitError(target)) {
            return failure(`'${from.toString()}' is not '${to.toString()}': the comparison could not be completed (generic substitution ran out of depth)`, true);
        }
        // Recovery sentinels do not establish a language-level storage conversion.
        if (isErrorType(source) || isErrorType(target) || isUnsetType(source) || isUnsetType(target)) return success();
        const identity = this.areTypesEqual(source, target, [from, to]);
        if (identity.success) return success();
        if (identity.incomplete) {
            return failure(`'${from.toString()}' is not '${to.toString()}': ${identity.message}`, true);
        }
        return failure(`'${from.toString()}' is not '${to.toString()}': arrays, struct fields, variant payloads and generic arguments must match exactly`);
    }

    /** A bound must prove reference representation for every admitted instance. */
    private hasReferenceRepresentation(type: TypeDescription, visited = new Set<TypeDescription>()): boolean {
        const resolved = this.resolveDeepIfReference(type);
        if (visited.has(resolved)) return false;
        const next = new Set(visited).add(resolved);
        if (isGenericType(resolved)) return !!resolved.constraint && this.hasReferenceRepresentation(resolved.constraint, next);
        if (isNullableType(resolved) || isConstType(resolved)) return this.hasReferenceRepresentation(resolved.baseType, next);
        if (isUnionType(resolved) || isJoinType(resolved)) {
            return resolved.types.length > 0 && resolved.types.every(t => this.hasReferenceRepresentation(t, next));
        }
        if (isOpaqueType(resolved)) return resolved.isPtr;
        return [TypeKind.String, TypeKind.StringLiteral, TypeKind.StringEnum, TypeKind.Array,
            TypeKind.Struct, TypeKind.Class, TypeKind.Interface, TypeKind.Variant, TypeKind.VariantConstructor,
            TypeKind.Function, TypeKind.Coroutine, TypeKind.Process, TypeKind.Channel, TypeKind.Sender,
            TypeKind.Receiver, TypeKind.Self].includes(resolved.kind);
    }

    /** Signature and readonly field views cannot insert value conversions or adapters. */
    isConversionFreeAssignable(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        const source = this.resolveDeepIfReference(from);
        const target = this.resolveDeepIfReference(to);
        if (isNeverType(source)) return success();
        if (isSubstitutionLimitError(source) || isSubstitutionLimitError(target)) {
            return failure(`'${from.toString()}' cannot fit '${to.toString()}': the comparison could not be completed (generic substitution ran out of depth)`, true);
        }
        if (isErrorType(source) || isErrorType(target) || isUnsetType(source) || isUnsetType(target)) return success();
        if (this.areTypesEqual(source, target).success) return success();

        const sourceBase = isNullableType(source) ? this.resolveDeepIfReference(source.baseType) : source;
        const targetBase = isNullableType(target) ? this.resolveDeepIfReference(target.baseType) : target;
        if (isNullableType(source) === isNullableType(target) && this.areTypesEqual(sourceBase, targetBase).success) {
            return success();
        }
        // A type guard already returns bool; discarding its narrowing promise needs no adapter.
        if (isTypeGuardType(source) && target.kind === TypeKind.Bool) return success();
        const basic = (type: TypeDescription) => isNumericType(type) || type.kind === TypeKind.Bool
            || isEnumType(type) || (isOpaqueType(type) && !type.isPtr);
        // A parameter bounded by a basic type admits that type alone (3.3): `T: int` is an int
        if (isGenericType(sourceBase) && sourceBase.constraint && isNullableType(source) === isNullableType(target)) {
            const bound = this.resolveDeepIfReference(sourceBase.constraint);
            if (basic(bound) && this.areTypesEqual(bound, targetBase).success) return success();
        }
        if (basic(sourceBase) || basic(targetBase)) {
            return failure(`'${from.toString()}' cannot fit '${to.toString()}' without a basic-value conversion; signature and readonly binding types must match`);
        }
        if (isNullableType(target) && !isNullableType(source) && !this.hasReferenceRepresentation(targetBase)) {
            return failure(`Cannot prove a conversion-free nullable view from '${from.toString()}' to '${to.toString()}' for every admitted type`);
        }
        if (isNullableType(source) && isNullableType(target)) {
            return this.isConversionFreeAssignable(source.baseType, target.baseType);
        }
        if (isTupleType(source) && isTupleType(target)) {
            if (source.elementTypes.length !== target.elementTypes.length) return failure('Tuple result arity differs');
            for (let i = 0; i < source.elementTypes.length; i++) {
                const result = this.isConversionFreeAssignable(source.elementTypes[i], target.elementTypes[i]);
                if (!result.success) return failure(`Tuple result ${i + 1}: ${result.message}`, result.incomplete);
            }
            return success();
        }
        return this.isAssignable(from, to);
    }

    isFunctionAssignable(from: FunctionTypeDescription, to: FunctionTypeDescription): TypeCheckResult {
        // types must match in arity and type style
        if (from.fnType !== to.fnType) {
            return failure(`type mismatch: ${from.fnType} vs ${to.fnType}`);
        }
        if (from.parameters.length !== to.parameters.length) {
            return failure(`Parameter count mismatch: ${from.parameters.length} vs ${to.parameters.length}`);
        }
        // A generic function passed where a function type is expected takes its type
        // arguments from that type (2.5.5)
        const own = (from.genericParameters ?? []).map(g => g.name);
        if (own.length > 0 && !(to.genericParameters?.length)) {
            const inferred = this.typeProvider().inferGenericsFromArguments(own,
                [...from.parameters.map(p => p.type), from.returnType], [...to.parameters.map(p => p.type), to.returnType]);
            for (const name of own) {
                const type = inferred.get(name);
                if (!type || isNeverType(type) || isErrorType(type)) inferred.delete(name);
            }
            if (inferred.size > 0) {
                const instance = this.substituteGenerics(from, inferred);
                if (isFunctionType(instance)) {
                    return this.isFunctionAssignable(this.typeFactory.createFunctionType(instance.parameters, instance.returnType, instance.fnType, [], instance.node, instance.returnsNew), to);
                }
            }
        }

        if (to.returnsNew && !from.returnsNew) return failure('Function must promise a new result.');

        // Parameters are contravariant in type, mutation and outward flow.
        for (let i = 0; i < to.parameters.length; i++) {
            const fromParam = from.parameters[i];
            const toParam = to.parameters[i];
            
            // Check parameter type (contravariant)
            const result = this.isConversionFreeAssignable(toParam.type, fromParam.type);
            if (!result.success) {
                return failure(`Parameter ${i + 1} type is not contravariant: ${result.message}`, result.incomplete);
            }
            
            // Check parameter mutability (contravariant)
            // Rule: A read-only parameter function can be used where a mutable parameter function is expected
            // But NOT vice versa.
            //
            // Expected has 'mut', actual has immutable → OK (can use read-only where mutable expected)
            // Expected has immutable, actual has 'mut' → ERROR (cannot use mutable where read-only expected)
            //
            // In other words: if expected is immutable (false), actual must also be immutable (false)
            if (fromParam.flows && !toParam.flows && !flowScalar(toParam.type, this.resolveForIdentity)) {
                return failure(`Parameter ${i + 1} may flow out of the call.`);
            }
            if (!toParam.isMut && fromParam.isMut) {
                return failure(
                    `Parameter ${i + 1} mutability is not contravariant: ` +
                    `expected immutable parameter, but got mutable parameter. ` +
                    `A function with mutable parameters cannot be used where immutable parameters are expected.`
                );
            }
        }

        // Return type is covariant
        const returnResult = this.isConversionFreeAssignable(from.returnType, to.returnType);
        if (!returnResult.success) {
            return failure(`Return type is not covariant: ${returnResult.message}`, returnResult.incomplete);
        }

        return success();
    }

    /**
     * Collects all effective methods from a class's impl blocks, applying generic
     * substitutions and filtering out methods shadowed by class override methods.
     */
    collectImplMethods(cls: ClassTypeDescription): MethodType[] {
        const implMethods = cls.implementations.map(implRef => {
            let implSubstitutions: Map<string, TypeDescription> | undefined;
            if (isReferenceType(implRef) && implRef.genericArgs.length > 0 && implRef.declaration.genericParameters) {
                implSubstitutions = new Map<string, TypeDescription>();
                implRef.declaration.genericParameters.forEach((param, i) => {
                    if (i < implRef.genericArgs.length) {
                        implSubstitutions!.set(param.name, implRef.genericArgs[i]);
                    }
                });
            }
            const impl = this.typeProvider().resolveReference(implRef);
            if (isImplementationType(impl)) {
                // Generic parameters may occur in nested contracts, but Self belongs
                // only to this method's owner. Keep the two substitutions separate.
                return impl.methods.map(m => {
                    const instantiated = implSubstitutions?.size ? {
                        ...m,
                        parameters: m.parameters.map(p => ({ ...p, type: this.substituteGenerics(p.type, implSubstitutions!) })),
                        returnType: this.substituteGenerics(m.returnType, implSubstitutions)
                    } : m;
                    return this.specializeMethodSelf(instantiated, cls);
                });
            }
            return [];
        }).flat();

        // Filter out impl methods that are shadowed by class override methods
        return implMethods.filter(implMethod =>
            !cls.methods.some(classMethod =>
                classMethod.isOverride && this.methodSignaturesMatch(classMethod, implMethod)
            )
        );
    }

    /**
     * Conformance of a class state to an interface state. The pair is recorded while it
     * is checked, so a method result that leads back to the same class and interface
     * (fn serialize() -> Serializable = this) closes on the comparison in progress.
     */
    isClassAssignableToInterface(
        from: ClassTypeDescription,
        to: InterfaceTypeDescription,
        allowSelfTypeParameterSubstitution: boolean = false,
        selfTypeHint?: TypeDescription
    ): TypeCheckResult {
        if (this.isPendingCheck(from, to)) {
            return success();
        }
        this.addPendingCheck(from, to);
        try {
            return this.checkClassConformance(from, to, allowSelfTypeParameterSubstitution, selfTypeHint);
        } finally {
            this.removePendingCheck(from, to);
        }
    }

    private checkClassConformance(
        from: ClassTypeDescription,
        to: InterfaceTypeDescription,
        allowSelfTypeParameterSubstitution: boolean,
        selfTypeHint?: TypeDescription
    ): TypeCheckResult {
        // Every normalized requirement (own and inherited, identical ones merged, alias
        // groups merged) must be implemented by the class.
        const requiredMethods = this.getInterfaceRequirements(to).map(r => r.method);
        // A static method does not satisfy an instance requirement (3.1.18.4): an interface
        // holds instance-method headers.
        const nonShadowedImplMethods = this.collectImplMethods(from).filter(m => !m.isStatic);
        const classMethods = [...from.methods.filter(m => !m.isStatic), ...nonShadowedImplMethods];
        for (const method of requiredMethods) {
            // An alias group is implemented by one method declared under every name of
            // the group, with one shared body; separate methods do not satisfy it.
            const namedMethods = classMethods.filter(m => m.names.some(name => method.names.includes(name)));
            const candidateMethods = namedMethods.filter(m => coversAliasGroup(m.names, method.names));

            if (namedMethods.length === 0) {
                return failure(`class does not implement required method '${method.names[0]}'`);
            }
            if (candidateMethods.length === 0) {
                return failure(
                    `method '${method.names.join(' | ')}' must be implemented by one method declared under all of the names ` +
                    `${method.names.map(n => `'${n}'`).join(', ')} with one shared body; separate method declarations do not satisfy an alias requirement`
                );
            }

            // Check if any candidate method matches the signature
            let foundMatch = false;
            let lastError = '';
            let incomplete = false;

            let contractError: TypeCheckResult | undefined;
            for (const classMethod of candidateMethods) {
                // Check each contract once. Parameter identity and the contextual
                // Self rule are alternatives within that check, so an unfinished
                // recursive result is not replayed through a second whole signature.
                const result = this.isMethodImplementationCompatibleWithSelfType(
                    classMethod, method, from, to, selfTypeHint, allowSelfTypeParameterSubstitution);
                if (result.success) {
                    // CRITICAL: Interface methods are always public, so check if the class method is local
                    // Local methods cannot implement interface methods
                    if (classMethod.isLocal) {
                        return failure(
                            `method '${method.names[0]}' cannot be implemented by local method. ` +
                            `Interface methods are always public, but class method '${classMethod.names[0]}' is marked as local (private). ` +
                            `Remove the 'local' keyword from the class method to implement the interface.`
                        );
                    }
                    if (method.isPure && !classMethod.isPure) {
                        contractError = permissionFailure(method);
                        continue;
                    }
                    foundMatch = true;
                    break;
                }
                if (result.permissionMismatch) contractError = result;
                incomplete ||= !!result.incomplete;
                lastError = result.message || '';
            }

            if (!foundMatch) {
                // Build a helpful error message showing expected signature
                const expectedSig = `${method.names.join(' | ')}(${method.parameters.map(p => `${p.name}: ${p.type.toString()}`).join(', ')}) -> ${method.returnType.toString()}`;
                if (contractError) return contractError;
                return failure(`method '${method.names[0]}' signature mismatch: expected ${expectedSig} but no matching overload found in class. ${lastError}`, incomplete);
            }
        }
        return success();
    }

    private hasSameNodeIdentity(
        a: { readonly node?: AstNode },
        b: { readonly node?: AstNode }
    ): boolean {
        return a.node !== undefined && b.node !== undefined && a.node === b.node;
    }

    private isSameInterfaceIdentity(
        a: InterfaceTypeDescription,
        b: InterfaceTypeDescription
    ): boolean {
        return a === b || this.hasSameNodeIdentity(a, b);
    }

    private isSameOrSuperInterfaceType(
        target: InterfaceTypeDescription,
        candidate: InterfaceTypeDescription,
        visited: Set<InterfaceTypeDescription> = new Set()
    ): boolean {
        if (this.isSameInterfaceIdentity(target, candidate)) {
            return true;
        }

        if (visited.has(target)) {
            return false;
        }
        visited.add(target);

        for (const superType of target.superTypes) {
            const resolvedSuper = this.resolveIfReference(superType);
            const superInterface = this.asInterfaceType(resolvedSuper);
            if (superInterface && this.isSameOrSuperInterfaceType(superInterface, candidate, visited)) {
                return true;
            }
        }

        return false;
    }

    private isMethodImplementationCompatibleWithSelfType(
        implementation: MethodType,
        interfaceMethod: MethodType,
        classType: ClassTypeDescription,
        interfaceType: InterfaceTypeDescription,
        selfTypeHint?: TypeDescription,
        allowNamedSelfLike: boolean = false
    ): TypeCheckResult {
        return this.isMethodImplementationCompatibleCore(
            this.specializeMethodSelf(implementation, classType),
            this.specializeMethodSelf(interfaceMethod, classType),
            (implParamType, ifaceParamType) => {
                // Interface implementation remains invariant in parameter types,
                // with one extra rule for "self-like" interface parameters.
                const exactMatch = this.areTypesEqual(this.resolveDeepIfReference(implParamType), this.resolveDeepIfReference(ifaceParamType));
                if (exactMatch.success) {
                    return exactMatch;
                }

                if (this.isClassSelfTypeForInterfaceType(implParamType, ifaceParamType, classType, interfaceType, selfTypeHint, allowNamedSelfLike)) {
                    return success();
                }

                return exactMatch;
            }
        );
    }

    private isClassSelfTypeForInterfaceType(
        implType: TypeDescription,
        ifaceType: TypeDescription,
        classType: ClassTypeDescription,
        interfaceType: InterfaceTypeDescription,
        selfTypeHint?: TypeDescription,
        allowNamedSelfLike: boolean = false
    ): boolean {
        let resolvedImplType = this.resolveReferenceChain(implType);
        const resolvedIfaceType = this.resolveReferenceChain(ifaceType);
        if (isSelfType(resolvedImplType)) {
            const context = this.typeTestContext(resolvedImplType);
            const owner = context && this.resolveReferenceChain(context);
            if (owner && isClassType(owner)) {
                resolvedImplType = this.hasSameNodeIdentity(owner, classType) ? classType : owner;
            }
        }

        // Allow the self-type rule through nullable wrappers:
        // ComparableObject? can be implemented by Point? for the implementing class.
        if (isNullableType(resolvedImplType) || isNullableType(resolvedIfaceType)) {
            if (isNullableType(resolvedImplType) && isNullableType(resolvedIfaceType)) {
                return this.isClassSelfTypeForInterfaceType(
                    resolvedImplType.baseType,
                    resolvedIfaceType.baseType,
                    classType,
                    interfaceType,
                    selfTypeHint,
                    allowNamedSelfLike
                );
            }
            return false;
        }

        if (!isClassType(resolvedImplType)) {
            return false;
        }

        let isSameClass = false;
        if (selfTypeHint && isReferenceType(selfTypeHint)) {
            if (isReferenceType(implType)) {
                isSameClass = this.areReferenceTypesEqual(implType, selfTypeHint).success;
                // Alias-to-class fallback for non-generic self-hints:
                // e.g. impl uses AliasPoint? while the hint is Point.
                if (!isSameClass && selfTypeHint.genericArgs.length === 0 && implType.genericArgs.length === 0) {
                    const resolvedSelfTypeHint = this.resolveReferenceChain(selfTypeHint);
                    if (isClassType(resolvedSelfTypeHint)) {
                        isSameClass =
                            resolvedImplType === resolvedSelfTypeHint ||
                            this.hasSameNodeIdentity(resolvedImplType, resolvedSelfTypeHint);
                    }
                }
            } else if (selfTypeHint.genericArgs.length === 0) {
                isSameClass =
                    resolvedImplType === classType ||
                    this.hasSameNodeIdentity(resolvedImplType, classType);
            }
        } else {
            isSameClass =
                resolvedImplType === classType ||
                this.hasSameNodeIdentity(resolvedImplType, classType);
        }

        if (!isSameClass) {
            return false;
        }

        // A literal `Self` interface parameter denotes the implementing type, so a
        // class implementing it with its own type always conforms. This is sound in
        // any context and is therefore NOT gated by allowNamedSelfLike.
        if (isSelfType(resolvedIfaceType)) {
            return true;
        }

        // Beyond literal `Self`, the "self-like" named-interface relaxation (the
        // interface parameter being the interface itself / a supertype) is a heuristic
        // intended only for generic constraints — keep general class-to-interface
        // assignability strict unless the caller opts in.
        if (!allowNamedSelfLike) {
            return false;
        }

        const ifaceFromParam = this.asInterfaceType(resolvedIfaceType);
        if (!ifaceFromParam) {
            return false;
        }

        // Self-like named parameters are valid when the interface parameter type is the
        // target interface itself or one of its supertypes.
        return this.isSameOrSuperInterfaceType(interfaceType, ifaceFromParam);
    }

    /**
     * Checks if a class method implementation is compatible with an interface method.
     *
     * Compatibility rules:
     * - Parameter count must match
     * - Parameter types must be exactly equal (invariant)
     * - Return type can be more specific (covariant): implementation return type must be assignable to interface return type
     * - Generic parameters must match
     *
     * This allows a class to return a more specific type than the interface requires,
     * which is sound because callers expecting the interface type can use the more specific type.
     */
    isMethodImplementationCompatible(
        implementation: MethodType,
        interfaceMethod: MethodType
    ): TypeCheckResult {
        return this.isMethodImplementationCompatibleCore(
            implementation,
            interfaceMethod,
            (implParamType, ifaceParamType) => this.areTypesEqual(this.resolveDeepIfReference(implParamType), this.resolveDeepIfReference(ifaceParamType))
        );
    }

    private isMethodImplementationCompatibleCore(
        implementation: MethodType,
        interfaceMethod: MethodType,
        paramTypeCheck: (implementationType: TypeDescription, interfaceType: TypeDescription) => TypeCheckResult
    ): TypeCheckResult {
        // Check parameter count
        if (implementation.parameters.length !== interfaceMethod.parameters.length) {
            return failure(`Parameter count mismatch: ${implementation.parameters.length} vs ${interfaceMethod.parameters.length}`);
        }

        // Check parameter types and mutability (must be exactly equal for interface implementation)
        for (let i = 0; i < implementation.parameters.length; i++) {
            const implParam = implementation.parameters[i];
            const ifaceParam = interfaceMethod.parameters[i];

            // Check parameter type
            const typeResult = paramTypeCheck(implParam.type, ifaceParam.type);
            if (!typeResult.success) {
                return failure(`Parameter ${i + 1} type mismatch${typeResult.message ? `: ${typeResult.message}` : ''}`, typeResult.incomplete);
            }
            
            // Check parameter mutability (contravariant)
            // Rule: Implementation can be LESS permissive (immutable when interface has mut)
            // But NOT MORE permissive (mut when interface has immutable)
            //
            // Interface has immutable, implementation has mut → ERROR (more permissive)
            // Interface has mut, implementation has immutable → OK (less permissive)
            if (!ifaceParam.isMut && implParam.isMut) {
                return failure(
                    `Parameter ${i + 1} mutability mismatch: ` +
                    `interface parameter is immutable, but implementation parameter is mutable. ` +
                    `Implementation cannot be more permissive than the interface.`
                );
            }
        }

        if ((methodExports(implementation) && !methodExports(interfaceMethod)) ||
            (methodFresh(interfaceMethod) && !methodFresh(implementation)) ||
            implementation.parameters.some((p, i) => methodFlows(implementation, i) &&
                !methodFlows(interfaceMethod, i) && !flowScalar(p.type, this.resolveForIdentity))) {
            return permissionFailure(interfaceMethod);
        }

        // Check return type (covariant: implementation can return more specific type)
        // The implementation return type must be assignable to the interface return type
        const returnResult = this.isConversionFreeAssignable(implementation.returnType, interfaceMethod.returnType);
        if (!returnResult.success) {
            return failure(`Return type not compatible: implementation returns '${implementation.returnType.toString()}' but interface expects '${interfaceMethod.returnType.toString()}'. ${returnResult.message}`, returnResult.incomplete);
        }

        return success();
    }

    /**
     * 3.1.19: "Through an ordinary interface value, a Self result is exposed only with the
     * interface's available contract": a direct or nullable `Self` result of `from` is a value
     * of `from` itself where the target requirement names a result type of its own.
     */
    private selfResultSeenThrough(method: MethodType, target: MethodType, from: InterfaceTypeDescription): MethodType {
        const selfResult = (type: TypeDescription) => isSelfType(type) || (isNullableType(type) && isSelfType(type.baseType));
        if (!selfResult(method.returnType) || selfResult(target.returnType)) return method;
        const seen = isNullableType(method.returnType) ? this.typeFactory.createNullableType(from, method.returnType.node) : from;
        return { ...method, returnType: seen };
    }

    isInterfaceAssignableToInterface(from: InterfaceTypeDescription, to: InterfaceTypeDescription): TypeCheckResult {
        // Structural: 'from' must carry every normalized requirement of 'to' (own and
        // inherited), with the whole alias group on one requirement and a compatible
        // signature. Overloads of one name are matched one by one.
        const fromRequirements = this.getInterfaceRequirements(from);

        for (const toRequirement of this.getInterfaceRequirements(to)) {
            const toMethod = toRequirement.method;
            const namedMethods = fromRequirements.filter(r => r.names.some(name => toMethod.names.includes(name)));
            if (namedMethods.length === 0) {
                return failure(`interface does not implement required method '${toMethod.names[0]}'`);
            }
            const candidateMethods = namedMethods.filter(r => coversAliasGroup(r.names, toMethod.names));
            if (candidateMethods.length === 0) {
                return failure(`method '${toMethod.names.join(' | ')}' requires the names ${toMethod.names.map(n => `'${n}'`).join(', ')} on one method`);
            }

            // Check if any candidate method matches the signature
            let foundMatch = false;
            let lastError = '';
            let incomplete = false;
            for (const fromRequirement of candidateMethods) {
                const fromMethod = fromRequirement.method;
                // Check type compatibility (allowing covariant return types)
                const result = this.isMethodImplementationCompatible(this.selfResultSeenThrough(fromMethod, toMethod, from), toMethod);
                if (result.success) {
                    if (toMethod.isPure && !fromMethod.isPure) {
                        lastError = `method '${toMethod.names[0]}' requires a writable receiver but the target interface protects it`;
                        continue;
                    }
                    foundMatch = true;
                    break;
                }
                incomplete ||= !!result.incomplete;
                lastError = result.message || '';
            }

            if (!foundMatch) {
                // Build a helpful error message showing expected signature
                const expectedSig = `${toMethod.names.join(' | ')}(${toMethod.parameters.map(p => `${p.name}: ${p.type.toString()}`).join(', ')}) -> ${toMethod.returnType.toString()}`;
                return failure(`method '${toMethod.names[0]}' signature mismatch: expected ${expectedSig} but no matching overload found. ${lastError}`, incomplete);
            }
        }

        return success();
    }

    private readonly requirementOps: RequirementOps = {
        resolve: (t) => this.resolveIfReference(t),
        equal: (a, b) => this.areTypesEqual(a, b).success,
    };

    private readonly normalizedInterfaces = new WeakMap<InterfaceTypeDescription, NormalizedInterface>();

    /**
     * The normalized requirement set of an interface (spec 3.1.16): its own and inherited
     * requirements, identical ones merged into one, overlapping alias groups merged
     * transitively, overloads with different parameter lists all retained. Conflicts
     * (same name and parameter types, different mut flags, purity or result) are listed
     * alongside.
     */
    normalizeInterfaceRequirements(iface: InterfaceTypeDescription): NormalizedInterface {
        let normalized = this.normalizedInterfaces.get(iface);
        if (!normalized) {
            normalized = normalizeInterface(iface, this.requirementOps);
            this.normalizedInterfaces.set(iface, normalized);
        }
        return normalized;
    }

    /** The normalized requirements of a join's (or any list of) interface operands. */
    normalizeOperandRequirements(operands: readonly TypeDescription[]): NormalizedInterface {
        return normalizeRequirements(collectOperandSources(operands, this.requirementOps), this.requirementOps);
    }

    /** Every requirement declaration of an interface (own first, then inherited), unmerged. */
    collectInterfaceRequirementSources(iface: InterfaceTypeDescription): RequirementSource[] {
        return collectRequirementSources(iface, this.requirementOps);
    }

    getInterfaceRequirements(iface: InterfaceTypeDescription): readonly InterfaceRequirement[] {
        return this.normalizeInterfaceRequirements(iface).requirements;
    }

    /**
     * Every requirement of an interface, own and inherited, normalized: one method per
     * requirement, carrying its merged alias group.
     */
    collectAllInterfaceMethods(iface: InterfaceTypeDescription): MethodType[] {
        return this.getInterfaceRequirements(iface).map(r => r.method);
    }

    /**
     * Checks if a variant constructor is assignable to a variant type.
     *
     * A variant constructor is a subtype of its base variant if:
     * 1. The constructor exists in the variant
     * 2. Populated payload types are invariant; only unused generic holes may be filled.
     *
     * Examples:
     * - Result.Ok<i32, never> <: Result<i32, string> ✓
     * - Result.Ok<i32, string> <: Result<i32, string> ✓
     * - Result.Ok<i32, string> <: Result<u32, string> ✗ (i32 not assignable to u32)
     */
    isVariantConstructorAssignableToVariant(
        from: VariantConstructorTypeDescription,
        to: VariantTypeDescription,
        
    ): TypeCheckResult {
        // Find the constructor in the target variant
        const toConstructor = to.constructors.find(c => c.name === from.constructorName);
        if (!toConstructor) {
            return failure(`Constructor '${from.constructorName}' not found in target variant`);
        }

        // Find the constructor in the source's base variant
        const fromConstructor = from.baseVariant.constructors.find(c => c.name === from.constructorName);
        if (!fromConstructor) {
            return failure(`Constructor '${from.constructorName}' not found in source variant`);
        }

        // Check that parameter counts match
        if (fromConstructor.parameters.length !== toConstructor.parameters.length) {
            return failure(`Constructor '${from.constructorName}' parameter count mismatch`);
        }

        // The from constructor has genericArgs that represent the inferred types (e.g., [struct{x: u32}])
        // The to constructor has parameter types that have been substituted (e.g., value: string)
        // We need to check if the from's inferred types match the to's expected types

        // Check each parameter (names and types)
        for (let i = 0; i < fromConstructor.parameters.length; i++) {
            const fromParam = fromConstructor.parameters[i];
            const toParam = toConstructor.parameters[i];

            // Parameter names must match (structural requirement)
            if (fromParam.name !== toParam.name) {
                return failure(`Constructor '${from.constructorName}' parameter at position ${i} has name '${fromParam.name}' but target expects '${toParam.name}'`);
            }

            // Substitute generics in the from parameter type (only the variant's OWN unresolved
            // generics; already-resolved types are left untouched to avoid double substitution
            // that would corrupt composite types like T[] -> T[][] on a name collision).
            const resolvedFromParamType = this.resolveConstructorParamType(fromParam.type, from);

            const result = this.isInvariantPositionAssignable(resolvedFromParamType, toParam.type);
            if (!result.success) {
                return failure(`Constructor '${from.constructorName}' parameter '${fromParam.name}' type incompatible - ${result.message}`, result.incomplete);
            }
        }

        return this.sameVariantInstance(from, to);
    }

    /**
     * A constructor value belongs to one instance of its variant, and the type arguments of a
     * variant are invariant (3.3.3): against another instance of the same declaration, every
     * other alternative has the target's payload types too. An argument the constructor leaves
     * open (never, unused by its own payload) is the one exception.
     */
    private sameVariantInstance(from: VariantConstructorTypeDescription, to: VariantTypeDescription): TypeCheckResult {
        const declared = from.baseVariant.node;
        const parameters = from.variantDeclaration?.genericParameters ?? [];
        if (!declared || !ast.isVariantType(declared) || to.node !== declared) return success();
        if (parameters.length === 0 || from.genericArgs.length !== parameters.length) return success();
        const open = new Set(parameters.filter((_, index) => this.isUnusedConstructorHole(from, index)));
        for (const other of from.baseVariant.constructors) {
            if (other.name === from.constructorName) continue;
            const target = to.constructors.find(c => c.name === other.name);
            const written = declared.constructors.find(c => c.name === other.name);
            if (!target || !written || target.parameters.length !== other.parameters.length) continue;
            for (let i = 0; i < other.parameters.length; i++) {
                const field = written.params[i];
                if (field && AstUtils.streamAst(field).some(node => ast.isReferenceType(node) && ast.isGenericType(node.field?.ref) && open.has(node.field.ref))) continue;
                const result = this.isInvariantPositionAssignable(this.resolveConstructorParamType(other.parameters[i].type, from), target.parameters[i].type);
                if (!result.success) {
                    return failure(`'${from.toString()}' belongs to another instance of its variant: constructor '${other.name}' parameter '${other.parameters[i].name}' type incompatible - ${result.message}`, result.incomplete);
                }
            }
        }
        return success();
    }

    /**
     * Checks if one variant constructor is assignable to another variant constructor.
     *
     * Rules:
     * 1. Constructors must have the same name (Result.Ok =/= Result.Err)
     * 2. Generic arguments match, except a never argument unused by the selected payload.
     *
     * Examples:
     * - Result.Ok<i32, never> <: Result.Ok<i32, string> ✓ (never is compatible)
     * - Result.Ok<i32, string> <: Result.Ok<i32, string> ✓ (exact match)
     * - Result.Ok<i32, string> <: Result.Err<i32, string> ✗ (different constructors)
     */
    isVariantConstructorAssignableToVariantConstructor(
        from: VariantConstructorTypeDescription,
        to: VariantConstructorTypeDescription,

    ): TypeCheckResult {
        // Constructors must have the same name
        if (from.constructorName !== to.constructorName) {
            return failure(`Constructor names differ: ${from.constructorName} vs ${to.constructorName}`);
        }

        // Check if both constructors come from the same variant declaration
        const sameDeclaration = from.variantDeclaration && to.variantDeclaration
            && from.variantDeclaration === to.variantDeclaration;

        if (sameDeclaration) {
            // Same variant: compare generic args only (parameter names/types are guaranteed identical)
            if (from.genericArgs.length !== to.genericArgs.length) {
                if (from.genericArgs.length === 0) {
                    return success(); // Allow if from has no generics
                }
                return failure(`Generic argument count mismatch: ${from.genericArgs.length} vs ${to.genericArgs.length}`);
            }

            for (let i = 0; i < from.genericArgs.length; i++) {
                const fromArg = from.genericArgs[i];
                const toArg = to.genericArgs[i];

                if (this.isUnusedConstructorHole(from, i)) continue;
                const result = this.isGenericArgumentAssignable(fromArg, toArg);
                if (!result.success) {
                    return failure(`Generic argument ${i + 1} not assignable: ${result.message}`, result.incomplete);
                }
            }

            return success();
        }

        // Cross-variant (different declarations or anonymous): structural parameter comparison
        return this.compareConstructorParametersStructurally(from, to);
    }

    private isUnusedConstructorHole(ctor: VariantConstructorTypeDescription, index: number): boolean {
        if (!isNeverType(ctor.genericArgs[index])) return false;
        const generic = ctor.variantDeclaration?.genericParameters[index];
        if (!generic) return false;
        return !ctor.parentConstructor.params.some(param =>
            AstUtils.streamAst(param).some(node => ast.isReferenceType(node) && node.field?.ref === generic));
    }

    /**
     * Resolves a variant constructor parameter type for assignability comparison.
     *
     * A constructor parameter type can reach this point in two different states:
     *  1. ALREADY RESOLVED — the constructor was produced at construction time
     *     (inferVariantConstructorCall -> resolveReference), which substitutes the
     *     constructor's parameter types exactly once (e.g. `value: T` -> `value: T[]`).
     *     Any generic still present here (e.g. the leftover `T` inside `T[]`) belongs to
     *     an ENCLOSING generic scope (its `declaration` AST node is NOT one of this
     *     variant's generic parameters) and must NOT be substituted again.
     *  2. STILL GENERIC — the constructor came from a type annotation (e.g.
     *     `Result.Ok<uint, never>`), so `value: T` is the variant's own generic `T`
     *     (its `declaration` IS one of this variant's generic parameters) and must be
     *     substituted with the supplied generic argument.
     *
     * We distinguish the two cases by GenericType node identity rather than by name,
     * which avoids the double-substitution that corrupts composite types when a variant's
     * generic param name collides with an enclosing generic param (e.g. `T[]` -> `T[][]`).
     */
    resolveConstructorParamType(
        paramType: TypeDescription,
        ctor: VariantConstructorTypeDescription
    ): TypeDescription {
        if (ctor.genericArgs.length === 0 || !ctor.variantDeclaration?.genericParameters) {
            return paramType;
        }

        // Only substitute when the parameter type still references one of THIS variant's
        // own generic parameters (matched by declaration AST node identity). If it does not,
        // the type is already resolved and substituting again would double-substitute.
        const variantGenericDecls = new Set<ast.GenericType>(ctor.variantDeclaration.genericParameters);
        if (!this.typeReferencesVariantGenerics(paramType, variantGenericDecls)) {
            return paramType;
        }

        const substitutions = new Map<string, TypeDescription>();
        ctor.variantDeclaration.genericParameters.forEach((param, i) => {
            if (i < ctor.genericArgs.length) {
                substitutions.set(param.name, ctor.genericArgs[i]);
            }
        });

        return substitutions.size > 0
            ? this.substituteGenerics(paramType, substitutions)
            : paramType;
    }

    /**
     * Returns true if `type` contains a GenericType whose declaration AST node is one of
     * the given variant generic parameter declarations (i.e. an unresolved reference to one
     * of the variant's OWN generic parameters). Generics from other scopes are ignored.
     */
    private typeReferencesVariantGenerics(
        type: TypeDescription,
        variantGenericDecls: Set<ast.GenericType>
    ): boolean {
        if (isGenericType(type)) {
            return type.declaration ? variantGenericDecls.has(type.declaration) : false;
        }
        if (isArrayType(type)) {
            return this.typeReferencesVariantGenerics(type.elementType, variantGenericDecls);
        }
        if (isNullableType(type)) {
            return this.typeReferencesVariantGenerics(type.baseType, variantGenericDecls);
        }
        if (isUnionType(type) || isJoinType(type)) {
            return type.types.some(t => this.typeReferencesVariantGenerics(t, variantGenericDecls));
        }
        if (isTupleType(type)) {
            return type.elementTypes.some(t => this.typeReferencesVariantGenerics(t, variantGenericDecls));
        }
        if (isStructType(type)) {
            return type.fields.some(f => this.typeReferencesVariantGenerics(f.type, variantGenericDecls));
        }
        if (isReferenceType(type) || isVariantConstructorType(type)) {
            return type.genericArgs.some(a => this.typeReferencesVariantGenerics(a, variantGenericDecls));
        }
        return false;
    }

    /**
     * Compares constructor parameters structurally between two variant constructors
     * from different variant declarations. Checks parameter count, names, and types
     * (after generic substitution).
     */
    private compareConstructorParametersStructurally(
        from: VariantConstructorTypeDescription,
        to: VariantConstructorTypeDescription,
    ): TypeCheckResult {
        const fromConstructor = from.baseVariant.constructors.find(c => c.name === from.constructorName);
        const toConstructor = to.baseVariant.constructors.find(c => c.name === to.constructorName);

        if (!fromConstructor || !toConstructor) {
            return failure(`Constructor definition not found`);
        }

        if (fromConstructor.parameters.length !== toConstructor.parameters.length) {
            return failure(`Constructor '${from.constructorName}' parameter count mismatch: ${fromConstructor.parameters.length} vs ${toConstructor.parameters.length}`);
        }

        for (let i = 0; i < fromConstructor.parameters.length; i++) {
            const fromParam = fromConstructor.parameters[i];
            const toParam = toConstructor.parameters[i];

            // Parameter names must match (structural requirement)
            if (fromParam.name !== toParam.name) {
                return failure(`Constructor '${from.constructorName}' parameter at position ${i} has name '${fromParam.name}' but target expects '${toParam.name}'`);
            }

            // Substitute generics in parameter types (only the variant's OWN unresolved
            // generics; already-resolved types are left untouched to avoid double substitution).
            const resolvedFromType = this.resolveConstructorParamType(fromParam.type, from);
            const resolvedToType = this.resolveConstructorParamType(toParam.type, to);

            const result = this.isInvariantPositionAssignable(resolvedFromType, resolvedToType);
            if (!result.success) {
                return failure(`Constructor '${from.constructorName}' parameter '${fromParam.name}' type incompatible - ${result.message}`, result.incomplete);
            }
        }

        return success();
    }

    /**
     * Checks if one variant type is assignable to another variant type using STRUCTURAL TYPING.
     *
     * Type-C uses structural typing for variants (similar to structs):
     * - Source variant is assignable to target variant if ALL constructors of source exist in target
     * - Target can have MORE constructors than source (source is a structural subset)
     * - For each matching constructor, parameter names and types must match exactly
     *
     * Covariance rules for constructor parameters:
     * - Parameter types must be assignable (with covariance support)
     * - Payload types are invariant, including explicit never payloads.
     *
     * Examples:
     * - variant { Ok(value: i32), Err(message: never) } <: variant { Ok(value: i32), Err(message: string) } ✗
     * - variant { Ok(i32) } <: variant { Ok(i32), Err(string) } ✓ (target has more constructors)
     * - variant { Ok(i32), Err(string) } <: variant { Ok(i32) } ✗ (source has Err, target doesn't)
     * - variant { Ok(value: u32) } <: variant { Ok(value: i32) } ✗ (u32 not assignable to i32)
     *
     * This method is called when both types are already resolved VariantTypeDescriptions,
     * typically after resolving Result<i32, never> and Result<i32, string> to their definitions.
     */
    isVariantAssignableToVariant(
        from: VariantTypeDescription,
        to: VariantTypeDescription
    ): TypeCheckResult {
        // STRUCTURAL TYPING: All constructors of 'from' must exist in 'to'
        // Target can have extra constructors (structural subtyping)
        for (const fromConstructor of from.constructors) {
            const toConstructor = to.constructors.find(c => c.name === fromConstructor.name);
            
            if (!toConstructor) {
                return failure(`${from.toString()} is not assignable to ${to.toString()}: Constructor '${fromConstructor.name}' from source variant not found in target variant`);
            }

            // Check that parameter counts match
            if (fromConstructor.parameters.length !== toConstructor.parameters.length) {
                return failure(`${from.toString()} is not assignable to ${to.toString()}: Constructor '${fromConstructor.name}' has ${fromConstructor.parameters.length} parameter(s), but target has ${toConstructor.parameters.length}`);
            }

            // Check each parameter name and type
            for (let i = 0; i < fromConstructor.parameters.length; i++) {
                const fromParam = fromConstructor.parameters[i];
                const toParam = toConstructor.parameters[i];

                // Parameter names must match (structural requirement)
                if (fromParam.name !== toParam.name) {
                    return failure(`${from.toString()} is not assignable to ${to.toString()}: Constructor '${fromConstructor.name}' parameter at position ${i} has name '${fromParam.name}' but target expects '${toParam.name}'`);
                }

                // Existing variant payload slots are invariant.
                const result = this.isInvariantPositionAssignable(fromParam.type, toParam.type);
                if (!result.success) {
                    return failure(`${from.toString()} is not assignable to ${to.toString()}: Constructor '${fromConstructor.name}' parameter '${fromParam.name}' type incompatible - ${result.message}`, result.incomplete);
                }
            }
        }

        return success();
    }

    /**
     * Checks if a variant constructor is assignable to a reference type pointing to a variant.
     *
     * Example: Result.Ok<i32, never> <: Result<i32, string>
     *
     * This is the most common case since type annotations like `Result<i32, string>` create ReferenceTypes.
     */
    isVariantConstructorAssignableToVariantRef(
        from: VariantConstructorTypeDescription,
        to: ReferenceTypeDescription,
        
    ): TypeCheckResult {
        // Check if from's baseVariant matches the target reference
        // Use the variantDeclaration if available, otherwise fall back to comparing AST nodes
        const fromBaseMatches = from.variantDeclaration
            ? from.variantDeclaration === to.declaration
            : from.baseVariant.node === to.declaration;

        if (!fromBaseMatches) {
            return failure(`Variant constructor does not match target reference`);
        }

        // Check generic arguments compatibility
        // from.genericArgs should be compatible with to.genericArgs
        if (from.genericArgs.length !== to.genericArgs.length) {
            // If lengths don't match, allow if from has no generics (will be inferred)
            if (from.genericArgs.length === 0) {
                return success();
            }
            return failure(`Generic argument count mismatch: ${from.genericArgs.length} vs ${to.genericArgs.length}`);
        }

        // Check each generic argument, allowing only proven unused constructor holes.
        for (let i = 0; i < from.genericArgs.length; i++) {
            const fromArg = from.genericArgs[i];
            const toArg = to.genericArgs[i];

            if (this.isUnusedConstructorHole(from, i)) continue;

            // Populated generic arguments must match exactly.
            const result = this.isGenericArgumentAssignable(fromArg, toArg);
            if (!result.success) {
                return failure(`Generic argument ${i + 1} not assignable: ${result.message}`, result.incomplete);
            }
        }

        return success();
    }

    /**
     * Checks if one reference type is assignable to another.
     *
     * Key rules:
     * - Must reference the same declaration
     * - Generic arguments must be compatible
     * - Generic arguments are invariant, including never.
     *
     * Examples:
     * - Result<i32, never> <: Result<i32, string> ❌ (whole-variant payloads are invariant)
     * - Result<i32, string> <: Result<i32, string> ✅ (exact match)
     * - Result<i32, string> <: Result<i32, bool> ❌ (string not assignable to bool)
     */
    isReferenceAssignableToReference(
        from: ReferenceTypeDescription,
        to: ReferenceTypeDescription
    ): TypeCheckResult {
        // Check if we're already checking this pair (cycle detection)
        // When we detect a cycle, we still need to validate generic arguments
        // but we can skip the deep resolution to break infinite recursion
        if (this.isPendingCheck(from, to)) {
            // For cycle breaking: verify generic arguments match even during recursion
            // This prevents false positives like Array<string> -> Container<u32>
            if (from.genericArgs.length !== to.genericArgs.length) {
                return failure(`Generic argument count mismatch: ${from.genericArgs.length} vs ${to.genericArgs.length}`);
            }

            for (let i = 0; i < from.genericArgs.length; i++) {
                const fromArg = from.genericArgs[i];
                const toArg = to.genericArgs[i];

                // For cycle detection: only check if types are exactly equal
                // Don't recursively call isAssignable as that would continue the infinite loop
                const equalResult = this.areTypesEqual(fromArg, toArg);
                if (!equalResult.success) {
                    return failure(`Generic argument ${i + 1} type mismatch during cycle check: ${equalResult.message}`, equalResult.incomplete);
                }
            }

            // Generic args match, assume structural compatibility to break the cycle
            return success();
        }
        const recursive = this.closeRecursiveAssignability(from, to);
        if (recursive) return recursive;

        // Add to pending checks before any recursive operations
        this.addPendingCheck(from, to);

        try {
            // Preserve same-declaration storage arguments before resolution.
            // Unrelated declarations bind independent parameters; compare their
            // substituted shapes and method contracts below instead.
            if (from.declaration === to.declaration && (from.genericArgs.length > 0 || to.genericArgs.length > 0)) {
                // Both must have same number of generic arguments
                if (from.genericArgs.length !== to.genericArgs.length) {
                    return failure(`Generic argument count mismatch: ${from.genericArgs.length} vs ${to.genericArgs.length}`);
                }

                // Check each generic argument
                for (let i = 0; i < from.genericArgs.length; i++) {
                    const fromArg = from.genericArgs[i];
                    const toArg = to.genericArgs[i];

                    // Check normal assignability for generic arguments
                    const result = this.isGenericArgumentAssignable(fromArg, toArg);
                    if (!result.success) {
                        return failure(`Generic argument ${i + 1} not assignable: ${result.message}`, result.incomplete);
                    }
                }
            }

            // Now resolve both references to check their actual types
            const resolvedFrom = this.typeProvider().resolveReference(from);
            const resolvedTo = this.typeProvider().resolveReference(to);

            // If either side resolved, try assignability on resolved types first.
            // This is required for cases where one side resolves to a class/interface
            // while the other remains a reference wrapper.
            if (resolvedFrom !== from || resolvedTo !== to) {
                const resolvedResult = this.isAssignable(resolvedFrom, resolvedTo);
                if (resolvedResult.success) {
                    return resolvedResult;
                }
                // If one side is no longer a reference, declaration-identity comparison
                // below is not meaningful, so return the resolved-type failure directly.
                if (!isReferenceType(resolvedFrom) || !isReferenceType(resolvedTo)) {
                    return resolvedResult;
                }
            }

            // If still reference types after resolution, they must reference the same declaration
            if (from.declaration !== to.declaration) {
                return failure(`References point to different declarations: ${from.declaration.name} vs ${to.declaration.name}`);
            }

            return success();
        } finally {
            // Always remove from pending checks, even if an error occurred
            this.removePendingCheck(from, to);
        }
    }

    /**
     * Checks if a type can be cast to another type.
     *
     * This is used for validating ordinary and checked cast expressions.
     * The rules are more permissive than assignability:
     * - Regular cast: Must be trivially safe (guaranteed to succeed)
     * - Safe cast: May fail, returns nullable
     *
     * @param from Source type being cast from
     * @param to Target type being cast to
     * @returns TypeCheckResult indicating if the cast is valid
     */
    canCastOrdinary(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        // `as` never tests the value (2.9.18.1): a nullable value does not convert to a type
        // that is not nullable, a nullable number does not convert to another number type,
        // and bool and the numbers do not convert into each other.
        const source = this.resolveDeepIfReference(this.accessType(from));
        const destination = this.resolveDeepIfReference(this.accessType(to));
        const isNumber = (t: TypeDescription) => isIntegerType(t) || isFloatType(t);
        if (isNullableType(source) && !isNullableType(destination) && !isAnyType(destination)) {
            return failure(`a nullable value does not convert to the type '${to.toString()}', which is not nullable: unwrap it with '!', '??' or a null check`);
        }
        if (isNullableType(source) && isNullableType(destination)) {
            const a = this.resolveDeepIfReference(this.accessType(source.baseType));
            const b = this.resolveDeepIfReference(this.accessType(destination.baseType));
            if ((isNumber(a) || isEnumType(a)) && (isNumber(b) || isEnumType(b)) && !this.areTypesEqual(a, b).success) {
                return failure(`a numeric conversion takes a value that is not nullable: unwrap it first`);
            }
        }
        const plainSource = isNullableType(source) ? this.resolveDeepIfReference(source.baseType) : source;
        const plainTarget = isNullableType(destination) ? this.resolveDeepIfReference(destination.baseType) : destination;
        if ((plainSource.kind === TypeKind.Bool && isNumber(plainTarget)) || (isNumber(plainSource) && plainTarget.kind === TypeKind.Bool)) {
            return failure(`bool and the numbers do not convert into each other: write the question out, 'if flag => 1 else 0' or 'n != 0'`);
        }
        if (isEnumType(plainSource) && isFloatType(plainTarget)) return success();
        // Ordinary object conversions cannot fabricate the nominal shape used
        // by subsequent narrowing, including after generic instantiation.
        let target = this.resolveDeepIfReference(this.accessType(to));
        if (isNullableType(target)) target = this.resolveDeepIfReference(this.accessType(target.baseType));
        if (isClassType(target) || this.asInterfaceType(target)) {
            return this.isAssignable(from, this.preserveConstInView(from, to, false));
        }
        return this.canCastTypes(from, to);
    }

    canCastTypes(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        // Explicit readonly casts use fits; other casts test runtime shapes.
        // The expression result separately retains its source permission.
        if (this.isConstQualified(to)) return this.isAssignable(from, to);
        if (this.isConstQualified(from)) return this.canCastTypes(this.accessType(from), to);
        // Exact equality is always allowed
        const equalityResult = this.areTypesEqual(from, to);
        if (equalityResult.success) {
            return success();
        }

        // Any type accepts everything
        if (isAnyType(to) || isAnyType(from)) {
            return success();
        }

        // Never type is castable to everything
        if (isNeverType(from)) {
            return success();
        }

        if (isSubstitutionLimitError(from) || isSubstitutionLimitError(to)) {
            return failure(`the comparison of '${from.toString()}' and '${to.toString()}' could not be completed (generic substitution ran out of depth)`, true);
        }

        // Error types propagate
        if (isErrorType(from) || isErrorType(to)) {
            return success();
        }

        // Unset types - treat as castable for now
        if (isUnsetType(from) || isUnsetType(to)) {
            return success();
        }

        // Resolve reference types before checking
        const resolvedFrom = this.resolveIfReference(from);
        const resolvedTo = this.resolveIfReference(to);

        // Union upcasts must fit on every path. Do not broaden them to the
        // permissive class-to-class runtime cast rule below. Result qualifiers
        // are retained independently of whether the target spells them.
        if (isUnionType(resolvedFrom)) {
            for (const member of resolvedFrom.types) {
                const result = this.isAssignable(member, this.preserveConstInView(member, resolvedTo, false));
                if (!result.success) return result;
            }
            return success();
        }

        // Primitive types - allow all primitive-to-primitive casts (numeric conversions, etc.)
        // This includes: u32 to i32, i32 to f32, etc.
        if (isIntegerType(resolvedFrom) && isIntegerType(resolvedTo)) {
            return success();
        }
        if (isFloatType(resolvedFrom) && isFloatType(resolvedTo)) {
            return success();
        }
        if (isIntegerType(resolvedFrom) && isFloatType(resolvedTo)) {
            return success();
        }
        if (isFloatType(resolvedFrom) && isIntegerType(resolvedTo)) {
            return success();
        }
        // A bool converts to and from a number explicitly (`flag as int` is 0 or 1)
        const isNumber = (t: TypeDescription) => isIntegerType(t) || isFloatType(t);
        if ((resolvedFrom.kind === TypeKind.Bool && isNumber(resolvedTo)) ||
            (isNumber(resolvedFrom) && resolvedTo.kind === TypeKind.Bool)) {
            return success();
        }

        // Integer and enum are castable
        if (isIntegerType(resolvedFrom) && isEnumType(resolvedTo)) {
            return success();
        }
        if (isEnumType(resolvedFrom) && isIntegerType(resolvedTo)) {
            return success();
        }

        // Null can always be cast to any nullable type
        if (resolvedFrom.kind === TypeKind.Null && isNullableType(resolvedTo)) {
            return success();
        }

        // Nullable types: can cast T to T? and T? to T
        if (isNullableType(resolvedFrom) && !isNullableType(resolvedTo)) {
            // Existing nullable compatibility; checked-cast and unwrap rules are validated separately.
            return this.canCastTypes(resolvedFrom.baseType, resolvedTo);
        }
        if (!isNullableType(resolvedFrom) && isNullableType(resolvedTo)) {
            // T to T? - always safe
            return this.canCastTypes(resolvedFrom, resolvedTo.baseType);
        }
        if (isNullableType(resolvedFrom) && isNullableType(resolvedTo)) {
            // T? to U? - check if T can be cast to U
            return this.canCastTypes(resolvedFrom.baseType, resolvedTo.baseType);
        }

        // Class to class - always allow casting between classes for runtime type checks
        // At runtime, a variable of one class type could hold an instance of another class
        if (isClassType(resolvedFrom) && isClassType(resolvedTo)) {
            return success();
        }

        // Class to interface - check if class implements interface (allowed for safe cast)
        const toInterface = this.asInterfaceType(resolvedTo);
        if (isClassType(resolvedFrom) && toInterface) {
            return this.isClassAssignableToInterface(resolvedFrom, toInterface);
        }

        // Interface to class - not guaranteed, but allowed for safe cast
        const fromInterface = this.asInterfaceType(resolvedFrom);
        if (fromInterface && isClassType(resolvedTo)) {
            // This is a downcast - we can't verify at compile time
            // But it's valid for safe cast (as?)
            return success();
        }

        // Variant constructor to parent variant - always safe. The same declaration keeps
        // its type arguments invariant (3.3.3); another variant is matched structurally.
        if (isVariantConstructorType(resolvedFrom)) {
            if (isReferenceType(to) && resolvedFrom.variantDeclaration === to.declaration) {
                return this.isVariantConstructorAssignableToVariantRef(resolvedFrom, to);
            }
            if (isVariantType(resolvedTo)) {
                return this.isVariantConstructorAssignableToVariant(resolvedFrom, resolvedTo);
            }
            if (isReferenceType(to)) {
                return this.isVariantConstructorAssignableToVariantRef(resolvedFrom, to);
            }
        }

        // Variant to variant constructor - downcast, NOT safe for regular 'as'
        // This is like casting from Animal to Cat - we don't know at compile-time
        // if the variant value is actually that specific constructor
        // Example: Option<u32> as Option.Some is NOT safe - could be Option.None!
        if (isVariantType(resolvedFrom) && isVariantConstructorType(resolvedTo)) {
            // Check if the constructor exists in the source variant
            const constructor = resolvedFrom.constructors.find(c => c.name === resolvedTo.constructorName);
            if (constructor) {
                // This is a downcast - return failure to indicate it's not safe for 'as'
                // A checked cast may test the constructor; plain as cannot.
                return failure(`Cannot safely cast variant to specific constructor - use 'as?' and unwrap the result if required`);
            }
            return failure(`Variant does not have constructor '${resolvedTo.constructorName}'`);
        }

        // Reference type to variant constructor
        if (isReferenceType(from) && isVariantConstructorType(resolvedTo)) {
            const resolvedFromVariant = this.typeProvider().resolveReference(from);
            if (isVariantType(resolvedFromVariant)) {
                const constructor = resolvedFromVariant.constructors.find(c => c.name === resolvedTo.constructorName);
                if (constructor) {
                    return success();
                }
                return failure(`Variant does not have constructor '${resolvedTo.constructorName}'`);
            }
        }

        // Array element type casting
        if (isArrayType(resolvedFrom) && isArrayType(resolvedTo)) {
            return this.canCastTypes(resolvedFrom.elementType, resolvedTo.elementType);
        }

        // Fallback to assignability check
        // If types are assignable, they're definitely castable
        return this.isAssignable(resolvedFrom, resolvedTo);
    }

    // ============================================================================
    // Type Substitution (delegates to standalone functions in type-substitution.ts)
    // ============================================================================

    /** Apply a function instance without conflating method, owner or captured binders. */
    substituteGenericBindings(type: TypeDescription, bindings: ReadonlyMap<ast.GenericType, TypeDescription>): TypeDescription {
        return substituteGenericsStandalone(type, new Map(), {
            ...this.substitutionDeps,
            parameterBinding: parameter => parameter.declaration ? bindings.get(parameter.declaration) : undefined
        }, this.substitutionState);
    }

    substituteGenerics(
        type: TypeDescription,
        substitutions: Map<string, TypeDescription>,
        context?: string,
        errors?: string[]
    ): TypeDescription {
        const self = substitutions.get('Self');
        if (self) {
            // Self is a contextual binder, not a generic parameter name. Generic
            // substitution may expand independent declarations; Self must not.
            const generics = new Map(substitutions);
            generics.delete('Self');
            const instantiated = generics.size
                ? substituteGenericsStandalone(type, generics, this.substitutionDeps, this.substitutionState, context, errors)
                : type;
            return this.specializeOwnedSelf(instantiated, self, type.node);
        }
        return substituteGenericsStandalone(type, substitutions, this.substitutionDeps, this.substitutionState, context, errors);
    }

    // ============================================================================
    // Type Simplification
    // ============================================================================

    /**
     * Simplifies a type by removing redundancies and normalizing.
     * 
     * Examples:
     * - (T | T) -> T
     * - (T? | null) -> T?
     * - Union of overlapping types -> simplified union
     * 
     * @param type Type to simplify
     * @returns Simplified type
     */
    simplifyType(type: TypeDescription): TypeDescription {
        if (isUnionType(type)) {
            return this.simplifyUnion(type);
        }

        if (isJoinType(type)) {
            return this.simplifyJoin(type);
        }

        // For other types, return as-is
        return type;
    }

    simplifyUnion(type: UnionTypeDescription): TypeDescription {
        // Flatten nested unions
        const flatTypes: TypeDescription[] = [];
        for (const t of type.types) {
            if (isUnionType(t)) {
                flatTypes.push(...t.types);
            } else {
                flatTypes.push(t);
            }
        }

        // Remove duplicates
        const uniqueTypes: TypeDescription[] = [];
        for (const t of flatTypes) {
            if (!uniqueTypes.some(existing => this.areTypesEqual(existing, t).success)) {
                uniqueTypes.push(t);
            }
        }

        // If only one type remains, return it
        if (uniqueTypes.length === 1) {
            return uniqueTypes[0];
        }

        const simplifiedUnion: UnionTypeDescription = {
            kind: TypeKind.Union,
            types: uniqueTypes,
            node: type.node,
            toString: () => uniqueTypes.map(t => t.toString()).join(' | ')
        };
        return simplifiedUnion;
    }

    simplifyJoin(type: JoinTypeDescription): TypeDescription {
        // Flatten nested joins
        const flatTypes: TypeDescription[] = [];
        for (const t of type.types) {
            if (isJoinType(t)) {
                flatTypes.push(...t.types);
            } else {
                flatTypes.push(t);
            }
        }

        // Resolve reference types, through alias chains, to get actual struct/interface definitions
        const resolvedTypes = flatTypes.map(t => this.resolveDeepIfReference(t));

        // Check if all types are structs - if so, merge them into a single struct
        const allStructs = resolvedTypes.every(t => isStructType(t));
        if (allStructs) {
            const structTypes = resolvedTypes.filter(isStructType);
            const mergedFields = new Map<string, { type: TypeDescription; sources: string[], nodes: AstNode[] }>();
            
            // Merge all struct fields
            for (const struct of structTypes) {
                const structName = struct.toString();
                for (const field of struct.fields) {
                    const existing = mergedFields.get(field.name);
                    if (existing && ast.isStructField(field.node) && field.node.isOverride) {
                        existing.type = field.type;
                        existing.sources.push(structName);
                        continue;
                    }
                    if (existing) {
                        // A name on both sides without `@` is reported at the join (3.1.11); the
                        // join keeps the left side's field, as the compiler's does
                        existing.sources.push(structName);
                        existing.nodes.push(field.node)
                    } else {
                        mergedFields.set(field.name, {
                            type: field.type,
                            sources: [structName],
                            nodes: [field.node]
                        });
                    }
                }
            }
            
            // Create a merged struct type with all fields
            const allFields = Array.from(mergedFields.entries()).map(([name, info]) =>
                this.typeFactory.createStructField(name, info.type, info.nodes[0])
            );
            return this.typeFactory.createStructType(allFields, false, type.node);
        }

        // Check if all types are interfaces - merge them similarly
        const allInterfaces = resolvedTypes.every(t => isInterfaceType(t));
        if (allInterfaces) {
            const interfaceTypes = resolvedTypes.filter(isInterfaceType);
            // Collect all methods from all interfaces
            const allMethods: MethodType[] = [];
            for (const iface of interfaceTypes) {
                allMethods.push(...this.collectInterfaceRequirementSources(iface).map(source => source.method));
            }
            // Requirements are already expanded with each operand's owner path.
            // Recollecting the raw parents would lose that path and duplicate them.
            return this.typeFactory.createInterfaceType(allMethods, [], type.node);
        }

        // Remove duplicates
        const uniqueTypes: TypeDescription[] = [];
        for (const t of resolvedTypes) {
            if (!uniqueTypes.some(existing => this.areTypesEqual(existing, t).success)) {
                uniqueTypes.push(t);
            }
        }

        // If only one type remains, return it
        if (uniqueTypes.length === 1) {
            return uniqueTypes[0];
        }

        const simplifiedJoin: JoinTypeDescription = {
            kind: TypeKind.Join,
            types: uniqueTypes,
            node: type.node,
            toString: () => uniqueTypes.map(t => t.toString()).join(' & ')
        };
        return simplifiedJoin;
    }

    // ============================================================================
    // Struct/Interface Join Type Utilities
    // ============================================================================

    /**
     * Checks if a type is a struct or a join of structs, and returns the resolved struct type.
     * This handles both direct struct types and join types that merge into a single struct.
     *
     * @param type The type to check
     * @returns The struct type if it's a struct or struct join, undefined otherwise
     *
     * @example
     * ```
     * asStructType({ kind: 'struct', fields: [...] }) → StructTypeDescription
     * asStructType(Coords & ZAttribute) → StructTypeDescription with merged fields
     * asStructType({ kind: 'u32' }) → undefined
     * ```
     */
    asStructType(type: TypeDescription): StructTypeDescription | undefined {
        // Direct struct type
        if (isStructType(type)) {
            return type;
        }

        // Join type - check if it resolves to a struct
        if (isJoinType(type)) {
            const simplified = this.simplifyJoin(type);
            if (isStructType(simplified)) {
                return simplified;
            }
        }

        return undefined;
    }

    /**
     * Checks if a type is an interface or a join of interfaces, and returns the resolved interface type.
     * This handles both direct interface types and join types that merge into a single interface.
     *
     * @param type The type to check
     * @returns The interface type if it's an interface or interface join, undefined otherwise
     *
     * @example
     * ```
     * asInterfaceType({ kind: 'interface', methods: [...] }) → InterfaceTypeDescription
     * asInterfaceType(IFoo & IBar) → InterfaceTypeDescription with merged methods
     * asInterfaceType({ kind: 'u32' }) → undefined
     * ```
     */
    asInterfaceType(type: TypeDescription): InterfaceTypeDescription | undefined {
        // Direct interface type
        if (isInterfaceType(type)) {
            return type;
        }

        // Join type - check if it resolves to an interface
        if (isJoinType(type)) {
            const simplified = this.simplifyJoin(type);
            if (isInterfaceType(simplified)) {
                return simplified;
            }
        }

        return undefined;
    }

    // ============================================================================
    // Type Narrowing
    // ============================================================================

    /**
     * Narrows a type based on a type check or condition.
     * Used for control flow analysis.
     * 
     * @param type Type to narrow
     * @param narrowTo Target type to narrow to
     * @returns Narrowed type, or never if narrowing is impossible
     */
    narrowType(type: TypeDescription, narrowTo: TypeDescription): TypeDescription {
        // If types are equal, narrowing succeeds
        if (this.areTypesEqual(type, narrowTo).success) {
            return type;
        }

        // Can't narrow to a broader type
        const narrowToTypeCheck = this.isAssignable(narrowTo, type);
        const typeToNarrowCheck = this.isAssignable(type, narrowTo);
        if (!narrowToTypeCheck.success && !typeToNarrowCheck.success) {
            // Return never type to indicate impossible narrowing
            return { kind: TypeKind.Never, toString: () => 'never' };
        }

        // If narrowing to a subtype, return the subtype
        if (narrowToTypeCheck.success) {
            return narrowTo;
        }

        // Union type narrowing
        if (isUnionType(type)) {
            const narrowedTypes = type.types
                .map(t => this.narrowType(t, narrowTo))
                .filter(t => !isNeverType(t));

            if (narrowedTypes.length === 0) {
                return { kind: TypeKind.Never, toString: () => 'never' };
            }

            if (narrowedTypes.length === 1) {
                return narrowedTypes[0];
            }

            const narrowedUnion: UnionTypeDescription = {
                kind: TypeKind.Union,
                types: narrowedTypes,
                node: type.node,
                toString: () => narrowedTypes.map(t => t.toString()).join(' | ')
            };
            return narrowedUnion;
        }

        // Default: return the target type
        return narrowTo;
    }

    /**
     * The name of a type parameter that sits under `?` somewhere in `types`, also inside the
     * definition of a named type it is a type argument of, and is substituted by `void`: the
     * instance would contain the inadmissible `void?` (3.1.8, 2.9.13.1). Generic substitution
     * normalizes nested nullables but never makes `void?` valid.
     */
    findNullableVoidSubstitution(types: readonly TypeDescription[], substitutions: ReadonlyMap<string, TypeDescription>): string | undefined {
        const isVoid = (name: string): boolean => {
            const arg = substitutions.get(name);
            return !!arg && this.resolveDeepIfReference(arg).kind === TypeKind.Void;
        };
        const seen = new Set<TypeDescription>();
        const entered = new Set<AstNode>();
        const visit = (type: TypeDescription | undefined, underNullable: boolean): string | undefined => {
            if (!type || seen.has(type)) return undefined;
            if (isGenericType(type)) return underNullable && isVoid(type.name) ? type.name : undefined;
            seen.add(type);
            if (isNullableType(type)) return visit(type.baseType, true);
            if (isArrayType(type)) return visit(type.elementType, false);
            if (isTupleType(type)) return firstOf(type.elementTypes.map(t => () => visit(t, false)));
            if (isFunctionType(type)) {
                return firstOf([...type.parameters.map(p => () => visit(p.type, false)), () => visit(type.returnType, false)]);
            }
            if (isStructType(type)) return firstOf(type.fields.map(f => () => visit(f.type, false)));
            if (isVariantType(type)) {
                return firstOf(type.constructors.flatMap(c => c.parameters.map(p => () => visit(p.type, false))));
            }
            if (isVariantConstructorType(type)) return firstOf(type.genericArgs.map(a => () => visit(a, false)));
            if (isReferenceType(type)) {
                // a parameter given as a type argument may sit under `?` in the named type's own
                // definition (`Maybe<T>` with `v: T?`); each definition is entered once, so a type
                // whose arguments grow at every level (`Weird<T[]>`) ends
                const inDefinition = () => {
                    if (entered.has(type.declaration) || !type.genericArgs.some(a => isGenericType(a) && isVoid(a.name))) return undefined;
                    entered.add(type.declaration);
                    return visit(this.resolveIfReference(type), false);
                };
                return firstOf([...type.genericArgs.map(a => () => visit(a, false)), inDefinition]);
            }
            return undefined;
        };
        const firstOf = (thunks: (() => string | undefined)[]): string | undefined => {
            for (const thunk of thunks) {
                const found = thunk();
                if (found) return found;
            }
            return undefined;
        };
        return firstOf(types.map(t => () => visit(t, false)));
    }

    // ============================================================================
    // Common Type Inference
    // ============================================================================

    /**
     * Find the common type of multiple types.
     *
     * Used for:
     * - Return type inference (all return statements)
     * - Array literal inference (all elements)
     * - Match expression inference (all arms)
     *
     * Strategy:
     * 1. If all types are identical → use that type
     * 2. If all are structs → find common fields (structural subtyping)
     * 3. If types are compatible via coercion → use the wider type (TODO)
     * 4. Otherwise → error type
     */
    getCommonType(types: TypeDescription[], literals?: readonly (CommonTypeLiteral | undefined)[]): TypeDescription {
        if (types.length === 0) {
            return this.typeFactory.createVoidType();
        }

        if (types.length === 1) {
            return types[0];
        }

        // Each type travels with the literal (if any) that produced it.
        let entries = types.map((type, i) => ({ type, literal: literals?.[i] }));

        // Filter out never types first - they're the bottom type and assignable to everything
        // This allows branches like `throw "error"` (never) to unify with other branches
        const nonNever = entries.filter(e => e.type.kind !== TypeKind.Never);
        
        // If all types are never, return never
        if (nonNever.length === 0) {
            return this.typeFactory.createNeverType();
        }
        
        // If we filtered out some never types and only one type remains, return it
        if (nonNever.length === 1) {
            return nonNever[0].type;
        }
        
        // Continue with non-never types
        entries = nonNever;

        // Filter out error types — they should not cascade into "Cannot infer common type" errors.
        // If some types are valid and some are errors, use the valid ones.
        const nonError = entries.filter(e => !isErrorType(e.type));
        if (nonError.length === 0) {
            return entries[0].type; // all errors — return first
        }
        if (nonError.length === 1) {
            return nonError[0].type;
        }
        entries = nonError;

        // Join access permissions and nullability independently of value shape. Only
        // outer wrappers are removed: fields, array elements and generic arguments
        // retain their invariant types. In particular, a temporary nonmutation
        // promise does not contribute const to a common type.
        const candidates = entries.map(e => {
            const resolved = this.resolveDeepIfReference(e.type);
            const nullable = isNullableType(resolved);
            const value = nullable ? resolved.baseType : e.type;
            return { value, nullable, qualified: this.isConstQualified(value) };
        });
        if (candidates.some(c => c.nullable || c.qualified)) {
            const shapes = candidates.map(c => this.accessType(c.value));
            const arrays = shapes.map(t => this.resolveDeepIfReference(t));
            const qualified = candidates.some(c => c.qualified);
            // Deep readonly arrays normalize element const. This is identity under
            // readonly access, not a common supertype of different element shapes.
            const elements = qualified && arrays.every(isArrayType)
                ? arrays.map(t => this.typeFactory.createConstType(t.elementType)) : undefined;
            let common = elements?.every(t => this.areTypesEqual(t, elements[0]).success)
                ? this.typeFactory.createArrayType(elements[0])
                : this.getCommonType(shapes, entries.map(e => e.literal));
            if (isErrorType(common)) return common;
            if (qualified) common = this.typeFactory.createConstType(common);
            if (candidates.some(c => c.nullable)) common = this.typeFactory.createNullableType(common);
            return common;
        }

        // Unsuffixed literals and `[]` take the type the other operands have (3.4.4 rule 3,
        // 2.9.20); they never widen an operand that already has a type of its own.
        types = this.adaptLiteralOperands(entries);

        // Handle type guards specially
        // Type guards can be unified with each other (if same parameter) or with bool
        const typeGuards = types.filter(isTypeGuardType);
        const boolTypes = types.filter(t => t.kind === TypeKind.Bool);
        const otherTypes = types.filter(t => !isTypeGuardType(t) && t.kind !== TypeKind.Bool);
        
        if (typeGuards.length > 0) {
            // If we have type guards mixed with bools or other types, result is bool
            if (boolTypes.length > 0 || otherTypes.length > 0) {
                return this.typeFactory.createBoolType();
            }
            
            // All are type guards - check if they reference the same parameter
            const firstGuard = typeGuards[0];
            const allSameParameter = typeGuards.every(g => g.parameterIndex === firstGuard.parameterIndex);
            
            if (!allSameParameter) {
                return this.typeFactory.createErrorType(
                    `Cannot infer common type: type guards reference different parameters`,
                    undefined,
                    types[0].node
                );
            }
            
            // Find common guarded type
            const guardedTypes = typeGuards.map(g => g.guardedType);
            const commonGuardedType = this.getCommonType(guardedTypes);
            
            if (isErrorType(commonGuardedType)) {
                return this.typeFactory.createErrorType(
                    `Cannot infer common type: type guard guarded types are incompatible`,
                    commonGuardedType.message,
                    types[0].node
                );
            }
            
            // Return a type guard with the common guarded type
            return this.typeFactory.createTypeGuardType(
                firstGuard.parameterName,
                firstGuard.parameterIndex,
                commonGuardedType,
                types[0].node
            );
        }

        // Separate null types from non-null types
        const nullTypes = types.filter(t => t.kind === TypeKind.Null);
        const nonNullTypes = types.filter(t => t.kind !== TypeKind.Null);

        // If all types are null, return null
        if (nonNullTypes.length === 0) {
            return this.typeFactory.createNullType();
        }

        // Find common type of non-null types
        let commonType: TypeDescription;

        if (nonNullTypes.length === 1) {
            commonType = nonNullTypes[0];
        } else {
            // CRITICAL FIX: Handle arrays specially to recursively find common element types
            // This allows u32?[] and u32[] to unify to u32?[]
            const allArrays = nonNullTypes.every(t => isArrayType(t));
            if (allArrays) {
                // Existing arrays are invariant: only identical element types combine (3.4.4
                // rule 7, 3.3.5). No element type is widened.
                const arrayTypes = nonNullTypes.filter(isArrayType);
                const firstArray = arrayTypes[0];
                if (!arrayTypes.every(a => this.areTypesEqual(a.elementType, firstArray.elementType).success)) {
                    return this.typeFactory.createErrorType(
                        `Cannot infer common type: arrays with different element types have none: ${nonNullTypes.map(t => t.toString()).join(', ')}`,
                        undefined,
                        types[0].node
                    );
                }
                commonType = firstArray;
            }
            // CRITICAL FIX: Handle tuples specially to recursively find common element types
            // This allows tuples with different element types at each position to unify
            // Example: (u32, f32) and (u32, f32) unify to (u32, f32)
            // Example: (Result.Ok<u32, never>, f32) and (Result.Err<never, string>, f32) unify to (Result<u32, string>, f32)
            else if (nonNullTypes.every(t => isTupleType(t))) {
                const tupleTypes = nonNullTypes.filter(isTupleType);
                
                // All tuples must have the same arity (number of elements)
                const firstTuple = tupleTypes[0];
                const allSameArity = tupleTypes.every(t => t.elementTypes.length === firstTuple.elementTypes.length);
                
                if (!allSameArity) {
                    return this.typeFactory.createErrorType(
                        `Cannot infer common type: tuples have different arities: ${types.map(t => t.toString()).join(', ')}`,
                        undefined,
                        types[0].node
                    );
                }
                
                // Find common type for each position
                const commonElementTypes: TypeDescription[] = [];
                for (let i = 0; i < firstTuple.elementTypes.length; i++) {
                    const typesAtPosition = tupleTypes.map(t => t.elementTypes[i]);
                    const commonTypeAtPosition = this.getCommonType(typesAtPosition);
                    
                    if (isErrorType(commonTypeAtPosition)) {
                        return this.typeFactory.createErrorType(
                            `Cannot infer common type: tuple element at position ${i + 1} has incompatible types: ${typesAtPosition.map(t => t.toString()).join(', ')}`,
                            undefined,
                            types[0].node
                        );
                    }
                    
                    commonElementTypes.push(commonTypeAtPosition);
                }
                
                commonType = this.typeFactory.createTupleType(commonElementTypes, types[0].node);
            }
            // Handle function types by recursively finding common return type
            // This allows [fn() -> Result.Ok<i32, never>, fn() -> Result.Err<never, string>] to unify
            // CRITICAL FIX: Resolve reference types to handle type aliases like StringGuard
            else if (nonNullTypes.every(t => {
                const resolved = this.resolveIfReference(t);
                return isFunctionType(resolved);
            })) {
                // Resolve any references to get actual function types
                const functionTypes = nonNullTypes.map(t => this.resolveIfReference(t)).filter(isFunctionType);
                const commonFunction = this.getCommonFunctionType(functionTypes, types[0].node);
                if (isErrorType(commonFunction)) {
                    return commonFunction;
                }
                commonType = commonFunction;
            }
            // CRITICAL FIX: Check if types differ only in nullability
            // This allows u32? and u32 to unify to u32?
            else {
                const normalizeForComparison = (type: TypeDescription): TypeDescription => {
                    // Member access like Status.Err can produce enum values typed from a meta-enum context.
                    // For common-type inference, compare against the concrete enum type.
                    return isMetaEnumType(type) ? type.baseEnum : type;
                };

                // Unwrap any nullable types and check if base types are identical
                const unwrappedTypes = nonNullTypes.map(t => ({
                    original: t,
                    base: normalizeForComparison(isNullableType(t) ? t.baseType : t),
                    wasNullable: isNullableType(t)
                }));

                const firstBase = unwrappedTypes[0].base;
                const allBasesIdentical = unwrappedTypes.every(item =>
                    this.areTypesEqual(item.base, firstBase).success
                );

                if (allBasesIdentical) {
                    // All types have the same base type, possibly with different nullability
                    commonType = firstBase;
                    
                    // If any were nullable, make the result nullable
                    if (unwrappedTypes.some(item => item.wasNullable)) {
                        commonType = this.typeFactory.createNullableType(commonType, types[0].node);
                    }
                } else {
                    // Handle mixed numeric types (e.g. u32 and i32 -> i64, u32 and f64 -> f64)
                    // Distinct numeric types have no common type: numbers never widen
                    // implicitly (3.4.4 rule 3, 3.3.6).
                    const resolvedNumericCandidates = nonNullTypes.map(t => this.resolveIfReference(t));
                    const allNumeric = resolvedNumericCandidates.every(isNumericType);
                    if (allNumeric) {
                        return this.typeFactory.createErrorType(
                            `Cannot infer common type: numbers never convert implicitly: found ${types.map(t => t.toString()).join(', ')}`,
                            undefined,
                            types[0].node
                        );
                    } else {
                    // CRITICAL: Handle string literal + string combinations FIRST
                    // String literals should widen to string when mixed with string type
                    // This enables: string ∪ "VarDecl" → string
                    // Resolve references so named string enums (e.g., FileOpenMode) are recognized
                    const resolvedStringCandidates = nonNullTypes.map(t => this.resolveIfReference(t));
                    const hasString = resolvedStringCandidates.some(t => t.kind === TypeKind.String);
                    const hasStringLiterals = resolvedStringCandidates.some(t => isStringLiteralType(t));
                    const hasStringEnums = resolvedStringCandidates.some(t => isStringEnumType(t));
                    const allStringRelated = resolvedStringCandidates.every(t =>
                        t.kind === TypeKind.String || isStringLiteralType(t) || isStringEnumType(t)
                    );
                    
                    if (allStringRelated && (hasString || hasStringLiterals || hasStringEnums)) {
                        // If any is string type, widen all to string
                        if (hasString) {
                            commonType = this.typeFactory.createStringType();
                        } else {
                            // All are string literals/enums - combine them into a string enum
                            const allLiterals = nonNullTypes.filter(isStringLiteralType);
                            const allEnums = nonNullTypes.filter(isStringEnumType);
                            
                            // Collect all string values
                            const values = new Set<string>();
                            for (const lit of allLiterals) {
                                values.add(lit.value);
                            }
                            for (const enumType of allEnums) {
                                for (const val of enumType.values) {
                                    values.add(val);
                                }
                            }
                            
                            commonType = this.typeFactory.createStringEnumType(Array.from(values), types[0].node);
                        }
                    } else {
                        // Check if all non-null types are identical
                        const firstType = nonNullTypes[0];
                        const allIdentical = nonNullTypes.every(t => this.areTypesEqual(t, firstType).success);

                        if (allIdentical) {
                            commonType = firstType;
                        } else {
                            // Handle mixed reference/concrete forms that resolve to the same type
                            // (e.g. Enum and enum{...} from enum member expressions).
                            const resolvedReferenceTypes = nonNullTypes.map(
                                t => normalizeForComparison(this.resolveIfReference(t))
                            );
                            const firstResolvedReferenceType = resolvedReferenceTypes[0];
                            const allResolvedReferencesIdentical = resolvedReferenceTypes.every(t =>
                                this.areTypesEqual(t, firstResolvedReferenceType).success
                            );

                            if (allResolvedReferencesIdentical) {
                                commonType = firstResolvedReferenceType;
                            } else {
                                // CRITICAL: Check if types differ only by generic constraints
                                // This handles: T: Numeric and Numeric should unify to Numeric
                                // Resolve any generics to their constraints for comparison
                                const resolvedTypes = nonNullTypes.map(t => this.resolveIfGeneric(t));
                                const firstResolved = resolvedTypes[0];
                                const allResolvedIdentical = resolvedTypes.every(t =>
                                    this.areTypesEqual(t, firstResolved).success
                                );
                                
                                if (allResolvedIdentical) {
                                    // All types resolve to the same constraint - use the constraint
                                    commonType = firstResolved;
                                } else {
                                // Check if all are struct types (or join types that resolve to structs) - use structural subtyping
                                const structTypes = nonNullTypes.map(t => this.asStructType(t)).filter((t): t is StructTypeDescription => t !== undefined);
                                if (structTypes.length === nonNullTypes.length) {
                                    // All types are structs or resolve to structs
                                    commonType = this.getCommonStructType(structTypes);
                                    // Check if getCommonStructType returned an error
                                    if (isErrorType(commonType)) {
                                        return commonType;
                                    }
                                } else {
                                    // Check if all are references to the same declaration (e.g., Result<i32, never> and Result<never, string>)
                                    // This handles arrays of variant constructor calls: [Result.Ok(1), Result.Err("error")]
                                    const allReferences = nonNullTypes.every(t => isReferenceType(t));
                                    if (allReferences) {
                                        const referenceTypes = nonNullTypes.filter(isReferenceType);
                                        const firstDecl = referenceTypes[0].declaration;

                                        // Check if all references point to the same declaration
                                        const allSameDecl = referenceTypes.every(ref => ref.declaration === firstDecl);
                                        if (allSameDecl) {
                                            // Unify generic arguments across all references
                                            commonType = this.getCommonReferenceType(referenceTypes);
                                            // Instances with different arguments may still share a structure (3.4.4)
                                            if (isErrorType(commonType) && !(ast.isTypeDeclaration(firstDecl) && ast.isVariantType(firstDecl.definition))) {
                                                const structural = this.computeLeastUpperBound(referenceTypes);
                                                if (!isErrorType(structural)) commonType = structural;
                                            }
                                            // Check if getCommonReferenceType returned an error
                                            if (isErrorType(commonType)) {
                                                return commonType;
                                            }
                                        } else {
                                            // Different declarations - try structural LUB (NEW!)
                                            // This enables finding common supertypes for structural subtypes
                                            // Example: [AstNode, VarDecl] → struct { _type: string }
                                            commonType = this.computeLeastUpperBound(referenceTypes);
                                            if (isErrorType(commonType)) {
                                                return commonType;
                                            }
                                        }
                                    } else {
                                        // Check if all are variant constructors - unify generic arguments
                                        const allVariantConstructors = nonNullTypes.every(t => isVariantConstructorType(t));
                                        if (allVariantConstructors) {
                                            commonType = this.getCommonVariantConstructorType(nonNullTypes.filter(isVariantConstructorType));
                                            // Check if getCommonVariantConstructorType returned an error
                                            if (isErrorType(commonType)) {
                                                return commonType;
                                            }
                                        } else {
                                            // Check for MIXED case: ReferenceTypes and VariantConstructorTypes to the same variant
                                            // Example: Result<U, E> and Result.Err<never, E> should unify to Result<U, E>
                                            const hasReferences = nonNullTypes.some(t => isReferenceType(t));
                                            const hasConstructors = nonNullTypes.some(t => isVariantConstructorType(t));
                                            
                                            if (hasReferences && hasConstructors) {
                                                // Try to unify mixed references and constructors
                                                const unified = this.getCommonMixedVariantTypes(nonNullTypes);
                                                if (!isErrorType(unified)) {
                                                    commonType = unified;
                                                } else {
                                                    return unified;
                                                }
                                            } else {
                                                return this.typeFactory.createErrorType(
                                                    `Cannot infer common type: found ${types.map(t => t.toString()).join(', ')}`,
                                                    undefined,
                                                    firstType.node
                                                );
                                            }
                                        }
                                    }
                                }
                                }
                            }
                        }
                    }
                    }
                }
            }
        }

        // If we had any nulls, wrap the common type in Nullable (but only once)
        if (nullTypes.length > 0) {
            // Don't double-wrap if commonType is already nullable
            if (isNullableType(commonType)) {
                return commonType;
            }
            const nullableType = this.typeFactory.createNullableType(commonType, types[0].node);

            // BNT v2: nullable basic types (int?, f64?, etc.) are now legal.
            // No error for nullable basic types in common type computation.

            return nullableType;
        }

        return commonType;
    }

    /**
     * Find the common type for references to the same declaration with different generic arguments.
     *
     * This handles arrays like:
     * ```
     * [Result.Ok(1), Result.Err("error")]
     * → [Result<i32, never>, Result<never, string>]
     * → Result<i32, string>[]
     * ```
     *
     * Strategy:
     * - For each generic parameter position, collect all types
     * - Replace `never` with concrete types from other elements
     * - All concrete types in a position must be identical
     */
    private getCommonReferenceType(types: TypeDescription[]): TypeDescription {
        // We know all types are ReferenceType from the caller
        const referenceTypes = types.filter(isReferenceType);
        if (referenceTypes.length === 0) {
            return this.typeFactory.createErrorType('Expected reference types', undefined, types[0].node);
        }
        
        const firstRef = referenceTypes[0];
        const declaration = firstRef.declaration;
        const numGenericParams = firstRef.genericArgs.length;

        // If no generic parameters, all types are identical
        if (numGenericParams === 0) {
            return firstRef;
        }

        // Only a variant's unused constructor arguments may be `never` and be filled by
        // the other values (3.4.4 rule 5); other generic types require identical
        // arguments (rule 7).
        const isVariantDeclaration = ast.isTypeDeclaration(declaration) && ast.isVariantType(declaration.definition);
        if (!isVariantDeclaration) {
            const allIdentical = referenceTypes.every(ref => ref.genericArgs.every((arg, i) =>
                this.areTypesEqual(arg, firstRef.genericArgs[i]).success));
            return allIdentical ? firstRef : this.typeFactory.createErrorType(
                `Cannot infer common type: ${referenceTypes.map(t => t.toString()).join(', ')} have different type arguments`,
                undefined,
                firstRef.node
            );
        }

        // Unify generic arguments across all references
        const unifiedGenericArgs: TypeDescription[] = [];

        for (let i = 0; i < numGenericParams; i++) {
            // Collect all types at this position
            const typesAtPosition = referenceTypes.map(ref => ref.genericArgs[i]);

            // Filter out never types
            const concreteTypes = typesAtPosition.filter(t => t.kind !== TypeKind.Never);

            if (concreteTypes.length === 0) {
                // All are never - keep never
                unifiedGenericArgs.push(this.typeFactory.createNeverType());
            } else {
                // Check if all concrete types are identical
                const firstConcreteType = concreteTypes[0];
                const allIdentical = concreteTypes.every(t => this.areTypesEqual(t, firstConcreteType).success);

                if (allIdentical) {
                    // All concrete types match - use that type
                    unifiedGenericArgs.push(firstConcreteType);
                } else {
                    // Multiple different concrete types - error
                    return this.typeFactory.createErrorType(
                        `Cannot infer common type: generic parameter at position ${i + 1} has incompatible types: ${concreteTypes.map(t => t.toString()).join(', ')}`,
                        undefined,
                        firstRef.node
                    );
                }
            }
        }

        // Create a reference to the same declaration with unified generic arguments
        return this.typeFactory.createReferenceType(declaration, unifiedGenericArgs, firstRef.node);
    }

    /**
     * Find the common struct type (intersection of fields).
     *
     * Type-C uses structural subtyping for structs:
     * - `{x: u32, y: u32, z: u32}` is compatible with `{x: u32, y: u32}`
     * - Common fields must have EXACT matching types (u32 ≠ u64)
     *
     * Example:
     * ```
     * {x: 1u32, y: 2u32}         // struct { x: u32, y: u32 }
     * {x: 3u32, y: 4u32, z: 5u32} // struct { x: u32, y: u32, z: u32 }
     * → struct { x: u32, y: u32 }  // Common fields only
     * ```
     */
    private getCommonStructType(types: TypeDescription[]): TypeDescription {
        return this.orderedCommonPrefix(types.filter(isStructType), types[0].node);
    }

    /**
     * The common type of structs: their longest nonempty common ordered prefix, field names
     * and identical field types position by position (3.4.4 rule 4). A field whose types are
     * compatible but not identical ends the prefix; field order is significant, so reordered
     * structs share only the fields before the first difference. No compatible-field view is
     * inferred.
     */
    private orderedCommonPrefix(structs: readonly StructTypeDescription[], node?: AstNode): TypeDescription {
        const first = structs[0];
        const prefix: StructFieldType[] = [];
        for (let i = 0; i < first.fields.length; i++) {
            const field = first.fields[i];
            const shared = structs.every(st => {
                const other = st.fields[i];
                return other !== undefined && other.name === field.name && this.areTypesEqual(other.type, field.type).success;
            });
            if (!shared) break;
            prefix.push(field);
        }
        if (prefix.length === 0) {
            return this.typeFactory.createErrorType(
                `Cannot infer common struct type: ${structs.map(st => st.toString()).join(', ')} share no ordered prefix of identical fields`,
                undefined,
                node ?? first.node
            );
        }
        if (structs.every(st => st.fields.length === prefix.length)) {
            return first;
        }
        return this.typeFactory.createStructType(prefix, false, node ?? first.node);
    }

    /**
     * The common type of function values (3.4.4 rule 7): identical ordered parameter types,
     * a parameter is `mut` when any candidate's is (a non-mut parameter fits a mut one), and
     * a common result every candidate's result fits without conversion (3.3.4). Coroutine
     * and plain functions never merge.
     */
    private getCommonFunctionType(functionTypes: readonly FunctionTypeDescription[], node?: AstNode): TypeDescription {
        const first = functionTypes[0];
        const fail = (why: string) => this.typeFactory.createErrorType(
            `Cannot infer common type: ${why}: ${functionTypes.map(t => t.toString()).join(', ')}`, undefined, node);
        if (!functionTypes.every(fn => fn.fnType === first.fnType)) {
            return fail('function and coroutine function values do not combine');
        }
        if (!functionTypes.every(fn => fn.parameters.length === first.parameters.length)) {
            return fail('function parameter counts differ');
        }
        for (let i = 0; i < first.parameters.length; i++) {
            if (!functionTypes.every(fn => this.areTypesEqual(fn.parameters[i].type, first.parameters[i].type).success)) {
                return fail(`function parameter ${i + 1} types are not identical`);
            }
        }
        const commonResult = this.getCommonType(functionTypes.map(fn => fn.returnType));
        if (isErrorType(commonResult)) {
            return fail('function results have no common type');
        }
        const candidate = this.typeFactory.createFunctionType(
            first.parameters.map((p, i) => ({
                name: p.name,
                type: p.type,
                isMut: functionTypes.some(fn => fn.parameters[i].isMut),
                flows: functionTypes.some(fn => fn.parameters[i].flows),
                hasDefault: false
            })),
            commonResult,
            first.fnType,
            first.genericParameters,
            node,
            functionTypes.every(fn => fn.returnsNew)
        );
        if (!functionTypes.every(fn => this.isFunctionAssignable(fn, candidate).success)) {
            return fail('a function result does not fit the common result without conversion');
        }
        return candidate;
    }

    /**
     * Operands that came from unsuffixed numeric literals or `[]` adopt the common type of
     * the operands that have a type of their own when they fit it (2.9.20, 3.4.4 rule 3).
     * When every operand is such a literal, they take the one natural type all of them
     * fit, as array literal elements do: `1` and `2.5` are f64. An operand that cannot
     * adapt keeps its own type, and the combination fails on it.
     */
    private adaptLiteralOperands(entries: readonly { type: TypeDescription; literal?: CommonTypeLiteral }[]): TypeDescription[] {
        const types = entries.map(e => e.type);
        const flexible = entries.filter(e => e.literal);
        if (flexible.length === 0) return types;
        const fixed = entries.filter(e => !e.literal && e.type.kind !== TypeKind.Null);
        let target: TypeDescription | undefined;
        if (fixed.length > 0) {
            const fixedCommon = this.getCommonType(fixed.map(e => e.type));
            if (!isErrorType(fixedCommon)) target = fixedCommon;
        } else {
            const naturals: TypeDescription[] = [];
            for (const e of flexible) {
                if (!naturals.some(t => this.areTypesEqual(t, e.type).success)) naturals.push(e.type);
            }
            const fitting = naturals.filter(candidate => flexible.every(e => e.literal!.adaptsTo(candidate)));
            target = fitting.length === 1 ? fitting[0] : undefined;
        }
        if (!target) return types;
        const chosen = target;
        return entries.map(e => (e.literal && e.literal.adaptsTo(chosen) ? chosen : e.type));
    }

    /**
     * The members of class and interface types that every one of them provides, as one
     * requirement each (3.4.4 rule 6): the same name, identical parameter types, a result
     * every member's result fits without conversion, `mut` where any implementation needs
     * it and `pure` only when every one promises it. Members that do not agree are left
     * out; they are not an error unless nothing is left.
     */
    private commonMethodRequirements(methodLists: readonly (readonly MethodType[])[]): MethodType[] {
        const result: MethodType[] = [];
        for (const method of methodLists[0]) {
            if (method.isStatic || method.isLocal || method.names.includes('init')) continue;
            const matches = methodLists.map(list => list.find(other =>
                !other.isStatic && !other.isLocal &&
                other.names.some(n => method.names.includes(n)) &&
                other.parameters.length === method.parameters.length &&
                other.parameters.every((p, i) => this.areTypesEqual(p.type, method.parameters[i].type).success)));
            if (matches.some(m => !m)) continue;
            const found = matches as MethodType[];
            const names = method.names.filter(n => found.every(m => m.names.includes(n)));
            if (names.length === 0 || result.some(r => r.names.some(n => names.includes(n)) &&
                r.parameters.every((p, i) => this.areTypesEqual(p.type, method.parameters[i].type).success))) continue;
            const results = found.map(m => m.returnType);
            const commonResult = this.getCommonType(results);
            if (isErrorType(commonResult)) continue;
            const promise = this.typeFactory.createFunctionType([], commonResult, 'fn', [], method.node);
            const conversionFree = results.every(r =>
                this.isFunctionAssignable(this.typeFactory.createFunctionType([], r, 'fn', [], method.node), promise).success);
            if (!conversionFree) continue;
            result.push({
                names,
                flowsSelf: found.some(methodExports),
                returnsNew: found.every(methodFresh),
                parameters: method.parameters.map((p, i) => ({
                    ...p, isMut: found.some(m => m.parameters[i]?.isMut), flows: found.some(m => methodFlows(m, i))
                })),
                returnType: commonResult,
                genericParameters: method.genericParameters,
                isStatic: false,
                isOverride: false,
                isLocal: false,
                isPure: found.every(m => m.isPure),
                node: method.node
            });
        }
        return result;
    }

    /**
     * Find the common type for variant constructors by unifying their generic arguments.
     *
     * Type-C allows variant constructors to be subtypes of their base variant:
     * - `Result.Ok<i32, never>` is a subtype of `Result<i32, E>` for any E
     * - `Result.Err<never, string>` is a subtype of `Result<T, string>` for any T
     *
     * When constructors are in an array, we unify their generic arguments:
     * - `never` is replaced by concrete types from other constructors
     * - All concrete types in a position must be identical or one must be never
     *
     * Example:
     * ```
     * [Result.Ok(1), Result.Err("error")]
     * → [Result<i32, never>.Ok, Result<never, string>.Err]
     * → Result<i32, string>[]
     * ```
     */
    private getCommonVariantConstructorType(types: VariantConstructorTypeDescription[]): TypeDescription {
        const firstConstructor = types[0];

        // Extract base variant declaration (prefer variantDeclaration field)
        let baseVariantDecl: ast.TypeDeclaration | undefined = firstConstructor.variantDeclaration;

        // Fallback to extracting from baseVariant.node if declaration not available
        if (!baseVariantDecl) {
            const variantAstNode = firstConstructor.baseVariant.node;
            if (variantAstNode && ast.isVariantType(variantAstNode)) {
                baseVariantDecl = AstUtils.getContainerOfType(variantAstNode, ast.isTypeDeclaration);
            }
        }

        if (!baseVariantDecl) {
            return this.typeFactory.createErrorType(
                'Cannot infer common type: variant constructor has no base variant declaration',
                undefined,
                firstConstructor.node
            );
        }

        // Check that all constructors belong to the same base variant
        const allSameBase = types.every(constructor => {
            // Prefer variantDeclaration field for comparison
            const constructorDecl = constructor.variantDeclaration;
            if (constructorDecl) {
                return constructorDecl === baseVariantDecl;
            }
            // Fallback to node comparison
            const constructorVariantNode = constructor.baseVariant.node;
            if (constructorVariantNode && ast.isVariantType(constructorVariantNode)) {
                const decl = AstUtils.getContainerOfType(constructorVariantNode, ast.isTypeDeclaration);
                return decl === baseVariantDecl;
            }
            return false;
        });

        if (!allSameBase) {
            return this.typeFactory.createErrorType(
                `Cannot infer common type: variant constructors from different variants: ${types.map(t => t.toString()).join(', ')}`,
                undefined,
                firstConstructor.node
            );
        }

        // Unify generic arguments across all constructors
        // For each generic parameter position, collect all types and merge
        const numGenericParams = firstConstructor.genericArgs.length;
        const unifiedGenericArgs: TypeDescription[] = [];

        for (let i = 0; i < numGenericParams; i++) {
            // Collect all types at this position
            const typesAtPosition = types.map(constructor => constructor.genericArgs[i]);

            // Filter out never types
            const concreteTypes = typesAtPosition.filter(t => t.kind !== TypeKind.Never);

            if (concreteTypes.length === 0) {
                // All are never - keep never
                unifiedGenericArgs.push(this.typeFactory.createNeverType());
            } else {
                // Check if all concrete types are identical
                const firstConcreteType = concreteTypes[0];
                const allIdentical = concreteTypes.every(t => this.areTypesEqual(t, firstConcreteType).success);

                if (allIdentical) {
                    // All concrete types match - use that type
                    unifiedGenericArgs.push(firstConcreteType);
                } else {
                    // Multiple different concrete types - error
                    return this.typeFactory.createErrorType(
                        `Cannot infer common type: generic parameter at position ${i + 1} has incompatible types: ${concreteTypes.map(t => t.toString()).join(', ')}`,
                        undefined,
                        firstConstructor.node
                    );
                }
            }
        }

        // Create a reference to the base variant with unified generic arguments
        return this.typeFactory.createReferenceType(baseVariantDecl, unifiedGenericArgs, firstConstructor.node);
    }

    /**
     * Find the common type for a mix of ReferenceTypes and VariantConstructorTypes to the same variant.
     *
     * This handles cases like:
     * ```
     * match r: Result<T, E> {
     *     Result.Ok(v) => f(v),        // Returns Result<U, E>
     *     Result.Err(e) => Result.Err(e) // Returns Result.Err<never, E>
     * }
     * → Result<U, E>
     * ```
     *
     * Strategy:
     * - Convert all VariantConstructorTypes to their base variant references
     * - Unify generic arguments across all types (references and constructors)
     * - Return a ReferenceType with unified generics
     */
    private getCommonMixedVariantTypes(types: TypeDescription[]): TypeDescription {
        // Extract base variant declaration - try to find it from any type
        let baseVariantDecl: ast.TypeDeclaration | undefined;
        
        // First try to find from ReferenceTypes
        for (const type of types) {
            if (isReferenceType(type)) {
                baseVariantDecl = type.declaration;
                break;
            }
        }
        
        // If not found, try VariantConstructorTypes
        if (!baseVariantDecl) {
            for (const type of types) {
                if (isVariantConstructorType(type)) {
                    baseVariantDecl = type.variantDeclaration;
                    break;
                }
            }
        }
        
        if (!baseVariantDecl) {
            return this.typeFactory.createErrorType(
                'Cannot infer common type: no base variant declaration found',
                undefined,
                types[0].node
            );
        }
        
        // Check that all types belong to the same base variant
        const allSameBase = types.every(type => {
            if (isReferenceType(type)) {
                return type.declaration === baseVariantDecl;
            }
            if (isVariantConstructorType(type)) {
                return type.variantDeclaration === baseVariantDecl;
            }
            return false;
        });
        
        if (!allSameBase) {
            return this.typeFactory.createErrorType(
                `Cannot infer common type: types belong to different variants`,
                undefined,
                types[0].node
            );
        }
        
        // Extract generic arguments from each type
        // For ReferenceType: use genericArgs directly
        // For VariantConstructorType: use genericArgs (they represent the same thing)
        const allGenericArgs = types.map(type => {
            if (isReferenceType(type)) {
                return [...type.genericArgs]; // Create mutable copy
            }
            if (isVariantConstructorType(type)) {
                return [...type.genericArgs]; // Create mutable copy
            }
            const emptyArray: TypeDescription[] = [];
            return emptyArray;
        });
        
        // Determine number of generic parameters
        const numGenericParams = allGenericArgs[0]?.length ?? 0;
        
        // Unify generic arguments across all types
        const unifiedGenericArgs: TypeDescription[] = [];
        
        for (let i = 0; i < numGenericParams; i++) {
            // Collect all types at this position
            const typesAtPosition = allGenericArgs.map(args => args[i]).filter(Boolean);
            
            // Filter out never types
            const concreteTypes = typesAtPosition.filter(t => t.kind !== TypeKind.Never);
            
            if (concreteTypes.length === 0) {
                // All are never - keep never
                unifiedGenericArgs.push(this.typeFactory.createNeverType());
            } else {
                // Check if all concrete types are identical
                const firstConcreteType = concreteTypes[0];
                const allIdentical = concreteTypes.every(t => this.areTypesEqual(t, firstConcreteType).success);
                
                if (allIdentical) {
                    // All concrete types match - use that type
                    unifiedGenericArgs.push(firstConcreteType);
                } else {
                    // Multiple different concrete types - error
                    return this.typeFactory.createErrorType(
                        `Cannot infer common type: generic parameter at position ${i + 1} has incompatible types: ${concreteTypes.map(t => t.toString()).join(', ')}`,
                        undefined,
                        types[0].node
                    );
                }
            }
        }
        
        // Create a reference to the base variant with unified generic arguments
        return this.typeFactory.createReferenceType(baseVariantDecl, unifiedGenericArgs, types[0].node);
    }

    // ============================================================================
    // Least Upper Bound (LUB) Algorithm for Structural Subtyping
    // ============================================================================

    /**
     * Resolves a type to its underlying structural representation.
     * This enables structural comparison across different named types.
     *
     * Resolution rules (TypeScript-style):
     * - ReferenceType → resolve via TypeProvider to get actual type definition
     * - NullableType → unwrap to base type (nullability handled separately)
     * - JoinType → simplify to merged struct/interface if possible
     * - Other → return as-is
     *
     * @param type The type to resolve
     * @returns The underlying structural type
     *
     * @example
     * ```
     * resolveToStructuralType(AstNode ref) → struct { _type: string }
     * resolveToStructuralType(u32?) → u32
     * resolveToStructuralType(Point & HasZ) → struct { x: f64, y: f64, z: f64 }
     * ```
     */
    private resolveToStructuralType(type: TypeDescription): TypeDescription {
        // Unwrap references to get actual type definitions
        if (isReferenceType(type)) {
            const resolved = this.typeProvider().resolveReference(type);
            // Recursively resolve in case reference points to another reference
            if (resolved !== type) {
                return this.resolveToStructuralType(resolved);
            }
            return resolved;
        }
        
        // Unwrap nullable - nullability is handled at higher level
        if (isNullableType(type)) {
            return this.resolveToStructuralType(type.baseType);
        }
        
        // Simplify join types to merged struct/interface if possible
        if (isJoinType(type)) {
            const simplified = this.simplifyJoin(type);
            if (simplified !== type && !isJoinType(simplified)) {
                return this.resolveToStructuralType(simplified);
            }
            return simplified;
        }
        
        // Already a structural type
        return type;
    }

    /**
     * Groups types by their structural category for category-specific LUB computation.
     *
     * Categories (TypeScript-inspired):
     * - 'struct': Structural record types with fields
     * - 'class': Nominal class types (name-based identity)
     * - 'interface': Structural interface types with methods
     * - 'variant': Algebraic data types with constructors
     * - 'string-enum': String literal unions
     * - 'primitive': Primitives (u32, string, etc.)
     * - 'array': Array types
     * - 'function': Function types
     * - 'other': Everything else
     *
     * @param types Array of types to group
     * @returns Map from category name to types in that category
     */
    private groupTypesByCategory(types: TypeDescription[]): Map<string, TypeDescription[]> {
        const groups = new Map<string, TypeDescription[]>();
        
        for (const type of types) {
            let category: string;
            
            if (isStructType(type)) {
                category = 'struct';
            } else if (isClassType(type)) {
                category = 'class';
            } else if (isInterfaceType(type)) {
                category = 'interface';
            } else if (isVariantType(type) || isVariantConstructorType(type)) {
                category = 'variant';
            } else if (isStringEnumType(type)) {
                category = 'string-enum';
            } else if (type.kind === TypeKind.String) {
                category = 'string';
            } else if (isArrayType(type)) {
                category = 'array';
            } else if (isFunctionType(type)) {
                category = 'function';
            } else if (isPrimitiveType(type)) {
                category = 'primitive';
            } else {
                category = 'other';
            }
            
            const group = groups.get(category) ?? [];
            group.push(type);
            groups.set(category, group);
        }
        
        return groups;
    }

    /**
     * Combines multiple string enum types into a single enum with all values.
     * This follows TypeScript's union behavior for string literal types.
     *
     * @param enums Array of string enum types to combine
     * @returns A single string enum with the union of all values
     *
     * @example
     * ```
     * combineStringEnums([("a" | "b"), ("b" | "c")]) → ("a" | "b" | "c")
     * ```
     */
    private combineStringEnums(enums: StringEnumTypeDescription[]): TypeDescription {
        if (enums.length === 0) {
            return this.typeFactory.createErrorType('No string enums to combine', undefined);
        }
        
        if (enums.length === 1) {
            return enums[0];
        }
        
        // Collect all unique values from all enums
        const allValues = new Set<string>();
        for (const enumType of enums) {
            for (const value of enumType.values) {
                allValues.add(value);
            }
        }
        
        return this.typeFactory.createStringEnumType(Array.from(allValues), enums[0].node);
    }

    /**
     * Normalizes an anonymous LUB result to a named type if it matches structurally.
     * This preserves named types in the result, matching TypeScript's behavior.
     * 
     * TypeScript behavior: When the LUB of [AstNode, VarDecl] is computed, if the result
     * structurally matches one of the original named types (like AstNode), use that named type.
     * 
     * Example:
     * - LUB of [AstNode, VarDecl] → struct { _type: string } (anonymous)
     * - Normalization: Check if matches AstNode → YES
     * - Result: AstNode (named type, more readable)
     * 
     * @param lubResult The computed LUB (potentially anonymous struct)
     * @param originalTypes The original input types (before resolution)
     * @returns Named type if structural match found, otherwise lubResult
     */
    private normalizeToNamedType(lubResult: TypeDescription, originalTypes: TypeDescription[]): TypeDescription {
        // Only normalize structs and interfaces
        if (!isStructType(lubResult) && !isInterfaceType(lubResult)) {
            return lubResult;
        }
        
        // Try to find an original type that structurally matches the LUB
        for (const original of originalTypes) {
            // Only consider reference types (named types)
            if (!isReferenceType(original)) {
                continue;
            }
            
            // Resolve the reference to get its structural type
            const resolved = this.typeProvider().resolveReference(original);
            
            // Check if structurally equal to the LUB
            if (isStructType(lubResult) && isStructType(resolved)) {
                const structsEqual = this.areStructTypesEqual(resolved, lubResult);
                if (structsEqual.success) {
                    // Found a structural match! Return the original named type
                    return original;
                }
            } else if (isInterfaceType(lubResult) && isInterfaceType(resolved)) {
                // For interfaces, check if they're structurally equal
                // (simplified check - could be enhanced)
                if (resolved === lubResult) {
                    return original;
                }
            }
        }
        
        // No match found - return the anonymous struct/interface
        return lubResult;
    }

    /**
     * Computes the Least Upper Bound (LUB) for struct types using structural subtyping.
     *
     * This implements TypeScript-style structural typing where the LUB is the intersection
     * of fields present in ALL input structs. Field types are computed recursively.
     *
     * Algorithm:
     * 1. Find common field names (intersection across all structs)
     * 2. For each common field, recursively compute LUB of field types
     * 3. Return struct with only common fields and their LUB types
     * 4. Error if no common fields exist (empty struct not allowed)
     *
     * This enables finding the minimal common supertype:
     * - `{x: u32, y: u32, z: u32}` ∪ `{x: u32, y: u32}` → `{x: u32, y: u32}`
     * - `{x: u32}` ∪ `{y: u32}` → Error (no common fields)
     *
     * @param structs Array of struct types to find LUB for
     * @returns The LUB struct type, or ErrorType if no valid LUB exists
     */
    private getLUBForStructs(structs: StructTypeDescription[]): TypeDescription {
        if (structs.length === 0) {
            return this.typeFactory.createErrorType('Cannot compute LUB: no struct types provided', undefined);
        }
        if (structs.length === 1) {
            return structs[0];
        }
        return this.orderedCommonPrefix(structs);
    }

    /**
     * Computes the Least Upper Bound (LUB) for interface types.
     *
     * Similar to struct LUB, but for interfaces with methods:
     * - Result contains only methods present in ALL input interfaces
     * - Method signatures (parameters) must match exactly
     * - Return types can vary (compute LUB recursively)
     *
     * @param interfaces Array of interface types to find LUB for
     * @returns The LUB interface type, or ErrorType if no valid LUB exists
     */
    private getLUBForInterfaces(interfaces: InterfaceTypeDescription[]): TypeDescription {
        if (interfaces.length === 0) {
            return this.typeFactory.createErrorType('Cannot compute LUB: no interface types provided', undefined);
        }
        if (interfaces.length === 1) {
            return interfaces[0];
        }
        // The common contract is the set of normalized requirements (3.1.16) every interface
        // shares; an empty interface is never synthesized (3.4.4 rule 6).
        const common = this.commonMethodRequirements(interfaces.map(iface => this.collectAllInterfaceMethods(iface)));
        if (common.length === 0) {
            return this.typeFactory.createErrorType(
                `Cannot infer common interface type: ${interfaces.map(t => t.toString()).join(', ')} share no requirement with a compatible contract`,
                undefined,
                interfaces[0].node
            );
        }
        return this.typeFactory.createInterfaceType(common, [], interfaces[0].node);
    }

    /**
     * Collects all effective public instance methods from a class,
     * including impl methods with generic substitutions applied.
     * Excludes static, local, and init methods.
     */
    private getEffectiveClassMethods(cls: ClassTypeDescription): MethodType[] {
        const nonShadowedImplMethods = this.collectImplMethods(cls);
        const allMethods = [...cls.methods, ...nonShadowedImplMethods];
        return allMethods.filter(m => !m.isStatic && !m.isLocal && !m.names.includes('init'));
    }

    /**
     * The common type of classes (3.4.4 rule 6), two at a time from the left, the same whichever
     * of two is written first, as the compiler joins them: an interface one is that the other
     * fits; an interface either class declares that the other fits; else the inferred interface
     * of their shared methods, `common(A, B)`, never an empty one. Instances of generic classes
     * are not combined.
     */
    private getLUBForClasses(originals: readonly TypeDescription[], classTypes: readonly ClassTypeDescription[]): TypeDescription {
        let joined: { original: TypeDescription; type: ClassTypeDescription | InterfaceTypeDescription } = { original: originals[0], type: classTypes[0] };
        for (let i = 1; i < classTypes.length; i++) {
            const next = this.joinClassPair(joined, { original: originals[i], type: classTypes[i] });
            if (!next) {
                return this.typeFactory.createErrorType(
                    `Cannot find LUB for distinct classes: ${classTypes.map(t => t.toString()).join(', ')} share no method with a compatible contract`,
                    undefined,
                    classTypes[0].node
                );
            }
            joined = next;
        }
        return joined.original;
    }

    private joinClassPair(a: { original: TypeDescription; type: ClassTypeDescription | InterfaceTypeDescription },
                          b: { original: TypeDescription; type: ClassTypeDescription | InterfaceTypeDescription })
        : { original: TypeDescription; type: ClassTypeDescription | InterfaceTypeDescription } | undefined {
        if (a.type.node && a.type.node === b.type.node && this.areTypesEqual(a.type, b.type).success) return a;
        const fits = (from: ClassTypeDescription | InterfaceTypeDescription, to: InterfaceTypeDescription) =>
            isClassType(from) ? this.isClassAssignableToInterface(from, to).success : this.isAssignable(from, to).success;
        if (isInterfaceType(a.type) && fits(b.type, a.type)) return a;
        if (isInterfaceType(b.type) && fits(a.type, b.type)) return b;
        if (isClassType(a.type) && isClassType(b.type)) {
            const declared = this.declaredInterfaceOfBoth(a.type, b.type) ?? this.declaredInterfaceOfBoth(b.type, a.type);
            if (declared) return declared;
            if (a.type.genericArgs.length > 0 || b.type.genericArgs.length > 0) return undefined;
        }
        const methods = (t: ClassTypeDescription | InterfaceTypeDescription) => isClassType(t) ? this.getEffectiveClassMethods(t) : this.collectAllInterfaceMethods(t);
        const common = this.commonMethodRequirements([methods(a.type), methods(b.type)]);
        if (common.length === 0) return undefined;
        const names = [this.joinName(a.type), this.joinName(b.type)].sort() as [string, string];
        const type = this.typeFactory.createInterfaceType(common, [], a.type.node, names);
        return { original: type, type };
    }

    /** An interface `owner` declares (written or through an implementation) that `other` fits too. */
    private declaredInterfaceOfBoth(owner: ClassTypeDescription, other: ClassTypeDescription)
        : { original: TypeDescription; type: InterfaceTypeDescription } | undefined {
        const declared: TypeDescription[] = [...owner.superTypes];
        for (const implRef of owner.implementations) {
            const impl = this.resolveIfReference(implRef);
            if (isImplementationType(impl)) declared.push(...impl.targetTypes);
        }
        for (const original of declared) {
            const type = this.resolveIfReference(original);
            if (isInterfaceType(type) && this.isClassAssignableToInterface(other, type).success) return { original, type };
        }
        return undefined;
    }

    /** The name a class or interface is written by in `common(A, B)`. */
    private joinName(type: ClassTypeDescription | InterfaceTypeDescription): string {
        if (isInterfaceType(type) && type.commonOf) return `common(${type.commonOf[0]}, ${type.commonOf[1]})`;
        const declaration = type.node?.$container;
        return ast.isTypeDeclaration(declaration) ? declaration.name : type.toString();
    }

    /**
     * Classes and interfaces together (3.4.4 rule 6): an interface among them that every
     * other one fits is their common type; otherwise the inferred interface of the
     * requirements they all provide.
     */
    private getLUBForClassesAndInterfaces(originals: readonly TypeDescription[], resolved: readonly TypeDescription[]): TypeDescription {
        const fitting = resolved
            .map((type, i) => ({ type, original: originals[i] }))
            .filter(c => isInterfaceType(c.type) && this.getInterfaceRequirements(c.type).length > 0 &&
                resolved.every(other => this.isAssignable(other, c.type).success));
        // The most specific fitting interface: one that itself fits every other fitting one.
        const mostSpecific = fitting.find(c => fitting.every(other => this.isAssignable(c.type, other.type).success));
        if (mostSpecific) {
            return mostSpecific.original;
        }
        const common = this.commonMethodRequirements(resolved.map(type =>
            isInterfaceType(type) ? this.collectAllInterfaceMethods(type)
                : isClassType(type) ? this.getEffectiveClassMethods(type) : []));
        if (common.length === 0) {
            return this.typeFactory.createErrorType(
                `Cannot infer common type: ${originals.map(t => t.toString()).join(', ')} share no method with a compatible contract`,
                undefined,
                originals[0].node
            );
        }
        return this.typeFactory.createInterfaceType(common, [], originals[0].node);
    }

    /**
     * Computes the Least Upper Bound (LUB) of multiple types using structural subtyping.
     *
     * This is the core LUB algorithm that dispatches to category-specific handlers:
     * - Structs: Field intersection with recursive LUB
     * - Interfaces: Method intersection with recursive return type LUB
     * - String enums: Value union
     * - Classes: Name-based (no structural LUB)
     * - Mixed types: Special handling for string enum + string
     *
     * @param types Array of types to find LUB for
     * @returns The LUB type, or ErrorType if no valid LUB exists
     *
     * @example
     * ```
     * computeLeastUpperBound([AstNode, VarDecl]) → struct { _type: string }
     * computeLeastUpperBound([("a" | "b"), ("b" | "c")]) → ("a" | "b" | "c")
     * ```
     */
    private computeLeastUpperBound(types: TypeDescription[]): TypeDescription {
        if (types.length === 0) {
            return this.typeFactory.createVoidType();
        }
        
        if (types.length === 1) {
            return types[0];
        }
        
        // Step 1: Resolve all types to their structural representations
        const resolvedTypes = types.map(t => this.resolveToStructuralType(t));
        
        // Step 2: Group types by category
        const grouped = this.groupTypesByCategory(resolvedTypes);
        
        // Step 3: Handle single-category cases
        if (grouped.size === 1) {
            const [[category, categoryTypes]] = Array.from(grouped.entries());
            
            switch (category) {
                case 'struct':
                    // Compute LUB and normalize to named type if possible
                    const structLUB = this.getLUBForStructs(categoryTypes as StructTypeDescription[]);
                    return this.normalizeToNamedType(structLUB, types);
                    
                case 'interface':
                    // Compute LUB and normalize to named type if possible
                    const interfaceLUB = this.getLUBForInterfaces(categoryTypes as InterfaceTypeDescription[]);
                    return this.normalizeToNamedType(interfaceLUB, types);
                    
                case 'string-enum':
                    return this.combineStringEnums(categoryTypes as StringEnumTypeDescription[]);
                    
                case 'class':
                    return this.getLUBForClasses(types, categoryTypes as ClassTypeDescription[]);

                case 'variant':
                    // Already handled by existing variant logic in getCommonType
                    // This should not be reached in normal flow
                    return this.typeFactory.createErrorType(
                        'Variant LUB computation should use existing getCommonVariantConstructorType',
                        undefined,
                        types[0].node
                    );
                    
                default:
                    // Primitives, arrays, functions, etc. - no LUB if not identical
                    const firstType = categoryTypes[0];
                    const allIdentical = categoryTypes.every(t =>
                        this.areTypesEqual(t, firstType).success
                    );
                    
                    if (allIdentical) {
                        return firstType;
                    }
                    
                    return this.typeFactory.createErrorType(
                        `Cannot find LUB for types in category '${category}': ${categoryTypes.map(t => t.toString()).join(', ')}`,
                        undefined,
                        types[0].node
                    );
            }
        }
        
        // Step 4: Handle mixed categories
        // Special case: string enum + string → string
        if (grouped.has('string-enum') && grouped.has('string')) {
            return this.typeFactory.createStringType();
        }
        if (grouped.size === 2 && grouped.has('class') && grouped.has('interface')) {
            return this.getLUBForClassesAndInterfaces(types, resolvedTypes);
        }
        
        // No other mixed category combinations are valid
        const categories = Array.from(grouped.keys()).join(', ');
        return this.typeFactory.createErrorType(
            `Cannot find LUB for mixed type categories: ${categories}`,
            `Types: ${types.map(t => t.toString()).join(', ')}`,
            types[0].node
        );
    }

    /**
     * Checks if a given type is a basic data type
     */
    isTypeBasic(type: TypeDescription) {
        // Direct primitive types
        function isBasic(type: TypeDescription){

            if (type.kind === TypeKind.Int || type.kind === TypeKind.Uint ||
                type.kind === TypeKind.Byte ||
                type.kind === TypeKind.F32 || type.kind === TypeKind.F64 ||
                type.kind === TypeKind.Bool || type.kind === TypeKind.Null
            ) {
                return true;
            }

            return false;
        }

        if(isBasic(type)){
            return true;
        }

        if(!type.node) {
            return false;
        }

        if(isReferenceType(type)) {
            let declType: AstNode = type.declaration.definition;
            while(ast.isReferenceType(declType)){
                declType = declType.field?.ref!;
            }

            /// string considired primitive but not basic!
            if (ast.isPrimitiveType(declType) && (!declType.stringType)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Checks if a type is a flat value type — safe to copy without aliasing concerns.
     * Flat types include: all numeric primitives, bool, string (immutable), enum, string enum, null.
     * Unlike isTypeBasic, this includes string (because strings are immutable references).
     */
    isTypeFlatValue(type: TypeDescription): boolean {
        // All numeric primitives + bool + null
        if (type.kind === TypeKind.Int || type.kind === TypeKind.Uint ||
            type.kind === TypeKind.Byte ||
            type.kind === TypeKind.F32 || type.kind === TypeKind.F64 ||
            type.kind === TypeKind.Bool || type.kind === TypeKind.Null
        ) {
            return true;
        }

        // String is immutable, safe to share
        if (type.kind === TypeKind.String || type.kind === TypeKind.StringLiteral) {
            return true;
        }

        // Enum, string enum, and opaque are flat values
        if (type.kind === TypeKind.Enum || type.kind === TypeKind.StringEnum || type.kind === TypeKind.Opaque) {
            return true;
        }

        // BNT v2: nullable wrapper around a flat type is itself flat (the null
        // bit travels with the value, no aliasing). Pre-fix this returned false
        // for `int?` / `byte?` / `string?` etc., causing false-positive const-
        // correctness errors when copying nullable basic values.
        if (isNullableType(type)) {
            return this.isTypeFlatValue(type.baseType);
        }

        // Handle reference types that resolve to flat values
        if (isReferenceType(type)) {
            let declType: AstNode = type.declaration.definition;
            while (ast.isReferenceType(declType)) {
                declType = declType.field?.ref!;
            }

            // Primitive types (including string) are flat
            if (ast.isPrimitiveType(declType)) {
                return true;
            }

            // Enum types are flat
            if (ast.isEnumType(declType) || ast.isStringEnumType(declType)) {
                return true;
            }

            // Opaque types are flat (u64 at VM level)
            if (ast.isOpaqueType(declType)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Validates that a concrete type satisfies a generic constraint.
     *
     * Used when instantiating generic types to ensure the provided type arguments
     * satisfy the constraints specified in the generic parameter declaration.
     *
     * @param concreteType The concrete type provided as a generic argument
     * @param constraint The constraint from the generic parameter (e.g., T: ComparableObject)
     * @returns TypeCheckResult indicating if the constraint is satisfied
     *
     * @example
     * ```
     * // fn test<T: interface { fn toString() -> string }>(x: T)
     * // test<u32>(1) → u32 must satisfy the interface constraint
     * validateGenericConstraint(u32, interface { fn toString() -> string })
     * // → failure (u32 doesn't have toString method)
     * ```
     */
    validateGenericConstraint(
        concreteType: TypeDescription,
        constraint: TypeDescription | undefined,
        seen = new Set<TypeDescription>()
    ): TypeCheckResult {
        // No constraint means any type is valid
        if (!constraint) {
            return success();
        }

        // Error types pass all checks to prevent cascading
        if (isErrorType(concreteType)) {
            return success();
        }

        // Forwarding a bounded parameter must cover every source alternative;
        // each may satisfy a different destination alternative. Do not require
        // the whole source bound to fit a single destination member.
        const source = this.resolveDeepIfReference(concreteType);
        if (isGenericType(source) && source.constraint || isUnionType(source)) {
            if (seen.has(source)) return failure('Cannot establish a cyclic generic bound.');
            const next = new Set(seen).add(source);
            const members = isUnionType(source) ? source.types : [source.constraint!];
            for (const member of members) {
                const result = this.validateGenericConstraint(member, constraint, next);
                if (!result.success) return result;
            }
            return success();
        }

        // Resolve the constraint shape for union/join dispatch.
        const resolvedConstraint = this.resolveDeepIfReference(constraint);

        // Handle union constraints: T: A | B means type must satisfy at least one
        if (isUnionType(resolvedConstraint)) {
            for (const constraintMember of resolvedConstraint.types) {
                const result = this.isConstraintAssignable(concreteType, constraintMember);
                if (result.success) {
                    return success();
                }
            }
            return failure(
                `Type '${concreteType.toString()}' does not satisfy constraint '${constraint.toString()}'. ` +
                `The type must implement at least one of the required interfaces.`
            );
        }

        // Handle join constraints: T: A & B means type must satisfy all
        if (isJoinType(resolvedConstraint)) {
            for (const constraintMember of resolvedConstraint.types) {
                const result = this.isConstraintAssignable(concreteType, constraintMember);
                if (!result.success) {
                    return failure(
                        `Type '${concreteType.toString()}' does not satisfy constraint '${constraint.toString()}'. ` +
                        `The type must implement all required interfaces.`
                    );
                }
            }
            return success();
        }

        // For other constraint types (interface, class, etc.), use standard assignability
        const result = this.isConstraintAssignable(concreteType, resolvedConstraint);
        if (!result.success) {
            return failure(
                `Type '${concreteType.toString()}' does not satisfy constraint '${constraint.toString()}'.`
            );
        }

        return success();
    }

    /**
     * Assignability check used by generic constraints.
     *
     * Generic constraints are where "self-like" interface parameters are intended
     * to be accepted (e.g. Point.eq(Point) satisfying ComparableObject.eq(ComparableObject)).
     * This keeps general class-to-interface assignability strict.
     */
    private isConstraintAssignable(from: TypeDescription, to: TypeDescription): TypeCheckResult {
        const resolvedFrom = this.resolveIfReference(from);
        const resolvedTo = this.resolveIfReference(to);
        const toInterface = this.asInterfaceType(resolvedTo);

        if (isClassType(resolvedFrom) && toInterface) {
            return this.isClassAssignableToInterface(resolvedFrom, toInterface, true, from);
        }

        return this.isAssignable(from, to);
    }

    /**
     * Check if two MethodType objects have the same signature.
     * Used for detecting shadowing and overrides.
     * Compares generic count and parameter types by type identity (2.3.2); an override may
     * reduce `mut` and the result type is checked apart (3.1.18.4).
     *
     * @param method1 First method
     * @param method2 Second method
     * @returns true if signatures match
     */
    private methodSignaturesMatch(method1: MethodType, method2: MethodType): boolean {
        // Check if methods share any common name
        const hasCommonName = method1.names.some(name1 =>
            method2.names.some(name2 => name1 === name2)
        );
        
        if (!hasCommonName) {
            return false;
        }

        // Different generic parameter counts -> not equal
        const genericCount1 = method1.genericParameters?.length ?? 0;
        const genericCount2 = method2.genericParameters?.length ?? 0;
        if (genericCount1 !== genericCount2) {
            return false;
        }

        // Different parameter counts -> not equal
        if (method1.parameters.length !== method2.parameters.length) {
            return false;
        }

        for (let i = 0; i < method1.parameters.length; i++) {
            const param1 = method1.parameters[i];
            const param2 = method2.parameters[i];
            
            if (!this.areTypesEqual(param1.type, param2.type).success) {
                return false;
            }
        }

        return true;
    }
}
