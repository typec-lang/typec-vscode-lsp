/**
 * Type Provider for Type-C
 * 
 * This module provides the main type inference engine for Type-C.
 * It lazily computes types from AST nodes and caches results using Langium's infrastructure.
 * 
 * Key features:
 * - Lazy evaluation: types are computed on-demand
 * - Caching: results are memoized to avoid recomputation
 * - Recursive type support: handles recursive types like generic classes
 * - Integration with Langium: uses Langium's linking and scoping
 */

import { AstNode, AstNodeDescription, AstUtils, DocumentCache, DocumentState, LinkingError, Reference, ReferenceInfo, URI } from 'langium';
import { ArrayPrototypeBuiltin, ChannelPrototypeBuiltin, CoroutinePrototypeBuiltin, ProcessPrototypeBuiltin, ReceiverPrototypeBuiltin, SenderPrototypeBuiltin, SharedPrototypeBuiltin, StringPrototypeBuiltin } from '../builtins/index.js';
import * as ast from '../generated/ast.js';
import { GlobalReads, isGlobalDeclaration } from '../flow/global-reads.js';
import { declaredNames, innermostLevelElements, isBareClassMemberLinkingError, isOverloadLinkingError } from '../scope-system/tc-scope-utils.js';
import type { TypeCServices } from '../type-c-module.js';
import { allPathsReturn, blockDefinitelyTerminates, NarrowingContext, ReturnPathContext, statementDefinitelyTerminates } from './narrowing.js';
import { PendingType } from './pending-type.js';
import { computeBinaryResultType, computeBinaryResultTypeStrict, computeUnaryResultType, computeUnaryResultTypeStrict, isAssignmentOperator } from './operator-utils.js';
import {
    ArrayTypeDescription,
    AttributeType,
    containsGenericType,
    FunctionParameterType,
    FunctionTypeDescription,
    GenericTypeDescription,
    getMinArity, methodExports, methodFresh,
    IntegerTypeDescription,
    InterfaceTypeDescription,
    ImplementationTypeDescription,
    isSelfType,
    SelfTypeDescription,
    isAlreadyReportedError,
    isArrayType,
    isConstType,
    isChannelType,
    isClassType,
    isCoroutineType,
    isEnumType,
    isErrorType,
    PARSE_RECOVERY_CAUSE,
    REPORTED_BY_VALIDATOR_CAUSE,
    UNTYPED_FIELD_CAUSE,
    reportedByValidatorAs,
    isFFIType,
    isFunctionType,
    isGenericType,
    isImplementationType,
    isIntegerType,
    isInterfaceType,
    isJoinType,
    isMetaClassType,
    isMetaEnumType,
    isMetaVariantConstructorType,
    isMetaVariantType,
    isNamespaceType,
    isNeverType,
    isNullableType,
    isNumericType,
    isPrimitiveType,
    isProcessType,
    isPrototypeType,
    isReceiverType,
    isReferenceType,
    isSenderType,
    isStringEnumType,
    isStringLiteralType,
    isStringType,
    isStructType,
    isTupleType,
    isTypeGuardType,
    isUnionType,
    isVariantConstructorType,
    isVariantType,
    MethodType,
    PrototypeMethodType,
    ReferenceTypeDescription,
    StructFieldType,
    TypeDescription,
    TypeKind,
    UnionTypeDescription,
    VariantConstructorTypeDescription
} from './type-c-types.js';
import { TypeCTypeFactory } from './type-factory.js';
import { CommonTypeLiteral, TypeCTypeUtils } from './type-utils.js';
import { declaredInError } from './declared-in-error.js';
import { ConstSources } from './const-sources.js';
import { integerLiteralValue, RANGES } from './literal-ranges.js';
import { isParenthesized } from './parentheses.js';
import { ErrorCode } from '../codes/errors.js';
import { containingDoExpression, documentOf, enclosing, isFunctionOrMethod } from '../enclosing.js';
import { TCWorkspaceManager } from '../workspace/tc-workspace-manager.js';

/**
 * The outcome of overload resolution (3.9) for a call against an overload set, with
 * candidates named by their index in the set.
 * - `resolved`: one candidate is selected.
 * - `argument-count`: no candidate takes this many arguments.
 * - `no-match`: candidates take this many arguments, but none accepts them.
 * - `ambiguous`: several candidates are equally suitable.
 * - `literal-ambiguous`: an unsuffixed numeric literal would take different numeric
 *   types under different suitable candidates (`options`).
 * - `unknown-argument`: an argument already has an error and no single candidate remains.
 * - `union-generic`: an argument has a union-constrained type parameter; the call is
 *   dispatched per member of the union instead.
 */
export type OverloadResolution =
    | { kind: 'resolved'; index: number }
    | { kind: 'argument-count' }
    | { kind: 'no-match'; candidates: number[] }
    | { kind: 'ambiguous'; candidates: number[] }
    | { kind: 'literal-ambiguous'; argIndex: number; options: string[] }
    | { kind: 'unknown-argument' }
    | { kind: 'union-generic'; candidates: number[] };

/** Numeric types in a fixed order (int, uint, byte, f32, f64), so messages do not follow declaration order. */
const NUMERIC_RANK = ['int', 'uint', 'byte', 'f32', 'f64'];
function byNumericRank(a: string, b: string): number {
    const rank = (t: string) => NUMERIC_RANK.indexOf(t.replace(/(\[\])+$/, ''));
    return rank(a) - rank(b) || a.localeCompare(b);
}

/** A name inside a lambda typed against one overload candidate, linked for that candidate only. */
export interface TrialLink {
    readonly node?: AstNode;
    readonly descr?: AstNodeDescription;
    readonly error?: LinkingError;
}

/** What overload resolution needs of a candidate: a function, a method or an init. */
export type OverloadCandidate = Pick<FunctionTypeDescription, 'parameters' | 'genericParameters'>;

export interface SourceDiagnostic {
    message: string;
    code?: string;
    severity?: 'error' | 'warning';
}

/**
 * Main type provider service.
 * Provides type inference for all AST nodes in Type-C.
 */
/** One candidate for a type parameter, from one argument position (3.4.3). */
interface GenericEvidence {
    readonly type: TypeDescription;
    /** From an array element, field, type argument, payload or function parameter. */
    readonly invariant: boolean;
    /** Set when the candidate is an unsuffixed literal argument that may adapt. */
    readonly literal?: CommonTypeLiteral;
    /** From a constructor value still being built: it combines with the direct candidates (3.4.4). */
    readonly fresh?: boolean;
}

/** The instance a generic call creates, or why it has none. */
export interface GenericCallInstance {
    readonly substitutions: Map<string, TypeDescription>;
    readonly error?: { readonly message: string; readonly code: string };
    /** Asked for while the same call's instance is being computed. */
    readonly pending?: boolean;
}

export class TypeCTypeProvider {
    /** Cache for computed types, keyed by AST node */
    private readonly typeCache: DocumentCache<AstNode, TypeDescription>;

    /** Global monomorphization cache: the substituted actual type per
     *  (generic declaration, primitive-args key). Lets `resolveReference`
     *  substitute each concrete instantiation (e.g. Tensor<f32>, Tensor<f64>)
     *  ONCE and share the result, instead of re-allocating the full substituted
     *  type tree (the whole ~50-method class) at every textual occurrence — the
     *  dominant allocation when compiling generic-heavy packages. WeakMap-keyed
     *  by the declaration AST node, so entries are dropped automatically when the
     *  document rebuilds (nodes are replaced). Only PRIMITIVE args are cached
     *  (their `toString` is cheap and uniquely identifying, so no structural-key
     *  collisions); non-primitive args fall back to a fresh substitution. */
    private monomorphCache = new WeakMap<ast.TypeDeclaration, Map<string, TypeDescription>>();

    /** Per type declaration: whether it is declared in error (2.3.3). */
    private declarationsInError = new WeakMap<ast.TypeDeclaration, boolean>();

    /** Cache for expected types, keyed by AST node */
    private readonly expectedTypeCache: DocumentCache<AstNode, TypeDescription | undefined>;

    /** Cache for pattern validation errors detected during type inference */
    private readonly patternValidationErrorCache: DocumentCache<AstNode, { message: string; code?: string } | undefined>;

    /** Per-node source diagnostics recorded during type inference.
     *  Only "source" errors (where the error originates) are stored here,
     *  not propagated/cascaded errors from sub-expressions. */
    private readonly diagnosticMap: DocumentCache<AstNode, SourceDiagnostic[]>;

    /** The instance each generic call without explicit type arguments creates (3.4.3). */
    private readonly genericCallInstances: DocumentCache<AstNode, GenericCallInstance>;

    private overloadResolutionDepth = 0;
    /** Types of nodes inside the calls being resolved (`resolutionType`), until the outermost resolution ends. */
    private readonly resolutionTypes = new Map<AstNode, TypeDescription>();
    /** The calls (or operator expressions) whose overloads are being resolved, with their nesting count. */
    private readonly resolvingCalls = new Map<AstNode, number>();

    /** A numeric literal operand of an arithmetic or comparison operator: its context is the other operand. */
    private isOperandLiteral(node: AstNode): boolean {
        const parent = node.$container;
        return (ast.isIntegerLiteral(node) || ast.isFloatingPointLiteral(node)) && ast.isBinaryExpression(parent) &&
            ['<', '>', '<=', '>=', '==', '!=', '+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>'].includes(parent.op);
    }

    private withinResolvingCall(node: AstNode): boolean {
        for (let n: AstNode | undefined = node; n; n = n.$container) {
            if (this.resolvingCalls.has(n)) return true;
        }
        return false;
    }

    /**
     * A lambda argument being typed against one overload candidate's parameter type
     * (3.9 step 3). While set, the types of nodes inside `root` live in `types`, the names
     * inside it link through `links`, and the lambda's expected type is `expected`; nothing
     * inside it is cached or reported, and `errors` counts what would have been.
     */
    private scratch: {
        root: ast.LambdaExpression; expected: FunctionTypeDescription; types: Map<AstNode, TypeDescription>;
        links: Map<Reference, TrialLink>; errors: number;
    } | undefined;

    private constSourcesInstance: ConstSources | undefined;
    private get constSources(): ConstSources {
        return this.constSourcesInstance ??= new ConstSources(node => this.getType(node), this.typeUtils,
            expr => this.bindingValueType(expr));
    }

    /** Guard against re-entrant getExpectedType calls for the same node */
    private readonly expectedTypeInProgress = new Set<AstNode>();

    /** Type Utils service */
    private readonly typeUtils: TypeCTypeUtils;

    /** Type Factory service */
    private readonly typeFactory: TypeCTypeFactory;

    /** Narrowing context for control flow type narrowing */
    private narrowingContext: NarrowingContext | undefined;
    /**
     * Tracks functions currently being inferred to prevent infinite recursion.
     *
     * When inferring recursive functions like `fn fib(n) = fib(n-1) + fib(n-2)`,
     * we need to detect when we're already inferring the same function to avoid
     * stack overflow.
     */
    private readonly inferringFunctions = new Set<AstNode>();

    /** `-> const` results whose body is being inferred: a call that reaches one again takes no part in the result. */
    private readonly inferringConstResults = new Set<ast.ConstType>();

    /** Per bare pattern name: the type it denotes, or null for a binding. */
    private readonly typePatternTargets = new WeakMap<ast.VariablePattern, ast.TypeDeclaration | ast.GenericType | null>();

    /**
     * Tracks classes currently being inferred to prevent infinite recursion.
     *
     * When inferring class methods that reference `this` (e.g., `fn serialize() = this`),
     * we need to detect when we're already inferring the same class to avoid
     * stack overflow.
     */
    private readonly inferringClasses = new Set<ast.ClassType>();

    /**
     * Tracks class methods currently being inferred to prevent infinite recursion.
     *
     * This is critical for handling cycles like:
     * ```
     * fn getValue() { return this.value }
     * ```
     *
     * Where inferring the method's return type requires accessing class members,
     * which triggers scope resolution, which triggers type inference again.
     *
     * Maps method node to its containing class node for cycle detection.
     */
    private readonly inferringMethods = new Map<ast.ClassMethod, ast.ClassType>();

    /**
     * Tracks implementation types currently being inferred to prevent infinite recursion.
     *
     * Similar to inferringClasses, this handles cycles when impl methods reference `this`
     * or access other members within the implementation type.
     */
    private readonly inferringImplementations = new Set<ast.ImplementationType>();

    /**
     * Tracks impl methods currently being inferred to prevent infinite recursion.
     *
     * Similar to inferringMethods for classes, but for implementation type methods.
     * Maps method node to its containing implementation type for cycle detection.
     * Note: Impl methods in the AST use ClassMethod nodes, hence the type here.
     */
    private readonly inferringImplMethods = new Map<ast.ClassMethod, ast.ImplementationType>();

    /**
     * Tracks struct prototype declarations currently being inferred to prevent
     * false "Duplicate prototype" errors from re-entrant DocumentCache calls.
     *
     * When `inferStructPrototypeDeclaration(node)` processes a method whose return
     * type resolution triggers `getType(node)` again (re-entrant call), the
     * DocumentCache's factory is invoked a second time before the first call has
     * finished. The placeholder is already in `structPrototypeByUri`, so without
     * this guard the duplicate check would fire incorrectly.
     */
    private readonly inferringPrototypes = new Set<ast.StructPrototypeDeclaration>();

    /**
     * Tracks variable declarations currently being type-inferred to prevent
     * infinite recursion on self-referential `let` without a type annotation.
     *
     * Common cases:
     *   - `let v = v` (no annotation): initializer is a QualifiedReference
     *     resolving to the variable being declared.
     *   - `let v = v + 1`: same shape via arithmetic.
     *   - `let v = match 1 { 1 => v, _ => 0 }`: same shape via match arm.
     *   - `let a = b; let b = a`: mutual recursion through two declarations.
     *
     * Annotated lets (`let v: T = ...`) bypass this via the early return
     * at inferVariableDeclaration when an annotation is present — the
     * variable-usage validator then surfaces "used before declared" cleanly.
     *
     * Targeted to the specific cycle class (variable declarations) to avoid
     * over-triggering on bounded recursion in operator-overload resolution
     * etc. — same shape as the existing inferringFunctions / inferringClasses
     * specialized sets.
     */
    private readonly inferringVariables = new Set<ast.VariableDeclaration>();

    /**
     * Registry of struct prototype methods, keyed first by document URI (for easy
     * invalidation), then by the `ast.TypeDeclaration` that the prototype targets.
     * Each TypeDeclaration has its own independent prototype — `prototype Point` and
     * `prototype POINT` (where `type POINT = Point`) are completely separate.
     */
    private structPrototypeByUri = new Map<string, Map<ast.TypeDeclaration, { methods: MethodType[], node: ast.StructPrototypeDeclaration }>>();

    /** Services for accessing Langium infrastructure */
    protected readonly services: TypeCServices;

    /** Built-in prototype types (array, coroutine) */
    private readonly builtinPrototypes = new Map<string, TypeDescription>();

    constructor(services: TypeCServices) {
        this.services = services;
        this.typeCache = new DocumentCache(services.shared);
        this.expectedTypeCache = new DocumentCache(services.shared);
        this.patternValidationErrorCache = new DocumentCache(services.shared);
        this.diagnosticMap = new DocumentCache(services.shared);
        this.genericCallInstances = new DocumentCache(services.shared);
        this.typeUtils = services.typing.TypeUtils;
        // Use lazy getter to avoid circular dependency
        this.typeFactory = services.typing.TypeFactory;
        // Types in an unchanged caller can depend on an edited imported alias/body.
        // Invalidate before relinking; document-local eviction misses those dependencies.
        services.shared.workspace.DocumentBuilder.onUpdate(() => {
            this.typeUtils.forgetIdentityVerdicts();
            this.typeCache.clear();
            this.expectedTypeCache.clear();
            this.patternValidationErrorCache.clear();
            this.diagnosticMap.clear();
            this.genericCallInstances.clear();
            this.monomorphCache = new WeakMap();
            this.declarationsInError = new WeakMap();
            this.structPrototypeByUri.clear();
            this.narrowingContext = undefined;
            this.linkingTypes = new WeakMap();
            this.selfTypedAttributes = new WeakSet();
        });
    }

    /** Lazy getter for the narrowing context */
    private getNarrowingContext(): NarrowingContext {
        if (!this.narrowingContext) {
            this.narrowingContext = new NarrowingContext(this, this.typeFactory, this.typeUtils);
        }
        return this.narrowingContext;
    }

    // ========================================================================
    // Main Type Inference Entry Points
    // ========================================================================

    /**
     * Gets the type of any AST node with caching.
     * 
     * **This is the main entry point for type inference.**
     * 
     * **How it works:**
     * 1. Checks type cache (WeakMap) for previously computed result
     * 2. If not cached, delegates to `computeType()` to infer the type
     * 3. Caches result for future lookups
     * 4. Returns the type description
     * 
     * **Used by:**
     * - Hover providers (to show type info)
     * - Scope providers (to resolve member access)
     * - Validators (to check type compatibility)
     * - Recursively during type inference
     * 
     * @param node AST node to get type for (can be undefined for safety)
     * @returns TypeDescription representing the inferred type
     * 
     * @example
     * ```typescript
     * const varDecl = ... // VariableDeclaration node
     * const type = typeProvider.getType(varDecl);
     * console.log(type.toString()); // "u32"
     * ```
     */
    getType(node: AstNode | undefined): TypeDescription {
        if (!node) {
            return this.typeFactory.createErrorType('Node is undefined');
        }

        if (this.inScratch(node)) {
            const types = this.scratch!.types;
            let type = types.get(node);
            if (!type) {
                type = this.computeType(node);
                types.set(node, type);
            }
            return type;
        }

        const document = documentOf(node);
        const linking = document.state < DocumentState.Linked;
        if (linking) {
            const kept = this.linkingTypes.get(node);
            if (kept) {
                this.provisional = true;
                return kept;
            }
        }
        const inQuery = this.narrowingContext?.inQuery ?? false;
        if (inQuery) {
            const known = this.queryTypes.get(node);
            if (known) return known;
        }
        const outer = this.provisional;
        this.provisional = false;
        const cuts = this.cycleCuts;
        try {
            const type = this.typeCache.get(document.uri, node, () => this.computeType(node));
            if (this.provisional) {
                this.typeCache.delete(document.uri, node);
                if (linking) this.linkingTypes.set(node, type);
            } else if (inQuery && this.cycleCuts !== cuts) {
                this.typeCache.delete(document.uri, node);
                this.queryTypes.set(node, type);
            }
            return type;
        } finally {
            this.provisional ||= outer;
        }
    }

    /** How many questions `whilePending` is answering. */
    private pendingQuestions = 0;

    /**
     * How many times a question asked again while it was answered got a stand-in answer
     * (a cycle cut). A type computed inside a narrowing query that met a cut is not cached:
     * it is kept in `queryTypes` until the outermost query ends.
     */
    private cycleCuts = 0;
    private readonly queryTypes = new Map<AstNode, TypeDescription>();

    noteCycleCut(): void {
        this.cycleCuts++;
    }

    /** The outermost narrowing query ended: the types kept for it go. */
    narrowingQueriesEnded(): void {
        this.queryTypes.clear();
    }

    /**
     * Answers a question of the narrowing walk about a site (`PendingType`): a binding, a
     * destructured name, an iteration binding or an inferred result asked again while its
     * type is being computed throws `PendingType` instead of giving an error type, and nothing
     * computed on the way is kept.
     */
    whilePending<T>(question: () => T): T {
        this.pendingQuestions++;
        try {
            return question();
        } finally {
            this.pendingQuestions--;
        }
    }

    /** Whether a question of `whilePending` is being answered: a type asked again while it is computed is then pending. */
    get answeringPending(): boolean {
        return this.pendingQuestions > 0;
    }

    /** A type cut because it is asked again while it is computed: pending inside a question of `whilePending`. */
    private cut(type: () => TypeDescription): TypeDescription {
        this.cycleCuts++;
        if (this.pendingQuestions > 0) throw new PendingType();
        return type();
    }

    /**
     * Set while a type is computed from a field read whose narrowing waits for linking: that
     * type, and every type computed from it, is kept only while the document links, and is
     * computed again once it is linked.
     */
    private provisional = false;
    private linkingTypes = new WeakMap<AstNode, TypeDescription>();
    /** The assignment target whose slot type is asked: its field read is not narrowed. */
    private slotNode: ast.Expression | undefined;

    /**
     * A field read narrowed by flow (3.5.1). The target of `=` or `:=` is a slot, not a read.
     * Narrowing a path needs the calls before it linked, so it waits for the linked document.
     */
    private narrowedMember(node: ast.MemberAccess, memberType: TypeDescription): TypeDescription | undefined {
        if (node === this.slotNode) return undefined;
        const parent = node.$container;
        if (ast.isBinaryExpression(parent) && parent.op === '=' &&
            (parent.left === node || (ast.isTupleExpression(parent.left) && parent.left.expressions.includes(node)))) return undefined;
        if (ast.isTupleExpression(parent) && ast.isBinaryExpression(parent.$container) && parent.$container.left === parent) return undefined;
        // While the document links, the members of a narrowed path still resolve through
        // the narrowed type; the types computed meanwhile are provisional.
        if (documentOf(node).state < DocumentState.Linked) this.provisional = true;
        const narrowed = this.getNarrowingContext().getNarrowedPathType(node, memberType, e => this.inferExpression(e));
        if (narrowed && this.isOptionalReceiverOfNull(node, narrowed)) return undefined;
        return narrowed && this.typeUtils.preserveConstInView(memberType, narrowed);
    }

    /**
     * `x?.f` and `x?.m()` where flow knows `x` is null: the member resolves on the declared type
     * and `?.` gives null when the program runs (2.9.13.1). Only a plain `.` on a value known
     * to be null is refused.
     */
    private isOptionalReceiverOfNull(node: ast.Expression, narrowed: TypeDescription): boolean {
        const parent = node.$container;
        const optional = (ast.isMemberAccess(parent) || ast.isFunctionCall(parent)) && parent.isNullable && parent.expr === node;
        return optional && narrowed.kind === TypeKind.Null;
    }

    /**
     * Invalidates the type cache for a node and its descendants.
     * Call this when an AST node changes.
     */
    invalidateCache(node: AstNode): void {
        const documentUri = documentOf(node).uri;
        this.typeCache.clear(documentUri);
        this.expectedTypeCache.clear(documentUri);
        this.patternValidationErrorCache.clear(documentUri);
        this.diagnosticMap.clear(documentUri);
        this.genericCallInstances.clear(documentUri);
        this.structPrototypeByUri.delete(documentUri.toString());
        this.selfTypedAttributes = new WeakSet();
    }

    /**
     * Gets a pattern validation error if one was detected during type inference.
     * Returns undefined if no error was detected.
     */
    getPatternValidationError(node: AstNode): { message: string; code?: string } | undefined {
        const documentUri = documentOf(node).uri;
        return this.patternValidationErrorCache.get(documentUri, node, () => undefined);
    }

    /**
     * Triggers pattern inference for a MatchCasePattern that has no lowercase
     * variable bindings (e.g., patterns with only uppercase type-reference names).
     * This ensures pattern validation errors (like "expected array type") are cached
     * even when there are no variable patterns to trigger inference indirectly.
     */
    triggerMatchCasePatternInference(pattern: ast.MatchCasePattern): void {
        this.inferMatchCasePattern(pattern);
    }

    /**
     * The type a bare pattern name denotes (2.11.2): the name is resolved in the scope
     * around the match, before the arm's bindings; a type declaration or type parameter
     * makes it a type pattern, anything else makes it a binding.
     */
    typePatternTarget(node: ast.VariablePattern): ast.TypeDeclaration | ast.GenericType | undefined {
        const cached = this.typePatternTargets.get(node);
        if (cached !== undefined) return cached ?? undefined;
        const declaration = this.services.references.ScopeProvider.resolveTypePattern(node);
        const target = ast.isTypeDeclaration(declaration) || ast.isGenericType(declaration) ? declaration : null;
        this.typePatternTargets.set(node, target);
        return target ?? undefined;
    }

    isTypePattern(node: ast.VariablePattern): boolean {
        return this.typePatternTarget(node) !== undefined;
    }

    /**
     * `fn m(a) -> int` in an interface or a function type: a bare name that resolves to no
     * type is a parameter name written without its type (2.5.2), not a type.
     */
    isUntypedParameterName(node: ast.ReferenceType): boolean {
        if (node.parent || node.genericArgs?.length) return false;
        const param = node.$container;
        return (ast.isFunctionParameter(param) || ast.isFunctionTypeParameter(param)) && !param.name && param.type === node;
    }

    /**
     * `Ctor(…)` at the top of an arm, where `Ctor` names no type but a constructor of the
     * subject's variant: the constructor's type, so the arm binds its payload. The linker
     * reports the pattern (2.11.5: a constructor pattern names its variant).
     */
    bareConstructorPatternType(node: ast.ReferenceType): VariantConstructorTypeDescription | undefined {
        if (node.parent || node.genericArgs?.length || !ast.isTypeInstancePattern(node.$container)) return undefined;
        const name = node.field?.$refText;
        const arm = node.$container.$container;
        if (!name || !(ast.isMatchCaseExpression(arm) || ast.isMatchCaseStatement(arm))) return undefined;
        const match = arm.$container;
        if (!(ast.isMatchStatement(match) || ast.isMatchExpression(match))) return undefined;
        const subject = this.getType(match.target);
        let type = this.typeUtils.resolveDeepIfReference(subject);
        for (let i = 0; i < 4 && (isConstType(type) || isNullableType(type)); i++) type = this.typeUtils.resolveDeepIfReference(type.baseType);
        const variant = isVariantConstructorType(type) ? type.baseVariant : isVariantType(type) ? type : undefined;
        if (!variant || !ast.isVariantType(variant.node)) return undefined;
        const constructor = variant.node.constructors.find(c => c.name === name);
        if (!constructor) return undefined;
        const declaration = ast.isTypeDeclaration(variant.node.$container) ? variant.node.$container : undefined;
        const genericArgs = isVariantConstructorType(type) ? type.genericArgs : isReferenceType(subject) ? subject.genericArgs ?? [] : [];
        return this.typeFactory.createVariantConstructorType(variant, name, constructor, genericArgs, node, declaration);
    }

    /**
     * The function, method or lambda whose inferred result `value` is: the value of one of
     * its `return`s or its expression body, when its header declares no result type or
     * `-> const` alone (2.5.1), or of a `yield` of a coroutine function without a yield type.
     */
    inferredResultOwner(value: ast.Expression): ast.FunctionDeclaration | ast.LambdaExpression | ast.ClassMethod | ast.ImplementationMethodDecl | undefined {
        let node: AstNode = value;
        if (ast.isYieldExpression(node.$container)) {
            // A coroutine function's yields: its yield type is inferred from them (2.5.10)
            const owner = AstUtils.getContainerOfType(node.$container.$container, n =>
                ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isDoExpression(n) || ast.isClassMethod(n));
            return ast.isFunctionDeclaration(owner) && owner.fnType === 'cfn' && !owner.header?.returnType ? owner : undefined;
        }
        if (ast.isReturnStatement(node.$container)) {
            node = node.$container;
            for (;;) {
                const parent: AstNode | undefined = node.$container;
                if (!parent || ast.isDoExpression(parent) || ast.isLambdaExpression(parent) && parent.body !== node && parent.expr !== node) return undefined;
                if (ast.isFunctionDeclaration(parent) || ast.isLambdaExpression(parent) || ast.isClassMethod(parent) || ast.isImplementationMethodDecl(parent)) {
                    if (parent.body !== node) return undefined;
                    node = parent;
                    break;
                }
                node = parent;
            }
        } else {
            node = node.$container!;
            if (!(ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isClassMethod(node) || ast.isImplementationMethodDecl(node)) || node.expr !== value) return undefined;
        }
        const owner = node as ast.FunctionDeclaration | ast.LambdaExpression | ast.ClassMethod | ast.ImplementationMethodDecl;
        const header = ast.isClassMethod(owner) || ast.isImplementationMethodDecl(owner) ? owner.method?.header : owner.header;
        const result = header?.returnType;
        return !result || (ast.isConstType(result) && !result.baseType) ? owner : undefined;
    }

    /**
     * Sets a pattern validation error detected during type inference.
     * This allows us to report pattern type mismatches at the pattern level
     * rather than on each individual element.
     */
    private setPatternValidationError(node: AstNode, message: string, code?: string): void {
        if (this.inScratch(node)) return;
        const documentUri = documentOf(node).uri;
        this.patternValidationErrorCache.set(documentUri, node, { message, code });
    }

    /**
     * Records a source diagnostic for an AST node.
     * Only call this for errors that ORIGINATE at this node, not for propagated errors.
     */
    recordTypeError(node: AstNode, message: string, code?: string): void {
        if (this.inScratch(node)) {
            this.scratch!.errors++;
            return;
        }
        const documentUri = documentOf(node).uri;
        const existing = this.diagnosticMap.get(documentUri, node, () => []);
        // Inference can run more than once for a node; one origin reports one diagnostic.
        if (existing.some(d => d.message === message && d.code === code && d.severity === 'error')) return;
        existing.push({ message, code, severity: 'error' });
        this.diagnosticMap.set(documentUri, node, existing);
    }

    recordTypeWarning(node: AstNode, message: string, code?: string): void {
        if (this.inScratch(node)) return;
        const documentUri = documentOf(node).uri;
        const existing = this.diagnosticMap.get(documentUri, node, () => []);
        existing.push({ message, code, severity: 'warning' });
        this.diagnosticMap.set(documentUri, node, existing);
    }

    /**
     * Gets all source diagnostics recorded for a node during type inference.
     * Used by the validator to report errors only at their origin.
     */
    getTypeDiagnostics(node: AstNode): SourceDiagnostic[] {
        const documentUri = documentOf(node).uri;
        return this.diagnosticMap.get(documentUri, node, () => []);
    }

    /**
     * Public method to get expression types.
     * Used by scope provider for member access completions.
     */
    getExpressionType(expr: ast.Expression): TypeDescription {
        return this.inferExpression(expr);
    }

    /**
     * Gets the expected type for an expression based on its context.
     * 
     * **Purpose:**
     * Determines what type is expected in a given context for:
     * - Type checking (is inferred type compatible with expected?)
     * - Context-sensitive scoping (variant constructors, enum cases)
     * - Generic type inference
     * 
     * **Contexts where expected type exists:**
     * 1. Variable declarations with annotations: `let x: T = expr` → T
     * 2. Function arguments: `foo(expr)` → parameter type
     * 3. Return statements: `return expr` → function return type
     * 4. Assignment: `x = expr` → type of x
     * 5. Binary operations: `x + expr` → type compatible with x
     * 
     * @param node The expression node to get expected type for
     * @returns The expected type, or undefined if no expectation exists
     * 
     * @example
     * ```typescript
     * let x: Option<u32> = Some(42)
     *                      ^^^^^^^^
     * getExpectedType(Some(42)) → Option<u32>
     * 
     * foo(bar)  // where foo(param: i32)
     *     ^^^
     * getExpectedType(bar) → i32
     * ```
     */
    getExpectedType(node: AstNode): TypeDescription | undefined {
        if (this.scratch && node === this.scratch.root) {
            return this.scratch.expected;
        }
        if (this.inScratch(node)) {
            if (this.expectedTypeInProgress.has(node)) { this.cycleCuts++; return undefined; }
            this.expectedTypeInProgress.add(node);
            try {
                return this.computeExpectedType(node);
            } finally {
                this.expectedTypeInProgress.delete(node);
            }
        }
        // The arguments of a call whose overloads are being resolved take no type from the
        // call; an expression reached from them through a name keeps its own context, and a
        // literal operand still takes the other operand's (`xs.resize(xs.length - 1, 0u)`).
        if (this.overloadResolutionDepth > 0 && this.withinResolvingCall(node) && !this.isOperandLiteral(node)) {
            return undefined;
        }

        // Guard against re-entrant calls (e.g., inferExpression → getExpectedType → computeExpectedType → inferExpression → getExpectedType for same node)
        if (this.expectedTypeInProgress.has(node)) {
            this.cycleCuts++;
            return undefined;
        }

        const documentUri = documentOf(node).uri;

        // Get from cache or compute if not cached
        this.expectedTypeInProgress.add(node);
        try {
            return this.expectedTypeCache.get(documentUri, node, () => this.computeExpectedType(node));
        } finally {
            this.expectedTypeInProgress.delete(node);
        }
    }

    /**
     * Returns the *declared* (storage-slot) type of an expression used as the
     * LHS of an assignment — the type the slot can hold, against which the RHS
     * must be assignability-checked.
     *
     * Rule: narrowing affects reads, not writes. Inside `if x != null { ... }`,
     * a read of `x` returns the narrowed (non-null) type, but the assignment
     * slot type is still the declared (nullable) type. For a `QualifiedReference`
     * to a binding, this routes through `getType(decl)` directly, bypassing the
     * reference-site narrowing layer in `inferQualifiedReference`. For other
     * LHS shapes (`MemberAccess`, `IndexAccess`) the existing inference path
     * already returns the declared field/element type — narrowing of the base
     * does not shrink the slot — so they delegate unchanged.
     *
     * Use only for assignment-target slot queries. Do not use for read sites.
     */
    inferLHSType(expr: ast.Expression): TypeDescription {
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference;
            if (ref && 'ref' in ref && ref.ref) {
                return this.getType(ref.ref);
            }
        }
        const outer = this.slotNode;
        this.slotNode = expr;
        try {
            // the target of `x.f op= e` is also read: its cached type is the narrowed read
            return ast.isMemberAccess(expr) ? this.computeExpressionType(expr) : this.inferExpression(expr);
        } finally {
            this.slotNode = outer;
        }
    }

    /**
     * Computes the expected type for an expression based on its context.
     * This is the internal implementation that actually performs the computation.
     */
    private computeExpectedType(node: AstNode): TypeDescription | undefined {
        const parent = node.$container;

        // Function parameter inference: fn(x) -> ... where lambda is expected to have type fn(T) -> U
        // Special handling for FunctionParameter nodes
        if (ast.isFunctionParameter(node)) {
            // Parent is FunctionHeader, grandparent might be LambdaExpression
            const header = parent;
            if (header && ast.isFunctionHeader(header)) {
                const lambda = header.$container;
                if (lambda && ast.isLambdaExpression(lambda)) {
                    const expectedLambdaType = this.expectedFunctionType(lambda);
                    if (expectedLambdaType) {
                        // Find parameter index
                        const paramIndex = header.args?.findIndex(arg => arg === node);
                        if (paramIndex !== undefined && paramIndex >= 0 && paramIndex < expectedLambdaType.parameters.length) {
                            return expectedLambdaType.parameters[paramIndex].type;
                        }
                    }
                }
            }
        }

        // Function parameter default value: fn foo(x: u32 = expr)
        if (ast.isFunctionParameter(parent) && parent.type && parent.defaultValue === node) {
            return this.getType(parent.type);
        }

        if (ast.isProcessStaticCall(parent) && parent.member === 'exit' && parent.args[0] === node) {
            return this.typeFactory.createUintType(node);
        }

        if (ast.isChannelBuilderExpression(parent) && (parent.block === node || parent.expr === node)) {
            return this.builderMessageType(parent);
        }

        if ((ast.isChannelConstructionExpression(parent) || ast.isInboxConstructionExpression(parent)) && parent.capacity === node) {
            return this.typeFactory.createUintType(node);
        }

        // A select send offers a value of the endpoint's message type (2.9.27)
        if (ast.isSelectSendCase(parent) && parent.value === node) {
            return this.selectSendMessageType(parent);
        }

        // Variable declaration with annotation
        // let x: T = expr
        if (ast.isVariableDeclaration(parent) && parent.annotation && parent.initializer === node) {
            return this.getType(parent.annotation);
        }
        
        // Class attribute declaration with type annotation
        // let x: T = expr (in class)
        if (ast.isClassAttributeDecl(parent) && parent.type && parent.initializer === node) {
            return this.getType(parent.type);
        }

        // Expression-body function: fn foo() -> T = expr
        if (ast.isFunctionDeclaration(parent) && parent.expr === node && parent.header?.returnType) {
            return this.getType(parent.header.returnType);
        }

        // Expression-body method: fn foo() -> T = expr (in class)
        if (ast.isClassMethod(parent) && parent.expr === node && parent.method?.header?.returnType) {
            return this.getType(parent.method.header.returnType);
        }

        // The operands of an operator method are the arguments of its call (3.4.2)
        if (ast.isIndexAccess(parent) || ast.isIndexSet(parent) || (ast.isBinaryExpression(parent) && parent.right === node)) {
            const operand = this.operandContext(node);
            if (operand) return operand === 'none' ? undefined : operand;
        }

        // Index set: arr[i] = expr → expected type is the array element type
        if (ast.isIndexSet(parent) && parent.value === node) {
            let baseType = this.inferExpression(parent.expr);
            if (isReferenceType(baseType)) baseType = this.resolveReference(baseType);
            baseType = this.typeUtils.resolveIfGeneric(baseType);
            if (isArrayType(baseType)) {
                return baseType.elementType;
            }
        }

        // Reverse index set: arr[-i] = expr → expected type is the array element type, or the
        // value parameter of a class's `[-]=` (its last)
        if (ast.isReverseIndexSet(parent) && parent.value === node) {
            let baseType = this.inferExpression(parent.expr);
            if (isReferenceType(baseType)) baseType = this.resolveReference(baseType);
            baseType = this.typeUtils.resolveIfGeneric(baseType);
            if (isArrayType(baseType)) {
                return baseType.elementType;
            }
            const setter = isClassType(baseType) ? baseType.methods.find(m => m.names.includes('[-]=') && !m.genericParameters?.length) : undefined;
            if (setter?.parameters.length) return setter.parameters[setter.parameters.length - 1].type;
        }

        // Built-in index: an array or string index is a `uint`, so a literal index takes that type.
        const indexed = (ast.isIndexAccess(parent) || ast.isIndexSet(parent)) && parent.indexes.includes(node as ast.Expression)
            ? parent
            : (ast.isReverseIndexAccess(parent) || ast.isReverseIndexSet(parent)) && parent.index === node
                ? parent
                : undefined;
        if (indexed && this.isBuiltinIndexable(this.inferExpression(indexed.expr))) {
            return this.typeFactory.createUintType(node);
        }

        // Type cast expression: expr as T
        // The cast target provides contextual typing for the left operand,
        // enabling compile-time validation of literals (e.g., ["read"] as FileOpenMode[])
        // `new T[](length, fill)`: the length is a uint, the fill takes T (2.9.16).
        if (ast.isNewExpression(parent) && ast.isArrayType(parent.instanceType) && ast.isExpression(node)) {
            const index = parent.args.indexOf(node);
            if (index === 0) return this.typeFactory.createUintType(node);
            if (index === 1) return this.getType(parent.instanceType.arrayOf);
        }

        // The bounds of an integer range share one type: the iterator's annotation, or the
        // bound that is not an unsuffixed literal (2.10.7.2).
        if (ast.isForRangeIterator(parent) && (parent.start === node || parent.end === node)) {
            if (parent.iterType) return this.getType(parent.iterType);
            const other = parent.start === node ? parent.end : parent.start;
            if (other && this.unsuffixedNumericLiteral(other) === undefined) return this.inferExpression(other);
        }

        // A cast checks its operand against the target (2.9.18); a checked cast tests the shape a
        // literal has on its own (2.9.18.2), so a non-empty array or struct literal takes no type
        // from its target there. What the target reaches gives no context (3.4.2, `castContextOnly`).
        if (ast.isTypeCastExpression(parent) && parent.left === node) {
            const fresh = (ast.isArrayConstructionExpression(node) && (node.values?.length ?? 0) > 0) ||
                ast.isAnonymousStructConstructionExpression(node) || ast.isNamedStructConstructionExpression(node);
            if (parent.castType === 'as?' && (fresh || (ast.isExpression(node) && this.unsuffixedNumericLiteral(node) !== undefined))) return undefined;
            return this.getType(parent.destType);
        }

        // Function call argument
        // foo(expr)
        if (ast.isFunctionCall(parent)) {
            let fnType = this.inferExpression(parent.expr);

            // Resolve reference types first
            fnType = this.typeUtils.resolveIfReference(fnType);

            // An optional call (`a?.m(x)`, `f?(x)`) passes its arguments to the function under the nullable
            if (isNullableType(fnType) && (parent.isNullable || this.hasOptionalChaining(parent.expr))) {
                fnType = this.typeUtils.resolveIfReference(fnType.baseType);
            }

            // Handle variant constructor calls (e.g., Result.Ok(42) where Result<u32, string> is expected)
            // This enables contextual typing for constructor arguments
            // Variant constructors are FunctionTypes with VariantConstructorType as return type
            if (isFunctionType(fnType) && isVariantConstructorType(fnType.returnType) && ast.isVariantConstructor(fnType.node)) {
                const constructorType = fnType.returnType;

                // Get the expected type for the whole call (e.g., Result<u32, string>)
                const expectedCallType = this.getExpectedType(parent);

                if (expectedCallType) {
                    const resolvedExpected = this.typeUtils.resolveDeepIfReference(expectedCallType);
                    const expectedConstructor = isVariantType(resolvedExpected)
                        ? resolvedExpected.constructors.find(c => c.name === constructorType.constructorName)
                        : undefined;
                    const argIndex = parent.args?.findIndex(arg => arg === node) ?? -1;
                    if (expectedConstructor && argIndex >= 0) {
                        return expectedConstructor.parameters[argIndex]?.type;
                    }
                }
            }

            const boundFunction = isGenericType(fnType) && fnType.constraint ? this.typeUtils.resolveIfReference(fnType.constraint) : undefined;
            const callee = boundFunction && isFunctionType(boundFunction) ? boundFunction : fnType;
            if (isFunctionType(callee)) {
                const signature = this.callSignature(parent, callee);
                // Find which argument position this is
                const argIndex = parent.args?.findIndex(arg => arg === node);
                if (argIndex !== undefined && argIndex >= 0 && argIndex < signature.parameters.length) {
                    let expectedParamType = signature.parameters[argIndex].type;

                    // If the FunctionCall has explicit generic args, apply substitutions
                    // to parameter types. This handles method calls like runner.assert_eq<u8>(1, 1)
                    // where genericArgs are on the FunctionCall node (not the callee expression).
                    const genericParams = signature.genericParameters || [];
                    if (genericParams.length > 0 && parent.genericArgs && parent.genericArgs.length > 0
                        && parent.genericArgs.length === genericParams.length) {
                        const explicitSubs = new Map<string, TypeDescription>();
                        for (let i = 0; i < genericParams.length; i++) {
                            explicitSubs.set(genericParams[i].name, this.getType(parent.genericArgs[i]));
                        }
                        return this.typeUtils.substituteGenerics(expectedParamType, explicitSubs);
                    }

                    // An unsuffixed literal argument of a generic call takes its type from the
                    // call's instance, which its natural type helped to choose (3.4.3).
                    if (genericParams.length > 0 && ast.isExpression(node) && this.unsuffixedNumericLiteral(node)) {
                        const instance = this.instantiateGenericCall(parent, signature);
                        if (!instance.error && !instance.pending) {
                            return this.typeUtils.substituteGenerics(expectedParamType, instance.substitutions);
                        }
                        return expectedParamType;
                    }

                    // A type parameter the arguments give by `[]` only takes the call's context
                    // (2.5.5, 2.9.10): `let a: int[] = id([])`
                    const fromContext = ast.isExpression(node) ? this.emptyArgumentFromContext(parent, signature, node) : undefined;
                    if (fromContext === 'none') return undefined;
                    if (fromContext) return fromContext;

                    // If the function has generic parameters and we're inferring an expression that needs context,
                    // perform iterative partial generic inference from other arguments
                    const needsContext = ast.isExpression(node) && this.expressionNeedsContextualTyping(node);

                    if (genericParams.length > 0 && needsContext) {
                        const args = parent.args || [];
                        const parameterTypes = signature.parameters.map(p => p.type);
                        const genericParamNames = genericParams.map(p => p.name);

                        // Iterative inference: keep trying to infer more generics until we can't make progress
                        let substitutions = new Map<string, TypeDescription>();
                        let madeProgress = true;
                        let maxIterations = args.length; // Prevent infinite loops
                        let iteration = 0;

                        while (madeProgress && iteration < maxIterations) {
                            madeProgress = false;
                            iteration++;

                            const argumentTypes: TypeDescription[] = [];

                            // Collect types of arguments, using current substitutions
                            for (let i = 0; i < args.length; i++) {
                                if (i === argIndex) {
                                    // Skip the current argument
                                    argumentTypes.push(this.typeFactory.createErrorType('__contextual_placeholder__', undefined, node));
                                } else if (this.expressionNeedsContextualTyping(args[i])) {
                                    // Try to infer contextual argument with current substitutions
                                    // Apply current substitutions to parameter type
                                    const paramTypeWithSubs = this.typeUtils.substituteGenerics(
                                        parameterTypes[i],
                                        substitutions
                                    );

                                    // For lambdas, only check if PARAMETER types have unresolved generics
                                    // Return type generics are fine - they'll be inferred from the lambda body
                                    let hasUnresolvedGenerics: boolean;
                                    if (isFunctionType(paramTypeWithSubs)) {
                                        // Only check lambda parameter types, not return type
                                        hasUnresolvedGenerics = paramTypeWithSubs.parameters.some(p =>
                                            this.typeContainsGenerics(p.type, genericParamNames)
                                        );
                                    } else {
                                        // For non-function types, check the entire type
                                        hasUnresolvedGenerics = this.typeContainsGenerics(paramTypeWithSubs, genericParamNames);
                                    }

                                    if (hasUnresolvedGenerics) {
                                        // Still has unresolved generics - skip for now
                                        argumentTypes.push(this.typeFactory.createErrorType('__contextual_placeholder__', undefined, args[i]));
                                    } else {
                                        // All generics resolved - try to infer this argument's type
                                        // Temporarily set the expected type for contextual expressions
                                        const argType = this.inferExpressionWithContext(args[i], paramTypeWithSubs);
                                        argumentTypes.push(argType);

                                        // If we successfully inferred a non-error type, we made progress
                                        if (!isErrorType(argType) || !argType.message.includes('placeholder')) {
                                            madeProgress = true;
                                        }
                                    }
                                } else {
                                    // Non-contextual argument - infer normally; an unsuffixed
                                    // literal is evidence with its natural type and may adapt
                                    argumentTypes.push(this.unsuffixedNumericLiteral(args[i])
                                        ? this.naturalLiteralType(args[i])
                                        : this.inferExpression(args[i]));
                                }
                            }

                            // Infer generics from current argument types
                            const newSubstitutions = this.inferGenericsFromArguments(
                                genericParamNames,
                                parameterTypes,
                                argumentTypes,
                                args
                            );

                            // Check if we learned anything new
                            for (const [key, value] of newSubstitutions) {
                                const existing = substitutions.get(key);
                                if (!existing || existing.kind === TypeKind.Never) {
                                    if (value.kind !== TypeKind.Never) {
                                        substitutions.set(key, value);
                                        madeProgress = true;
                                    }
                                }
                            }
                        }

                        // Apply final substitutions to the expected parameter type
                        expectedParamType = this.typeUtils.substituteGenerics(expectedParamType, substitutions);
                    }

                    return expectedParamType;
                }
            }

            // Coroutine call: co(expr) — parameter types provide context
            if (isCoroutineType(fnType)) {
                const argIndex = parent.args?.findIndex(arg => arg === node);
                if (argIndex !== undefined && argIndex >= 0 && argIndex < fnType.parameters.length) {
                    return fnType.parameters[argIndex].type;
                }
            }

            // A value called through its `()` operator method (3.4.2)
            const operand = this.operandContext(node);
            if (operand) return operand === 'none' ? undefined : operand;
        }

        // Return statement
        // return expr
        if (ast.isReturnStatement(parent)) {
            // Check if we're in a do expression first (before checking functions)
            // Do expressions use contextual typing from their usage context
            const doExpr = containingDoExpression(parent);
            if (doExpr) {
                // Use the expected type of the do expression as the hint
                const expectedDoType = this.getExpectedType(doExpr);
                if (expectedDoType) {
                    return expectedDoType;
                }
                // Without one, an empty array takes the type of the other returns (3.4.4)
                return this.isEmptyArrayValue(node) && doExpr.body
                    ? this.literalBranchContext(node, this.collectReturnStatementsFromDo(doExpr.body).flatMap(r => r.expr ? [r.expr] : []))
                    : undefined;
            }

            // Check for lambda expressions first (innermost function-like container)
            // Must come before FunctionDeclaration check because getContainerOfType
            // for FunctionDeclaration walks past lambdas to the outer function
            const declared = (t: ast.DataType | undefined) => t && !(ast.isConstType(t) && !t.baseType) ? this.getType(t) : undefined;
            const lambda = enclosing(parent, ast.isLambdaExpression);
            if (lambda) {
                if (lambda.header?.returnType) {
                    return declared(lambda.header.returnType);
                }
                // Without its own result type, a lambda's returns take the context's
                return this.lambdaContextResult(lambda);
            }

            // Find the containing function
            const fn = enclosing(parent, ast.isFunctionDeclaration);
            if (fn && fn.header.returnType) {
                return declared(fn.header.returnType);
            }

            // Also check for class methods
            const classMethod = enclosing(parent, ast.isClassMethod);
            if (classMethod && classMethod.method?.header?.returnType) {
                return declared(classMethod.method.header.returnType);
            }
        }

        // Binary expressions: use the other operand's type as context
        // This enables: n < 2 (where n is u32) → 2 is inferred as u32
        if (ast.isBinaryExpression(parent)) {
            // Assignment operators: right side uses left's slot (declared) type,
            // not the read-side narrowed type — narrowing affects reads, not writes.
            // Unwrap nullable + resolve typedef aliases so numeric-literal width
            // inference picks the resolved base type (mirrors the '??' branch
            // below). The validator's own assignability check still sees the
            // full slot type (incl. nullable) via inferLHSType directly, so
            // assigning `null` remains valid.
            const assignmentOps = ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='];
            if (assignmentOps.includes(parent.op) && parent.right === node) {
                const lhsType = this.inferLHSType(parent.left);
                // A `do` checks each of its returns against the whole slot: `x = do { return null }` (2.9.22)
                if (ast.isDoExpression(node)) return lhsType;
                const unwrapped = isNullableType(lhsType) ? lhsType.baseType : lhsType;
                return isReferenceType(unwrapped) ? this.resolveReference(unwrapped) : unwrapped;
            }

            // Nullish coalescing operator: RHS uses LHS type (unwrapped if nullable)
            // This enables: d?.getValue() ?? 0 where getValue() returns u64 → 0 is inferred as u64
            if (parent.op === '??' && parent.right === node) {
                const leftType = this.inferExpression(parent.left);
                // A `null` left side gives the fallback no type of its own
                if (leftType.kind === TypeKind.Null || isErrorType(leftType)) return undefined;
                // Unwrap nullable to get the base type for contextual typing
                return isNullableType(leftType) ? leftType.baseType : leftType;
            }

            // Comparison and arithmetic operators: use the OTHER operand's type
            // BUT: Only use contextual typing for literals to avoid infinite recursion
            // AND: Only for primitive types (not classes/interfaces with operator overloads)
            const binaryOps = ['<', '>', '<=', '>=', '==', '!=', '+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>'];
            if (binaryOps.includes(parent.op) && (ast.isIntegerLiteral(node) || ast.isFloatingPointLiteral(node))) {
                // This is a literal - try to use the other operand's type
                const otherOperand = parent.right === node ? parent.left : parent.right;

                // Only infer from the other operand if it's NOT also a literal (avoid circular inference)
                if (!ast.isIntegerLiteral(otherOperand) && !ast.isFloatingPointLiteral(otherOperand)) {
                    const otherType = this.inferExpression(otherOperand);
                    // Resolve references to check for class/interface types
                    const resolvedOtherType = this.typeUtils.resolveIfReference(otherType);

                    // Only use as context if it's a primitive type (not class/interface with operator overloads)
                    if (!isClassType(resolvedOtherType) && !this.typeUtils.asInterfaceType(resolvedOtherType)) {
                        return otherType;
                    }
                }
            }
        }

        // Unary numeric expressions: propagate expected type to the operand.
        // This allows contextual typing for negative literals:
        //   assert_eq<i16>(x, -4)  // infer 4 as i16 from the call-site context
        if (parent && ast.isUnaryExpression(parent) && parent.expr === node) {
            if (parent.op === '-' || parent.op === '+') {
                if (ast.isIntegerLiteral(node) || ast.isFloatingPointLiteral(node) || ast.isUnaryExpression(node)) {
                    const unaryContainer = parent.$container;
                    // Keep this contextual typing narrow to function-call arguments.
                    // This fixes generic-call cases like assert_eq<i16>(x, -4) without
                    // altering other contexts (e.g. foreach range-step validation).
                    if (unaryContainer && ast.isFunctionCall(unaryContainer) && unaryContainer.args?.includes(parent)) {
                        return this.getExpectedType(parent);
                    }
                    return undefined;
                }
            }
        }

        // Array element in array construction: [expr1, expr2, ...]
        // If parent array has expected type T[], propagate T to elements
        if (parent && ast.isArrayElementExpression(parent)) {
            const arrayExpr = parent.$container;
            if (ast.isArrayConstructionExpression(arrayExpr)) {
                const expectedArrayType = this.getExpectedArrayContextType(arrayExpr);
                if (expectedArrayType) {
                    return expectedArrayType.elementType;
                }
            }
        }

        // Match expression case body: match x { pattern => expr }
        // If match has expected type, propagate to all case bodies
        if (parent && ast.isMatchCaseExpression(parent) && parent.body === node) {
            const matchExpr = parent.$container;
            if (ast.isMatchExpression(matchExpr)) {
                const expectedMatchType = this.getExpectedType(matchExpr);
                if (expectedMatchType) {
                    return expectedMatchType;
                }
                const context = this.literalBranchContext(node, this.matchArms(matchExpr));
                if (context) return context;
            }
        }

        // Match expression default body: match x { _ => expr }
        if (parent && ast.isMatchExpression(parent) && parent.defaultExpr === node) {
            const expectedMatchType = this.getExpectedType(parent);
            if (expectedMatchType) {
                return expectedMatchType;
            }
            const context = this.literalBranchContext(node, this.matchArms(parent));
            if (context) return context;
        }

        // A select expression's result context applies to each branch (3.4.2); without one,
        // an empty array takes the type of the other branches (3.4.4)
        const select = (ast.isSelectRecvCase(parent) || ast.isSelectSendCase(parent)) && parent.body === node ? parent.$container
            : ast.isSelectExpression(parent) && parent.defaults.includes(node as ast.Expression) ? parent : undefined;
        if (ast.isSelectExpression(select)) {
            const expectedSelectType = this.getExpectedType(select);
            if (expectedSelectType) return expectedSelectType;
            return this.isEmptyArrayValue(node) ? this.literalBranchContext(node, this.selectBranches(select)) : undefined;
        }

        // Conditional expression branches: if cond => expr1 else expr2
        // If conditional has expected type, propagate to all branches
        if (parent && ast.isConditionalExpression(parent)) {
            // Check if node is one of the then expressions or the else expression
            const isExpr = ast.isExpression(node);
            if (isExpr) {
                const isThenExpr = parent.thens?.some(thenExpr => thenExpr === node);
                const isElseExpr = parent.elseExpr === node;

                if (isThenExpr || isElseExpr) {
                    const expectedCondType = this.getExpectedType(parent);
                    if (expectedCondType) {
                        return expectedCondType;
                    }
                    // Without one, `[]` and an unsuffixed numeric literal take the type of the
                    // branches that have a type of their own (2.9.20, 3.4.4 rule 3); beside only
                    // literals they have none.
                    const context = this.literalBranchContext(node, [...(parent.thens ?? []), ...(parent.elseExpr ? [parent.elseExpr] : [])]);
                    if (context) return context;
                }
            }
        }

        // Struct field in named struct construction: {x: expr, y: expr}
        // If the struct has expected type, propagate field types
        if (parent && ast.isStructFieldKeyValuePair(parent)) {
            const structExpr = parent.$container;
            if (ast.isNamedStructConstructionExpression(structExpr)) {
                const expectedStructType = this.getExpectedType(structExpr);
                if (expectedStructType) {
                    // Unwrap nullable and resolve reference types
                    let resolvedExpected = expectedStructType;
                    if (isNullableType(resolvedExpected)) {
                        resolvedExpected = resolvedExpected.baseType;
                    }
                    if (isReferenceType(resolvedExpected)) {
                        resolvedExpected = this.resolveReference(resolvedExpected);
                    }
                    if (isNullableType(resolvedExpected)) {
                        resolvedExpected = resolvedExpected.baseType;
                    }

                    // Get the struct type (handles both direct structs and join types)
                    const structType = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(resolvedExpected)));
                    if (structType) {
                        // Find the field with this name
                        const field = structType.fields.find(f => f.name === parent.name);
                        if (field) {
                            return field.type;
                        }
                    }
                }
                // a field written beside a spread that copies it keeps the copied field's type (2.9.11)
                for (const item of structExpr.fields ?? []) {
                    if (!ast.isStructSpreadExpression(item)) continue;
                    const source = this.getType(item.expression);
                    const spread = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(source)));
                    const copied = spread?.fields.find(f => f.name === parent.name);
                    if (copied) return this.typeUtils.readThrough(source, copied.type);
                }
            }
        }

        // Tuple element: (expr1, expr2, ...)
        // If tuple has expected type (T1, T2, ...), propagate types by position
        if (parent && ast.isTupleExpression(parent)) {
            const expectedTupleType = this.getExpectedType(parent);
            if (expectedTupleType && isTupleType(expectedTupleType) && ast.isExpression(node)) {
                // Find the index of this expression
                const index = parent.expressions.indexOf(node);
                if (index >= 0 && index < expectedTupleType.elementTypes.length) {
                    return expectedTupleType.elementTypes[index];
                }
            }
        }

        // Let-in expression body: let x = ... in expr
        // The final expression uses the expected type of the let-in
        if (parent && ast.isLetInExpression(parent) && parent.expr === node) {
            const expectedLetInType = this.getExpectedType(parent);
            if (expectedLetInType) {
                return expectedLetInType;
            }
        }

        // New expression arguments: new MyClass(arg1, arg2, ...)
        // Arguments should match init method parameters
        if (parent && ast.isNewExpression(parent) && parent.args && ast.isExpression(node)) {
            // Check if this node is one of the arguments
            const argIndex = parent.args.findIndex(arg => arg === node);
            if (argIndex >= 0 && parent.instanceType) {
                // `new T[](length, fill)`: the length is a uint and the fill an element (2.9.16).
                if (ast.isArrayType(parent.instanceType)) {
                    if (argIndex === 0) return this.typeFactory.createUintType(node);
                    return argIndex === 1 ? this.getType(parent.instanceType.arrayOf) : undefined;
                }
                // Get the class type being instantiated; `new Self(…)` in a class creates that class
                const selfOwner = ast.isSelfType(parent.instanceType)
                    ? AstUtils.getContainerOfType(parent.instanceType, n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isInterfaceType(n))
                    : undefined;
                if (ast.isSelfType(parent.instanceType) && !ast.isClassType(selfOwner)) return undefined;
                const classRefType = ast.isClassType(selfOwner) ? this.getType(selfOwner) : this.getType(parent.instanceType);

                // Resolve reference types to get the actual class
                const resolvedClassType = isReferenceType(classRefType)
                    ? this.resolveReference(classRefType)
                    : classRefType;

                // Check if it's a class type - if not, return error for validation
                if (!isClassType(resolvedClassType)) {
                    const newErrMsg = `Cannot use 'new' with non-class type '${resolvedClassType.toString()}'`;
                    this.recordTypeError(parent, newErrMsg);
                    return this.typeFactory.createErrorType(newErrMsg, undefined, parent);
                }

                // Look for init methods
                const initMethods = resolvedClassType.methods.filter(m => m.names.includes('init'));

                // Filter by argument count to find matching candidates (accounts for default parameters)
                const argCount = parent.args.length;
                const candidates = initMethods.filter(m => {
                    const minArity = getMinArity(m.parameters);
                    return argCount >= minArity && argCount <= m.parameters.length;
                });

                // The init the arguments select (3.9) gives each argument its context; the
                // resolved class already carries its type arguments.
                const initMethod = this.selectInitForNew(parent, candidates);
                if (initMethod && argIndex < initMethod.parameters.length) {
                    const fromContext = this.emptyConstructorArgumentFromContext(parent, classRefType, initMethod, node);
                    if (fromContext === 'none') return undefined;
                    return fromContext ?? initMethod.parameters[argIndex].type;
                }
            }
        }

        // Lambda parameter inference: fn(x) -> ... where lambda is expected to have type fn(T) -> U
        // If the lambda is passed to a function expecting a specific function type, use that
        if (parent && ast.isLambdaExpression(parent)) {
            const expectedLambdaType = this.expectedFunctionType(parent);
            if (expectedLambdaType) {
                // Check if this node is one of the lambda's parameters
                const paramIndex = parent.header.args?.findIndex(arg => arg === node);
                if (paramIndex !== undefined && paramIndex >= 0 && paramIndex < expectedLambdaType.parameters.length) {
                    return expectedLambdaType.parameters[paramIndex].type;
                }
            }
        }

        // Lambda body expression: fn(x) = expr where lambda is expected to have return type U
        // If the lambda has an expected function type, propagate return type to body expression
        if (parent && ast.isLambdaExpression(parent) && parent.expr === node) {
            // The lambda's own result type comes first
            if (parent.header?.returnType) {
                return this.getType(parent.header.returnType);
            }
            const expectedLambdaType = this.expectedFunctionType(parent);
            if (expectedLambdaType) {
                // Return the expected return type for the lambda's body expression
                return expectedLambdaType.returnType;
            }
        }

        // Yield expression: yield expr in coroutine
        // Should use the coroutine's declared yield type
        if (parent && ast.isYieldExpression(parent) && parent.expr === node) {
            // Find the containing coroutine (function or lambda with cfn type)
            const containingFn = enclosing(parent, ast.isFunctionDeclaration);
            if (containingFn && containingFn.fnType === 'cfn' && containingFn.header.returnType) {
                // For coroutines, returnType is actually the yield type
                return this.getType(containingFn.header.returnType);
            }

            const containingLambda = enclosing(parent, ast.isLambdaExpression);
            if (containingLambda && containingLambda.fnType === 'cfn' && containingLambda.header.returnType) {
                // For coroutine lambdas, returnType is actually the yield type
                return this.getType(containingLambda.header.returnType);
            }
        }

        // Do expression final value: do { ... expr }
        // The final expression should match the expected type of the do expression
        if (parent && ast.isDoExpression(parent)) {
            // Check if this is the last statement/expression in the block
            // For now, we'll propagate the do expression's expected type to all expressions
            const expectedDoType = this.getExpectedType(parent);
            if (expectedDoType) {
                return expectedDoType;
            }
        }

        // No expected type found
        return undefined;
    }

    private matchArms(match: ast.MatchExpression): ast.Expression[] {
        return [...(match.cases?.map(c => c.body) ?? []), ...(match.defaultExpr ? [match.defaultExpr] : [])];
    }

    /**
     * The type a branch without a type of its own takes from its siblings (2.9.20, 3.4.4 rule
     * 3): `[]` takes the siblings' array type, an unsuffixed numeric literal their numeric type.
     * Undefined when the siblings are literals too or share no such type.
     */
    private literalBranchContext(node: AstNode, branches: readonly ast.Expression[]): TypeDescription | undefined {
        if (this.isEmptyArrayValue(node)) {
            // `[]` beside `[1]` is an `int[]`: the other values' common array type, the literal
            // ones adapting among themselves (3.4.4)
            const others = this.emptyValuePartners(branches.filter(branch => branch !== node));
            if (others.length === 0) return undefined;
            const siblings = this.commonTypeOfValues(others, others.map(branch => this.inferExpression(branch)));
            return !isErrorType(siblings) && this.arrayElementTarget(siblings) ? siblings : undefined;
        }
        const literal = ast.isExpression(node) && this.unsuffixedNumericLiteral(node) !== undefined;
        if (!literal) return undefined;
        const typed = branches.filter(branch => branch !== node && !this.commonTypeLiteral(branch));
        if (typed.length === 0) return undefined;
        const siblings = this.typeUtils.getCommonType(typed.map(branch => this.inferExpression(branch)));
        if (isErrorType(siblings)) return undefined;
        let resolved = this.typeUtils.resolveDeepIfReference(siblings);
        if (isNullableType(resolved)) resolved = this.typeUtils.resolveDeepIfReference(resolved.baseType);
        return isNumericType(resolved) ? siblings : undefined;
    }

    private selectBranches(select: ast.SelectExpression): ast.Expression[] {
        return [...select.cases.flatMap(c => c.body ? [c.body] : []), ...select.defaults];
    }

    /**
     * Whether an expression is an empty array literal as a value of one result (3.4.4): `[]`,
     * or an `if`, `match`, `select` or `do` whose every value is one, beside values that
     * never produce one (rule 1).
     */
    /**
     * The same rule for `new B([])` on a generic class written without type arguments (the
     * compiler's `type_of_new`): a class type parameter that only untyped `[]` arguments name,
     * as `T` or `T[]`, takes what the context expects of the instance (`let b: B<int> = new
     * B([])`). 'none' when the context gives nothing; undefined when the rule does not apply.
     */
    private emptyConstructorArgumentFromContext(call: ast.NewExpression, classType: TypeDescription, init: { readonly parameters: readonly { readonly type: TypeDescription }[] }, argument: ast.Expression): TypeDescription | 'none' | undefined {
        if (!isReferenceType(classType) || classType.genericArgs.length > 0 || !this.isEmptyArrayValue(argument)) return undefined;
        const generics = (classType.declaration.genericParameters ?? []).map(g => g.name);
        const index = call.args.indexOf(argument);
        if (generics.length === 0 || index < 0) return undefined;
        const named = (type: TypeDescription) => {
            let own = this.typeUtils.resolveIfReference(type);
            if (isNullableType(own)) own = this.typeUtils.resolveIfReference(own.baseType);
            return isArrayType(own) ? this.typeUtils.resolveIfReference(own.elementType) : own;
        };
        const parameter = named(init.parameters[index].type);
        if (!isGenericType(parameter) || !generics.includes(parameter.name)) return undefined;
        const emptyOnly = call.args.every((arg, i) => {
            const declared = init.parameters[i]?.type;
            if (!declared || !this.typeContainsGenerics(declared, [parameter.name])) return true;
            const own = named(declared);
            return isGenericType(own) && own.name === parameter.name && this.isEmptyArrayValue(arg);
        });
        if (!emptyOnly) return undefined;
        let want = this.getExpectedType(call);
        const resolvedWant = want ? this.typeUtils.resolveIfReference(want) : undefined;
        if (resolvedWant && isNullableType(resolvedWant)) want = resolvedWant.baseType;
        if (!want || !isReferenceType(want) || want.declaration !== classType.declaration || want.genericArgs.length !== generics.length) return 'none';
        const bound = want.genericArgs[generics.indexOf(parameter.name)];
        if (!bound || isNeverType(bound) || isErrorType(bound)) return 'none';
        return this.typeUtils.substituteGenerics(init.parameters[index].type, new Map([[parameter.name, bound]]));
    }

    /**
     * The type an untyped empty array argument takes from the call's context (2.5.5, 2.9.10, the
     * compiler's `given_by_empty_only`): when every parameter that names a type parameter is
     * that type parameter alone (possibly nullable) and its argument is an untyped `[]`, the
     * type parameter is what the context gives the result; a nullable context gives the type
     * under it to a result that is not nullable. The parameter may also be an array of the type
     * parameter (`xs: T[]`). Undefined when the rule does not apply; 'none' when it applies and
     * the context gives nothing.
     */
    private emptyArgumentFromContext(call: ast.FunctionCall, signature: FunctionTypeDescription, argument: ast.Expression): TypeDescription | 'none' | undefined {
        const generics = signature.genericParameters ?? [];
        const index = call.args.indexOf(argument);
        if (generics.length === 0 || (call.genericArgs?.length ?? 0) > 0 || index < 0 || !this.isEmptyArrayValue(argument)) return undefined;
        const bare = (type: TypeDescription) => {
            const resolved = this.typeUtils.resolveIfReference(type);
            return isNullableType(resolved) ? this.typeUtils.resolveIfReference(resolved.baseType) : resolved;
        };
        // `xs: T[]` given `[]`: the literal names no element type, so it gives `T` nothing either
        const named = (type: TypeDescription) => {
            const own = bare(type);
            return isArrayType(own) ? this.typeUtils.resolveIfReference(own.elementType) : own;
        };
        const parameter = named(signature.parameters[index]?.type ?? this.typeFactory.createErrorType('no parameter'));
        if (!isGenericType(parameter) || !generics.some(g => g.name === parameter.name)) return undefined;
        const emptyOnly = call.args.every((arg, i) => {
            const declared = signature.parameters[i]?.type;
            if (!declared || !this.typeContainsGenerics(declared, [parameter.name])) return true;
            const own = named(declared);
            return isGenericType(own) && own.name === parameter.name && this.isEmptyArrayValue(arg);
        });
        if (!emptyOnly) return undefined;
        // nothing gives the type parameter a type: the literal has none (2.9.10)
        let want = this.getExpectedType(call);
        if (!want || isErrorType(want)) return 'none';
        const resolvedWant = this.typeUtils.resolveIfReference(want);
        if (isNullableType(resolvedWant) && !isNullableType(this.typeUtils.resolveIfReference(signature.returnType))) want = resolvedWant.baseType;
        const bound = this.inferGenericsFromArguments(generics.map(g => g.name), [signature.returnType], [want]).get(parameter.name);
        if (!bound || isNeverType(bound) || isErrorType(bound)) return 'none';
        return this.typeUtils.substituteGenerics(signature.parameters[index].type, new Map([[parameter.name, bound]]));
    }

    private isEmptyArrayValue(node: AstNode): boolean {
        if (ast.isArrayConstructionExpression(node)) return (node.values?.length ?? 0) === 0;
        const values = ast.isConditionalExpression(node) ? [...(node.thens ?? []), ...(node.elseExpr ? [node.elseExpr] : [])]
            : ast.isMatchExpression(node) ? this.matchArms(node)
            : ast.isSelectExpression(node) ? this.selectBranches(node)
            : ast.isDoExpression(node) && node.body ? this.collectReturnStatementsFromDo(node.body).flatMap(r => r.expr ? [r.expr] : [])
            : [];
        return values.some(v => this.isEmptyArrayValue(v)) && this.emptyValuePartners(values).length === 0;
    }

    /**
     * The values among `values` that may give an empty array its type: not themselves empty,
     * producing a value (3.4.4 rule 1), and not `null`, which gives no element type.
     */
    private emptyValuePartners(values: readonly ast.Expression[]): ast.Expression[] {
        return values.filter(v => {
            if (this.isEmptyArrayValue(v)) return false;
            const type = this.typeUtils.resolveIfReference(this.inferExpression(v));
            return !isNeverType(type) && type.kind !== TypeKind.Null;
        });
    }

    /**
     * The values combined with `value` into one result (3.4.4): the other branches of an
     * `if`, `match` or `select`, the other returns of a `do`, the other elements of an array
     * literal, the other operand of `??`. Undefined when `value` is not one of such values.
     */
    private resultSiblings(value: AstNode): ast.Expression[] | undefined {
        const parent = value.$container;
        const others = (all: readonly ast.Expression[]) => all.filter(v => v !== value);
        if (ast.isConditionalExpression(parent) && (parent.thens.includes(value as ast.Expression) || parent.elseExpr === value)) {
            return others([...parent.thens, ...(parent.elseExpr ? [parent.elseExpr] : [])]);
        }
        if (ast.isMatchCaseExpression(parent) && parent.body === value && ast.isMatchExpression(parent.$container)) return others(this.matchArms(parent.$container));
        if (ast.isMatchExpression(parent) && parent.defaultExpr === value) return others(this.matchArms(parent));
        if ((ast.isSelectRecvCase(parent) || ast.isSelectSendCase(parent)) && parent.body === value && ast.isSelectExpression(parent.$container)) {
            return others(this.selectBranches(parent.$container));
        }
        if (ast.isSelectExpression(parent) && parent.defaults.includes(value as ast.Expression)) return others(this.selectBranches(parent));
        if (ast.isReturnStatement(parent) && parent.expr === value) {
            const doExpr = containingDoExpression(parent);
            return doExpr?.body ? others(this.collectReturnStatementsFromDo(doExpr.body).flatMap(r => r.expr ? [r.expr] : [])) : undefined;
        }
        if (ast.isExpressionElement(parent) && ast.isArrayConstructionExpression(parent.$container)) {
            return parent.$container.values.flatMap(v => ast.isExpressionElement(v) && v !== parent ? [v.expr] : []);
        }
        if (ast.isBinaryExpression(parent) && parent.op === '??') return others([parent.left, parent.right]);
        return undefined;
    }

    /**
     * Whether an empty array literal with no context is combined with values of their own
     * (3.4.4): then the combination names a missing common type, not the literal. The
     * literal is followed out through the constructs whose every value is empty.
     */
    private emptyValueHasPartners(node: AstNode): boolean {
        let value = node;
        for (;;) {
            const siblings = this.resultSiblings(value);
            if (!siblings) return false;
            if (this.emptyValuePartners(siblings).length > 0) return true;
            const parent = value.$container;
            const construct = ast.isReturnStatement(parent) ? containingDoExpression(parent)
                : ast.isMatchCaseExpression(parent) || ast.isSelectRecvCase(parent) || ast.isSelectSendCase(parent) ? parent.$container
                : parent;
            if (!construct || !this.isEmptyArrayValue(construct)) return false;
            value = construct;
        }
    }

    /**
     * The common type of values among which empty array literals have no type of their own
     * (3.4.4): the others' common type when it is an array type, which the literals take;
     * an error naming no common type when the others have no array type; the literals' own
     * error when every value is one. Undefined when no value is such a literal.
     */
    private emptyLiteralJoin(exprs: readonly (ast.Expression | undefined)[], types: readonly TypeDescription[]): TypeDescription | undefined {
        const untyped = types.flatMap((t, i) => {
            const expr = exprs[i];
            return expr && isErrorType(t) && !t.message.includes('placeholder') && this.isEmptyArrayValue(expr) ? [i] : [];
        });
        if (untyped.length === 0) return undefined;
        const rest = types.flatMap((t, i) => !untyped.includes(i) && !isNeverType(this.typeUtils.resolveIfReference(t)) ? [i] : []);
        // `null` gives no element type: beside only `null`, the literals keep their own error
        if (rest.every(i => this.typeUtils.resolveIfReference(types[i]).kind === TypeKind.Null)) return types[untyped[0]];
        const common = this.typeUtils.getCommonType(rest.map(i => types[i]), rest.map(i => this.commonTypeLiteral(exprs[i])));
        if (isErrorType(common) || this.arrayElementTarget(common)) return common;
        return this.typeFactory.createErrorType(`Cannot infer common type: '${common.toString()}' and an empty array literal`, undefined, exprs[untyped[0]]);
    }

    /**
     * Returns the expected array type for an expression context.
     * Supports both direct arrays (`T[]`) and nullable arrays (`T[]?`).
     */
    private getExpectedArrayContextType(node: AstNode): ArrayTypeDescription | undefined {
        const expectedType = this.getExpectedType(node);
        if (!expectedType) {
            return undefined;
        }

        let resolvedExpectedType = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(expectedType));
        if (isNullableType(resolvedExpectedType)) {
            resolvedExpectedType = this.typeUtils.resolveIfReference(resolvedExpectedType.baseType);
        }

        return isArrayType(resolvedExpectedType) ? resolvedExpectedType : undefined;
    }

    /**
     * Gets identifiable fields from a type for scope resolution and auto-completion.
     * 
     * **Purpose:**
     * Returns AST nodes that can be referenced in member access expressions (`obj.member`).
     * Used by the scope provider to populate auto-completion suggestions and enable
     * "Go to Definition" navigation.
     * 
     * **How it works:**
     * 1. Resolves reference types to their actual definitions
     * 2. For arrays: fetches built-in prototype methods (length, slice, etc.)
     * 3. For classes: returns attribute and method AST nodes
     * 4. For structs: returns field AST nodes
     * 5. For interfaces: returns method AST nodes
     * 6. For prototypes: returns builtin symbol AST nodes
     * 
     * **Why return AST nodes?**
     * - Langium's scope provider expects AST nodes for cross-references
     * - Nodes contain source location for "Go to Definition"
     * - Nodes can be used to generate hover information
     * 
     * **Important:** Generic substitutions are NOT applied here. They're applied later
     * in `inferMemberAccess()` to provide context-specific types (e.g., `Array<u32>` vs `Array<T>`).
     * 
     * @param type The type description to extract members from
     * @returns Array of AST nodes representing accessible members
     * 
     * @example
     * ```typescript
     * // For: class Person { let name: string; fn greet() -> void }
     * const fields = getIdentifiableFields(personType);
     * // Returns: [ClassAttributeDecl("name"), ClassMethod("greet")]
     * 
     * // For: u32[]
     * const fields = getIdentifiableFields(arrayType);
     * // Returns: [BuiltinSymbolID("length"), BuiltinSymbolFn("slice"), ...]
     * ```
     */
    getIdentifiableFields(type: TypeDescription, protoLookupDecl?: ast.TypeDeclaration): AstNode[] {
        const nodes: AstNode[] = [];
        if (isConstType(type)) return this.getIdentifiableFields(type.baseType, protoLookupDecl);

        // Reference types - resolve and recurse, preserving the TypeDeclaration for prototype lookup.
        // Use the OUTERMOST alias (protoLookupDecl if already set) rather than intermediate ones,
        // so that for `type Z = Vec2`, `z.method()` uses prototype Z, not prototype Vec2.
        if (isReferenceType(type)) {
            const resolvedType = this.resolveReference(type);
            const decl = protoLookupDecl
                ?? (ast.isTypeDeclaration(type.declaration) ? type.declaration : undefined);
            return this.getIdentifiableFields(resolvedType, decl);
        }

        // A Self value offers the members of the class or implementation it is used in.
        if (isSelfType(type)) {
            const context = this.selfContextType(type);
            if (context) {
                return this.getIdentifiableFields(context);
            }
        }

        if (isNamespaceType(type)) {
            // Unwrap VariableDeclarationStatement to individual VariableDeclaration nodes
            // (VariableDeclarationStatement has no name, but its children do)
            const results: AstNode[] = [];
            for (const def of type.declaration.definitions) {
                if (ast.isVariableDeclarationStatement(def)) {
                    results.push(...def.declarations.variables.flatMap(declaredNames));
                } else {
                    results.push(def);
                }
            }
            return results;
        }

        // Nullable types - unwrap and get fields from base type
        // Example: Array<u32>? → get fields from Array<u32>
        if (isNullableType(type)) {
            return this.getIdentifiableFields(type.baseType);
        }

        // CRITICAL: Handle generic types with constraints for auto-completion
        // If type is a generic type parameter (e.g., T in fn<T: ComparableObject>),
        // use its constraint to get available fields for auto-completion
        // Example: T: ComparableObject → auto-complete shows eq() and toString()
        const resolvedGeneric = this.typeUtils.resolveIfGeneric(type);
        if (resolvedGeneric !== type) {
            return this.getIdentifiableFields(resolvedGeneric);
        }

        // A union bound of classes and interfaces offers the members every alternative
        // declares with one signature (2.9.13): a method in each, or a method in one and a
        // field holding a function of that signature in another, both called the same way.
        if (isUnionType(type)) {
            const alternatives = type.types.map(t => this.typeUtils.resolveIfReference(t));
            if (alternatives.length === 0 || !alternatives.every(t => isClassType(t) || isInterfaceType(t))) return [];
            const names = (n: AstNode): string[] => ast.isClassMethod(n) ? n.method.names
                : ast.isMethodHeader(n) ? n.names : 'name' in n && typeof n.name === 'string' ? [n.name] : [];
            const callable = (n: AstNode): TypeDescription | undefined => {
                const t = this.getType(n);
                return isFunctionType(this.typeUtils.resolveIfReference(t)) ? t : undefined;
            };
            const agree = (member: AstNode, other: AstNode): boolean => {
                if (other.$type === member.$type) return this.typeUtils.areTypesEqual(this.getType(member), this.getType(other)).success;
                const a = callable(member);
                const b = callable(other);
                return !!a && !!b && this.typeUtils.areTypesEqual(a, b).success;
            };
            const others = alternatives.slice(1).map(t => this.getIdentifiableFields(t));
            return this.getIdentifiableFields(alternatives[0]).filter(member => others.every(fields => fields.some(other =>
                names(other).some(n => names(member).includes(n)) && agree(member, other))));
        }

        // FFI
        if (isFFIType(type) && ast.isExternFFIDecl(type.node)) {
            return type.node?.methods ?? [];
        }

        if (isMetaEnumType(type) && type.baseEnum.node && ast.isEnumType(type.baseEnum.node)) {
            return type.baseEnum.node.cases;
        }

        // Array types, string types, and string literals - get prototype methods (length, push, pop, etc.)
        if (isArrayType(type) || isStringType(type) || isStringLiteralType(type)) {
            const prototypeType = isArrayType(type) ? this.getArrayPrototype() : this.getStringPrototype();
            if (prototypeType.node && ast.isBuiltinDefinition(prototypeType.node)) {
                // check if attribute or method
                for (const symbol of prototypeType.node.symbols) {
                    if (ast.isBuiltinSymbolID(symbol)) {
                        nodes.push(symbol);
                    } else if (ast.isBuiltinSymbolFn(symbol)) {
                        for (const name of symbol.names) {
                            if (name === 'copy' && isArrayType(type) && type.elementType.kind !== TypeKind.Byte) continue;
                            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
                            nodes.push({ name, ...symbol } as AstNode);
                        }
                    }
                }
            }
        }

        // Coroutine types - get prototype methods (alive, state, reset, finish)
        if (isCoroutineType(type)) {
            const prototypeType = this.getCoroutinePrototype();
            if (prototypeType.node && ast.isBuiltinDefinition(prototypeType.node)) {
                for (const symbol of prototypeType.node.symbols) {
                    if (ast.isBuiltinSymbolID(symbol)) {
                        nodes.push(symbol);
                    } else if (ast.isBuiltinSymbolFn(symbol)) {
                        for (const name of symbol.names) {
                            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
                            nodes.push({ name, ...symbol } as AstNode);
                        }
                    }
                }
            }
        }

        // Process/Channel/Sender/Receiver types - get prototype methods
        const concurrencyPrototypeGetter =
            isProcessType(type) && type.isShared ? () => this.getBuiltinPrototype('shared', SharedPrototypeBuiltin) :
            isProcessType(type) ? () => this.getProcessPrototype() :
            isChannelType(type) ? () => this.getChannelPrototype() :
            isSenderType(type) ? () => this.getSenderPrototype() :
            isReceiverType(type) ? () => this.getReceiverPrototype() :
            null;

        if (concurrencyPrototypeGetter) {
            const prototypeType = concurrencyPrototypeGetter();
            if (prototypeType.node && ast.isBuiltinDefinition(prototypeType.node)) {
                for (const symbol of prototypeType.node.symbols) {
                    if (ast.isBuiltinSymbolID(symbol)) {
                        nodes.push(symbol);
                    } else if (ast.isBuiltinSymbolFn(symbol)) {
                        for (const name of symbol.names) {
                            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
                            nodes.push({ name, ...symbol } as AstNode);
                        }
                    }
                }
            }
        }

        // Class members (attributes and methods)
        if (isClassType(type) && type.node && ast.isClassType(type.node)) {
            // Get attributes from the AST node
            if (type.node.attributes) {
                // Remove static attributes
                nodes.push(...type.node.attributes.filter(a => !a.isStatic));
            }
            // Get methods from the AST node
            // Note: Each method can have multiple names (operator overloading), but we return
            // the method node itself. The scope provider will handle exposing all names.
            if (type.node.methods) {
                nodes.push(...type.node.methods.filter(m => !m.isStatic));
            }

            // Adopted methods, without those a class `override` replaces: the adopted method is
            // read with the adoption's type arguments and compared by type identity (3.1.18.4).
            const adopted = new Set(this.typeUtils.collectImplMethods(type).map(m => m.node));
            for (const implDecl of type.node.implementations ?? []) {
                let implType = this.getType(implDecl.type);
                if (isReferenceType(implType)) {
                    implType = this.resolveReference(implType)
                }
                if (isImplementationType(implType) && implType.node && ast.isImplementationType(implType.node)) {
                    for (const implMethod of implType.node.methods ?? []) {
                        // Adopted static methods belong to the host's static side (3.1.18.4).
                        if (adopted.has(implMethod.method) && !implMethod.isStatic) {
                            nodes.push(implMethod);
                        }
                    }
                }
            }

            // A class named as a supertype is an error of its own (classes have no inheritance);
            // its members still resolve, so the uses that follow report nothing more (Appendix A).
            for (const written of type.node.superTypes ?? []) {
                const named = this.typeUtils.resolveDeepIfReference(this.getType(written));
                if (isClassType(named) && named.node && ast.isClassType(named.node) && named.node !== type.node) {
                    nodes.push(...named.node.attributes.filter(a => !a.isStatic), ...named.node.methods.filter(m => !m.isStatic));
                }
            }

            return nodes;
        }
        else if (isMetaClassType(type)) {
            const classNode = type?.baseClass?.node;
            if (classNode && ast.isClassType(classNode)) {
                nodes.push(...(classNode.attributes.filter(a => a.isStatic) ?? []));
                nodes.push(...(classNode.methods.filter(m => m.isStatic) ?? []));
                // Adoption supplies an implementation's static methods to the host's
                // static side; callers outside the implementation use the host name (3.1.18.3).
                for (const implDecl of classNode.implementations ?? []) {
                    const implType = this.typeUtils.resolveIfReference(this.getType(implDecl.type));
                    if (isImplementationType(implType) && implType.node && ast.isImplementationType(implType.node)) {
                        nodes.push(...implType.node.methods.filter(m => m.isStatic));
                    }
                }
            }
            return nodes;
        }

        // Implementation type members (attributes and methods)
        // Similar to classes, impl types have attributes and methods that can be accessed via `this`
        if (isImplementationType(type) && type.node && ast.isImplementationType(type.node)) {
            // Get attributes from the implementation type
            if (type.node.attributes) {
                nodes.push(...type.node.attributes);
            }
            // Get methods from the implementation type
            if (type.node.methods) {
                nodes.push(...type.node.methods);
            }

            // Methods promised by the interface requirements, own and inherited (3.1.18),
            // unless an impl method with the same signature shadows them.
            for (const requirement of this.implRequirementMethods(type)) {
                if (requirement.node && !this.isInterfaceMethodShadowedByImpl(requirement, type.methods)) {
                    nodes.push(requirement.node);
                }
            }
            
            return nodes;
        }

        // Struct fields (including join types that resolve to structs)
        const structType = this.services.typing.TypeUtils.asStructType(type);
        if (structType) {
            nodes.push(...structType.fields.map(e => e.node));
            // Also include prototype methods for autocompletion.
            // Use protoLookupDecl (the declared alias) so `prototype Z` methods appear
            // for `z: Z` but NOT for `v: Vec2` even if `type Z = Vec2`.
            if (protoLookupDecl) {
                const proto = this.getStructPrototypeMethods(protoLookupDecl);
                if (proto) {
                    nodes.push(...proto.node.methods);
                }
            }
        }

        if (isMetaVariantType(type)) {
            const variantNode = type.baseVariant.node;
            if (variantNode && ast.isVariantType(variantNode)) {
                nodes.push(...variantNode.constructors);
            }
        }

        // Interface methods (including join types that resolve to interfaces)
        const interfaceType = this.services.typing.TypeUtils.asInterfaceType(type);
        if (interfaceType) {
            // The shared collector stops cyclic inheritance at declaration identity;
            // the declaration validator reports that invalid graph separately.
            nodes.push(...this.typeUtils.collectInterfaceRequirementSources(interfaceType)
                .flatMap(source => source.method.node ? [source.method.node] : []));
        }

        // Prototype methods (for direct prototype access, though usually accessed via array/coroutine)
        if (isPrototypeType(type)) {
            if (type.node && ast.isBuiltinDefinition(type.node)) {
                nodes.push(...type.node.symbols);
            }
        }

        if (isVariantConstructorType(type)) {
            nodes.push(...(type.parentConstructor?.params ?? []));
        }

        return nodes;
    }

    /** A result annotation of a function type, an interface method or another declaration without a body (2.5.1, 3.1.16). */

    /**
     * Main type computation dispatcher.
     * Routes to appropriate type inference method based on AST node type.
     */
    private computeType(node: AstNode): TypeDescription {
        // DataType nodes (explicit type annotations)
        if (ast.isArrayType(node)) return this.inferArrayType(node);
        if (ast.isNullableType(node)) return this.inferNullableType(node);
        if (ast.isConstType(node)) return node.baseType ? this.typeFactory.createConstType(this.getType(node.baseType), node) : this.inferConstResult(node);
        if (ast.isUnionType(node)) return this.inferUnionType(node);
        if (ast.isJoinType(node)) return this.inferJoinType(node);
        // Tuple types are represented directly in grammar, not as separate AST nodes
        if (ast.isTupleType(node)) return this.inferTupleTypeFromDataType(node);
        if (ast.isTypeGuard(node)) return this.inferTypeGuard(node);
        if (ast.isPrimitiveType(node)) return this.typeFactory.createPrimitiveTypeFromAST(node);
        if (ast.isStructType(node)) return this.inferStructType(node);
        if (ast.isVariantType(node)) return this.inferVariantType(node);
        if (ast.isEnumType(node)) return this.inferEnumType(node);
        if (ast.isStringEnumType(node)) return this.inferStringEnumType(node);
        if (ast.isOpaqueType(node)) return this.inferOpaqueType(node);
        if (ast.isInterfaceType(node)) return this.inferInterfaceType(node);
        if (ast.isClassType(node)) return this.inferClassType(node);
        if (ast.isImplementationType(node)) return this.inferImplementationType(node);
        if (ast.isStructPrototypeDeclaration(node)) return this.inferStructPrototypeDeclaration(node);
        if (ast.isSelfType(node)) return this.inferSelfType(node);
        if (ast.isFunctionType(node)) return this.inferFunctionType(node);
        if (ast.isCoroutineType(node)) return this.inferCoroutineType(node);
        if (ast.isProcessType(node)) return this.typeFactory.createProcessType(this.getType(node.valueType), node);
        if (ast.isSharedType(node)) return this.typeFactory.createProcessType(this.getType(node.valueType), node, true);
        if (ast.isChannelType(node)) return this.typeFactory.createChannelType(this.getType(node.elementType), node);
        if (ast.isSenderType(node)) return this.typeFactory.createSenderType(this.getType(node.elementType), node);
        if (ast.isReceiverType(node)) return this.typeFactory.createReceiverType(this.getType(node.elementType), node);
        if (ast.isInboxType(node)) return this.typeFactory.createReceiverType(this.getType(node.elementType), node, true);
        if (ast.isReferenceType(node)) return this.inferReferenceType(node);

        // Declarations
        if (ast.isTypeDeclaration(node)) return this.getType(node.definition);
        if (ast.isFunctionDeclaration(node)) return this.inferFunctionDeclaration(node);
        if (ast.isVariableDeclaration(node)) return this.inferVariableDeclaration(node);
        if (ast.isClassAttributeDecl(node)) {
            // If there's an explicit type annotation, use it
            if (node.type) {
                return this.getType(node.type);
            }
            
            return this.inferAttributeFromInitializer(node);
        }
        if (ast.isImplementationAttributeDecl(node)) return this.getType(node.type);
        if (ast.isFunctionParameter(node)) {
            if (ast.isRestGroup(node.$container) && node.type) {
                return this.typeFactory.createArrayType(this.getType(node.type), node);
            }
            // If parameter has explicit type annotation, use it
            if (node.type) {
                return this.getType(node.type);
            }

            // If parameter has a default value, infer type from it
            if (node.defaultValue) {
                return this.inferExpression(node.defaultValue);
            }

            // Otherwise, try to infer from context (lambda passed to function expecting specific function type)
            const expectedType = this.getExpectedType(node);
            if (expectedType) {
                return expectedType;
            }

            // If we can't infer type from context, return error; a lambda passed to a call
            // whose overload is not resolved has no context, and the call's error says why.
            const lambda = node.$container?.$container;
            return this.typeFactory.createErrorType(
                `Parameter '${node.name ?? '<unnamed>'}' requires type annotation or must be in a context where type can be inferred`,
                ast.isLambdaExpression(lambda) && this.isArgumentOfUnresolvedOverload(lambda) ? REPORTED_BY_VALIDATOR_CAUSE : { code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER },
                node
            );
        }
        if (ast.isGenericType(node)) return this.inferGenericType(node);
        if (ast.isNamespaceDecl(node)) return this.typeFactory.createNamespaceType(node.name, node, node);
        if (ast.isExternFFIDecl(node)) return this.inferFFIDecl(node);

        // Class/Interface members
        if (ast.isClassMethod(node)) return this.inferClassMethod(node);
        if (ast.isMethodHeader(node)) return this.inferMethodHeaderAsType(node);

        // Expressions
        if (ast.isExpression(node)) return this.computeExpressionType(node);

        // Enum and Variant members
        if (ast.isEnumCase(node)) {
            const enumType = AstUtils.getContainerOfType(node, ast.isEnumType);
            return enumType ? this.getType(enumType) : this.typeFactory.createErrorType('Enum case outside enum', undefined, node);
        }
        if (ast.isVariantConstructor(node)) {
            const variantType = AstUtils.getContainerOfType(node, ast.isVariantType);
            if (!variantType) {
                return this.typeFactory.createErrorType('Variant constructor outside variant', undefined, node);
            }

            // Get the variant's type declaration to create a proper reference
            const variantDecl = AstUtils.getContainerOfType(variantType, ast.isTypeDeclaration);
            if (!variantDecl) {
                return this.typeFactory.createErrorType('Variant type without declaration', undefined, node);
            }

            // Get the resolved variant type
            // We need VariantTypeDescription, not ReferenceType
            const resolvedVariant = this.getType(variantDecl.definition);
            if (!isVariantType(resolvedVariant)) {
                return this.typeFactory.createErrorType('Expected variant type', undefined, node);
            }

            // Create a VariantConstructorType as the return type
            const constructorReturnType = this.typeFactory.createVariantConstructorType(
                resolvedVariant,
                node.name,
                node,
                [], // Generic args will be inferred during function call
                node,
                variantDecl  // Pass the declaration for display purposes
            );

            // Create a function type for the constructor
            // The parameters come from the constructor definition (node.params)
            const params = node.params.map((p: ast.VariantConstructorField) =>
                this.typeFactory.createFunctionParameterType(p.name, this.getType(p.type))
            );

            return this.typeFactory.createFunctionType(
                params,
                constructorReturnType,
                'fn',
                [], // Generic parameters handled specially for variant constructors
                node
            );
        }

        // Built-in prototypes
        if (ast.isBuiltinDefinition(node)) return this.inferBuiltinDefinition(node);

        // Built-in symbols
        if (ast.isBuiltinSymbolID(node)) return this.getType(node.type);
        if (ast.isBuiltinSymbolFn(node)) {
            const params = node.args.map(arg => this.typeFactory.createFunctionParameterType(
                arg.name ?? '',
                this.getType(arg.type),
                arg.isMut
            ));
            // Array and concurrency prototypes bind T to the receiver. A string has no
            // element type, so its method type parameters must be inferred at the call.
            const generics = node.$container.name === 'string'
                ? node.genericParameters.map(g => this.inferGenericType(g)).filter(isGenericType) : [];
            return this.typeFactory.createFunctionType(params, this.getType(node.returnType), 'fn', generics, node);
        }
        if (ast.isDestructuringElement(node)) return this.inferDestructuringElement(node);
        if (ast.isVariantConstructorField(node)) return this.inferVariantConstructorField(node);
        if (ast.isStructFieldKeyValuePair(node)) return this.inferStructFieldKeyValuePair(node);
        if (ast.isStructField(node)) return this.inferStructField(node);
        if (ast.isFFIMethodHeader(node)) return this.inferFFIMethodHeader(node);
        if (ast.isIteratorVar(node)) return this.inferIteratorVar(node);
        if (ast.isWhenBinder(node)) return this.inferWhenBinder(node);
        if (ast.isSelectRecvVar(node)) return this.inferSelectRecvVar(node);
        if (ast.isVariablePattern(node)) return this.inferVariablePattern(node);
        if (ast.isStructPatternField(node)) return this.inferStructPatternFieldBinding(node);

        return this.typeFactory.createErrorType(`Cannot infer type for ${node.$type}`, undefined, node);
    }

    // ========================================================================
    // DataType Inference
    // ========================================================================

    private inferArrayType(node: ast.ArrayType): TypeDescription {
        const elementType = this.getType(node.arrayOf);
        return this.typeFactory.createArrayType(elementType, node);
    }

    private inferNullableType(node: ast.NullableType): TypeDescription {
        const baseType = this.getType(node.baseType);
        return this.typeFactory.createNullableType(baseType, node);
    }

    private inferUnionType(node: ast.UnionType): TypeDescription {
        const left = this.getType(node.left);
        const right = this.getType(node.right);

        // Named string unions compose into another finite string set, not an
        // arbitrary union. Resolve aliases before applying membership/subset rules.
        const stringLeft = this.typeUtils.resolveDeepIfReference(left);
        const stringRight = this.typeUtils.resolveDeepIfReference(right);
        if (isStringEnumType(stringLeft) && isStringEnumType(stringRight)) {
            return this.typeFactory.createStringEnumType(
                [...new Set([...stringLeft.values, ...stringRight.values])], node);
        }

        // Flatten nested unions
        const types: TypeDescription[] = [];
        if (isUnionType(left)) {
            types.push(...left.types);
        } else {
            types.push(left);
        }
        if (isUnionType(right)) {
            types.push(...right.types);
        } else {
            types.push(right);
        }

        return this.typeUtils.simplifyType(this.typeFactory.createUnionType(types, node));
    }

    private inferJoinType(node: ast.JoinType): TypeDescription {
        const left = this.getType(node.left);
        const right = this.getType(node.right);

        // Flatten nested joins (intersections)
        const types: TypeDescription[] = [];
        if (isJoinType(left)) {
            types.push(...left.types);
        } else {
            types.push(left);
        }
        if (isJoinType(right)) {
            types.push(...right.types);
        } else {
            types.push(right);
        }

        return this.typeUtils.simplifyType(this.typeFactory.createJoinType(types, node));
    }

    private inferTupleTypeFromDataType(node: ast.TupleType): TypeDescription {
        // Tuple types have a 'types' property with array of DataType
        const elementTypes = node.types.map(t => this.getType(t));
        return this.typeFactory.createTupleType(elementTypes, node);
    }

    private inferTypeGuard(node: ast.TypeGuard): TypeDescription {
        // TypeGuard: param=[FunctionParameter:ID] 'is' type=DataType<false>
        const paramRef = node.param?.ref;
        if (!paramRef) {
            // the linker reports the unresolved name
            return this.typeFactory.createErrorType('Unresolved type guard parameter reference', REPORTED_BY_VALIDATOR_CAUSE, node);
        }

        const parameterName = paramRef.name;

        // Get the parameter index from the AST
        // The parameter should have a $containerIndex property that gives its position
        const parameterIndex = paramRef.$containerIndex ?? -1;

        if (parameterIndex === -1) {
            return this.typeFactory.createErrorType('Could not determine parameter index for type guard', undefined, node);
        }

        const guardedType = this.getType(node.type);

        if (!parameterName) {
            return this.typeFactory.createErrorType("Cannot guard parameter without a name");
        }

        return this.typeFactory.createTypeGuardType(parameterName, parameterIndex, guardedType, node);
    }

    private inferStructType(node: ast.StructType): TypeDescription {
        const fields = node.fields.map(f => this.typeFactory.createStructField(
            f.name,
            this.getType(f.type),
            f
        ));
        return this.typeFactory.createStructType(fields, !node.name, node);
    }

    private inferVariantType(node: ast.VariantType): TypeDescription {
        const constructors = node.constructors.map(c => this.typeFactory.createVariantConstructor(
            c.name,
            c.params?.map(p => this.typeFactory.createStructField(p.name, this.getType(p.type), p)) ?? []
        ));
        return this.typeFactory.createVariantType(constructors, node);
    }

    private inferEnumType(node: ast.EnumType): TypeDescription {
        const cases = node.cases.map(c => this.typeFactory.createEnumCase(
            c.name,
            c.init ? this.evalEnumCaseValue(c) : undefined
        ));

        return this.typeFactory.createEnumType(cases, this.enumBackingType(node), node);
    }

    /**
     * The backing type an enum declares (3.1.13): `int`, `uint` or `byte`, written or named
     * through aliases, a generic alias with its arguments too (`Id<byte>`). Undefined when the
     * enum declares none or names anything else.
     */
    enumBackingType(node: ast.EnumType): IntegerTypeDescription | undefined {
        const written = node.encoding;
        if (!written) return undefined;
        if (this.resolvingEnumBacking.has(node)) { this.cycleCuts++; return undefined; }
        if (!ast.isPrimitiveType(written) && !ast.isReferenceType(written)) return undefined;
        this.resolvingEnumBacking.add(node);
        try {
            let type = this.getType(written);
            for (let depth = 0; depth < 32 && isReferenceType(type); depth++) {
                const next = this.resolveReference(type);
                if (next === type) break;
                type = next;
            }
            return isIntegerType(type) ? this.typeFactory.createIntegerTypeFromString(type.kind, node) : undefined;
        } finally {
            this.resolvingEnumBacking.delete(node);
        }
    }

    private readonly resolvingEnumBacking = new Set<ast.EnumType>();

    private inferOpaqueType(node: ast.OpaqueType): TypeDescription {
        // Get the name from the parent TypeDeclaration
        const typeDecl = node.$container;
        const name = ast.isTypeDeclaration(typeDecl) ? typeDecl.name : '<anonymous opaque>';
        return this.typeFactory.createOpaqueType(name, node.isPtr === true, node);
    }

    private evalEnumCaseValue(node: ast.EnumCase): number | undefined {
        const value = node.init ? this.evalIntegerLiteral(node.init) : undefined;
        return value !== undefined && node.negative ? -value : value;
    }

    private evalIntegerLiteral(node: ast.IntegerLiteral): number | undefined {
        // Simple integer literal evaluation
        // In a full implementation, this would handle all integer formats
        try {
            if (ast.isDecimalIntegerLiteral(node)) {
                return parseInt(node.value.replace(/[iu]$/, ''), 10);
            }
            if (ast.isHexadecimalIntegerLiteral(node)) {
                return parseInt(node.value.replace(/^0x|[iu]$/g, ''), 16);
            }
            if (ast.isBinaryIntegerLiteral(node)) {
                return parseInt(node.value.replace(/^0b|[iu]$/g, ''), 2);
            }
            if (ast.isOctalIntegerLiteral(node)) {
                return parseInt(node.value.replace(/^0o|[iu]$/g, ''), 8);
            }
        } catch {
            return undefined;
        }
        return undefined;
    }

    private inferStringEnumType(node: ast.StringEnumType): TypeDescription {
        // Langium parser already strips quotes from STRING terminals, use values directly
        return this.typeFactory.createStringEnumType(node.cases, node);
    }

    private inferInterfaceType(node: ast.InterfaceType): TypeDescription {
        const methods = node.methods.map(m => this.inferMethodHeader(m));
        const superTypes = node.superTypes?.map(t => this.getType(t)) ?? [];
        return this.typeFactory.createInterfaceType(methods, superTypes, node);
    }

    private inferClassType(node: ast.ClassType): TypeDescription {
        // Check if we're already inferring this class (to handle methods that reference `this`)
        if (this.inferringClasses.has(node)) {
            // Return a partial class type with attributes and stub methods
            // This allows `this` expressions to get the class type without infinite recursion
            // Stub methods have void return types to break cycles
            const attributes = node.attributes?.map(attrDecl =>
                this.classAttribute(attrDecl)
            ) ?? [];

            // Create stub methods to allow method-to-method calls during inference: a method's
            // declared or inferred result; a method whose own body is being inferred has no type yet.
            const stubMethods = node.methods?.map(m => {
                const methodHeader = m.method;
                const genericParams = ((methodHeader?.genericParameters ?? [])?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
                const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    this.getType(arg.type),
                    arg.isMut,
                    !!arg.defaultValue
                )) ?? [];

                const returnType = methodHeader.header?.returnType
                    ? this.getType(methodHeader.header.returnType)
                    : this.stubMethodResult(m, this.inferringMethods);

                return {
                    names: methodHeader.names,
                    parameters: params,
                    returnType: returnType,
                    node: methodHeader,
                    genericParameters: genericParams,
                    isStatic: m.isStatic ?? false,
                    isOverride: m.isOverride ?? false,
                    isLocal: m.isLocal ?? false,
                    isPure: !m.isStatic && !methodHeader.isMut
                };
            }) ?? [];

            const superTypes = node.superTypes?.map(t => this.getType(t)) ?? [];
            const implementations = node.implementations?.map(impl => this.getType(impl.type)) ?? [];

            // Return class with stub methods to break recursion
            // Note: During recursion, we don't filter shadowed impl methods for simplicity
            return this.typeFactory.createClassType(attributes, stubMethods, superTypes, implementations, node);
        }

        // Mark this class as being inferred
        this.inferringClasses.add(node);

        try {
            // node.attributes is directly an Array<ClassAttributeDecl>
            const attributes = node.attributes?.map(attrDecl =>
                this.classAttribute(attrDecl)
            ) ?? [];

            // Infer class-defined methods (these can override impl methods)
            const methods = node.methods?.filter(m => m.method).map(m => {
                const methodHeader = m.method;
                const genericParams = ((methodHeader?.genericParameters ?? []).map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
                const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    this.getType(arg.type),
                    arg.isMut,
                    !!arg.defaultValue
                )) ?? [];

                // Check if we're already inferring this method (cycle detection)
                // This prevents infinite recursion when method body accesses class members
                if (this.inferringMethods.has(m)) {
                    // Return a placeholder method with void return type to break the cycle
                    // The actual return type will be inferred later if needed
                    return {
                        names: methodHeader.names,
                        parameters: params,
                        returnType: this.typeFactory.createVoidType(m),
                        node: methodHeader,
                        genericParameters: genericParams,
                        isStatic: m.isStatic ?? false,
                        isOverride: m.isOverride ?? false,
                        isLocal: m.isLocal ?? false,
                        isPure: !m.isStatic && !methodHeader.isMut
                    };
                }

                // Mark this method as being inferred
                this.inferringMethods.set(m, node);

                try {
                    // Infer return type - check if explicit, otherwise infer from body/expression
                    let returnType: TypeDescription;
                    if (methodHeader.header?.returnType) {
                        // Explicit return type provided
                        returnType = this.getType(methodHeader.header.returnType);
                    } else {
                        // Infer return type from method body or expression
                        if (m.expr) {
                            // Expression-body method: fn foo() = expr
                            returnType = this.getType(m.expr);
                        } else if (m.body) {
                            // Block-body method: fn foo() { ... }
                            returnType = this.inferReturnTypeFromBody(m.body);
                        } else {
                            // No body or expression (abstract method or interface method)
                            returnType = this.typeFactory.createVoidType(m);
                        }
                    }

                    return {
                        names: methodHeader.names,
                        parameters: params,
                        returnType: returnType,
                        node: methodHeader,
                        genericParameters: genericParams,
                        isStatic: m.isStatic ?? false,
                        isOverride: m.isOverride ?? false,
                        isLocal: m.isLocal ?? false,
                        isPure: !m.isStatic && !methodHeader.isMut
                    };
                } finally {
                    // Always remove from the set, even if inference fails
                    this.inferringMethods.delete(m);
                }
            }) ?? [];

            const superTypes = node.superTypes?.map(t => this.getType(t)) ?? [];
            const implementations = node.implementations?.map(impl => this.getType(impl.type)) ?? [];

            // Note: We don't add impl methods to the class type here because they're accessed
            // separately through the implementations array. The type utils and other code
            // that needs all methods (including impl) should iterate through implementations.
            return this.typeFactory.createClassType(attributes, methods, superTypes, implementations, node);
        } finally {
            // Always remove from the set, even if inference fails
            this.inferringClasses.delete(node);
        }
    }

    /**
     * An attribute of a class type. Without an annotation its type is the type of its
     * initializer (3.1.17), computed when it is read: the initializer may name the class.
     */
    private classAttribute(node: ast.ClassAttributeDecl): AttributeType {
        const isStatic = node.isStatic ?? false, isConst = node.isConst ?? false, isLocal = node.isLocal ?? false;
        if (node.type) return this.typeFactory.createAttributeType(node.name, this.getType(node.type), isStatic, isConst, isLocal);
        return this.typeFactory.createInferredAttributeType(node.name, () => this.getType(node), isStatic, isConst, isLocal, () => this.settledAttributeType(node));
    }

    /** Attributes whose initializer is being typed. */
    private readonly inferringAttributes = new Set<ast.ClassAttributeDecl>();
    /** Attributes whose initializer needs the attribute's own type, so gives it none (3.1.17). */
    private selfTypedAttributes = new WeakSet<ast.ClassAttributeDecl>();
    /** How many times a type asked while it was being inferred got a placeholder. */
    private recursionCuts = 0;

    private recursionPlaceholder(node: AstNode): TypeDescription {
        return this.cut(() => {
            this.recursionCuts++;
            return this.typeFactory.createErrorType('__recursion_placeholder__', undefined, node);
        });
    }

    private inferAttributeFromInitializer(node: ast.ClassAttributeDecl): TypeDescription {
        if (!node.initializer) {
            return this.typeFactory.createErrorType(`Attribute '${node.name}' has no type annotation or initializer`, UNTYPED_FIELD_CAUSE, node);
        }
        if (this.inferringAttributes.has(node)) {
            this.selfTypedAttributes.add(node);
            return this.recursionPlaceholder(node);
        }
        this.inferringAttributes.add(node);
        const cuts = this.recursionCuts;
        try {
            const type = this.typeUtils.settleLiteral(this.inferExpression(node.initializer));
            if (this.recursionCuts !== cuts && this.hasErrorInside(type)) this.selfTypedAttributes.add(node);
            return this.selfTypedAttributes.has(node)
                ? this.typeFactory.createErrorType(`Attribute '${node.name}' reads itself in its initializer`, UNTYPED_FIELD_CAUSE, node)
                : type;
        } finally {
            this.inferringAttributes.delete(node);
        }
    }

    private hasErrorInside(type: TypeDescription, depth = 0): boolean {
        if (isErrorType(type)) return true;
        if (depth > 8) return false;
        if (isArrayType(type)) return this.hasErrorInside(type.elementType, depth + 1);
        if (isNullableType(type) || isConstType(type)) return this.hasErrorInside(type.baseType, depth + 1);
        if (isTupleType(type)) return type.elementTypes.some(t => this.hasErrorInside(t, depth + 1));
        if (isStructType(type)) return type.fields.some(f => this.hasErrorInside(f.type, depth + 1));
        if (isFunctionType(type)) return this.hasErrorInside(type.returnType, depth + 1) || type.parameters.some(p => this.hasErrorInside(p.type, depth + 1));
        return false;
    }

    /** Whether the initializer of an attribute without an annotation reads the attribute, so gives it no type (3.1.17). */
    attributeReadsItself(node: ast.ClassAttributeDecl): boolean {
        if (node.type || !node.initializer) return false;
        this.getType(node);
        return this.selfTypedAttributes.has(node);
    }

    /** The type of an inferred attribute for display: none while its initializer is being typed. */
    private settledAttributeType(node: ast.ClassAttributeDecl): TypeDescription | undefined {
        return this.inferringAttributes.has(node) ? undefined : this.getType(node);
    }

    /**
     * The result a stub of `method` carries while its class or implementation is being
     * inferred: the result its own body infers (a call made from another body takes it),
     * or the recursion placeholder while that body is itself being inferred.
     */
    private stubMethodResult(method: ast.ClassMethod, inferring: ReadonlyMap<ast.ClassMethod, AstNode>): TypeDescription {
        if (inferring.has(method)) return this.recursionPlaceholder(method);
        const type = this.getType(method);
        return isFunctionType(type) ? type.returnType : this.typeFactory.createVoidType(method);
    }

    private inferImplementationType(node: ast.ImplementationType): TypeDescription {
        // Check if we're already inferring this implementation type (to handle methods that reference `this`)
        if (this.inferringImplementations.has(node)) {
            // Return a partial implementation type with attributes and stub methods
            // This allows `this` expressions to get the impl type without infinite recursion
            // Stub methods have void return types to break cycles
            const attributes = node.attributes?.map(attrDecl =>
                this.typeFactory.createAttributeType(
                    attrDecl.name,
                    this.getType(attrDecl),
                    attrDecl.isStatic ?? false,
                    attrDecl.isConst ?? false,
                    false
                )
            ) ?? [];

            // Create stub methods to allow method-to-method calls during inference: a method's
            // declared or inferred result; a method whose own body is being inferred has no type yet.
            const stubMethods = node.methods?.map(m => {
                const methodHeader = m.method;
                const genericParams = (methodHeader.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
                const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    this.getType(arg.type),
                    arg.isMut,
                    !!arg.defaultValue
                )) ?? [];

                const returnType = methodHeader.header?.returnType
                    ? this.getType(methodHeader.header.returnType)
                    : this.stubMethodResult(m, this.inferringImplMethods);

                return {
                    names: methodHeader.names,
                    parameters: params,
                    returnType: returnType,
                    node: methodHeader,
                    genericParameters: genericParams,
                    isStatic: m.isStatic ?? false,
                    isOverride: false,
                    isLocal: false,
                    isPure: !m.isStatic && !methodHeader.isMut
                };
            }) ?? [];

            const targetTypes = node.superTypes ? node.superTypes.map(st => this.getType(st)) : [];

            // Return impl type with stub methods to break recursion
            return this.typeFactory.createImplementationType(attributes, stubMethods, targetTypes, node);
        }

        // Mark this implementation type as being inferred
        this.inferringImplementations.add(node);

        try {
            const attributes = node.attributes?.map(attrDecl =>
                this.typeFactory.createAttributeType(
                    attrDecl.name,
                    this.getType(attrDecl),
                    attrDecl.isStatic ?? false,
                    attrDecl.isConst ?? false,
                    false
                )
            ) ?? [];

            // Infer impl methods (with body/expression inference support)
            const methods = node.methods?.filter(m => m.method).map(m => {
                const methodHeader = m.method;
                const genericParams = (methodHeader.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
                const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    this.getType(arg.type),
                    arg.isMut,
                    !!arg.defaultValue
                )) ?? [];

                // Check if we're already inferring this method (cycle detection)
                // This prevents infinite recursion when method body accesses impl members
                if (this.inferringImplMethods.has(m)) {
                    // Return a placeholder method with void return type to break the cycle
                    // The actual return type will be inferred later if needed
                    return {
                        names: methodHeader.names,
                        parameters: params,
                        returnType: this.typeFactory.createVoidType(m),
                        node: methodHeader,
                        genericParameters: genericParams,
                        isStatic: m.isStatic ?? false,
                        isOverride: false,
                        isLocal: false,
                        isPure: !m.isStatic && !methodHeader.isMut
                    };
                }

                // Mark this method as being inferred
                this.inferringImplMethods.set(m, node);

                try {
                    // Infer return type - check if explicit, otherwise infer from body/expression
                    let returnType: TypeDescription;
                    if (methodHeader.header?.returnType) {
                        // Explicit return type provided
                        returnType = this.getType(methodHeader.header.returnType);
                    } else {
                        // Infer return type from method body or expression
                        if (m.expr) {
                            // Expression-body method: fn foo() = expr
                            returnType = this.getType(m.expr);
                        } else if (m.body) {
                            // Block-body method: fn foo() { ... }
                            returnType = this.inferReturnTypeFromBody(m.body);
                        } else {
                            // No body or expression (should not happen in impl, but handle it)
                            returnType = this.typeFactory.createVoidType(m);
                        }
                    }

                    return {
                        names: methodHeader.names,
                        parameters: params,
                        returnType: returnType,
                        node: methodHeader,
                        genericParameters: genericParams,
                        isStatic: m.isStatic ?? false,
                        isOverride: false,
                        isLocal: false,
                        isPure: !m.isStatic && !methodHeader.isMut
                    };
                } finally {
                    // Always remove from the set, even if inference fails
                    this.inferringImplMethods.delete(m);
                }
            }) ?? [];

            const targetTypes = node.superTypes ? node.superTypes.map(st => this.getType(st)) : [];

            return this.typeFactory.createImplementationType(attributes, methods, targetTypes, node);
        } finally {
            // Always remove from the set, even if inference fails
            this.inferringImplementations.delete(node);
        }
    }

    /**
     * Infers a struct prototype declaration, registering its methods for later lookup
     * during member access and operator resolution.
     */
    private inferStructPrototypeDeclaration(node: ast.StructPrototypeDeclaration): TypeDescription {
        const targetDecl = node.target?.ref;
        if (!targetDecl || !ast.isTypeDeclaration(targetDecl)) {
            // an unresolved target is reported by the linker
            if (targetDecl) this.recordTypeError(node, 'Invalid prototype target');
            return this.typeFactory.createVoidType(node);
        }

        const definition = targetDecl.definition;

        // Validate that the prototype target resolves to a struct type.
        // The target may be a direct struct (type Vec2 = struct { ... })
        // or a type alias (type Z = Vec2, type Pt = Point).
        // Prototypes are bound to the TypeDeclaration reference, NOT the underlying struct —
        // `prototype Point` and `prototype POINT` (where `type POINT = Point`) are independent.
        const isStructBased = (() => {
            if (ast.isStructType(definition)) return true;
            const resolved = this.typeUtils.resolveDeepIfReference(this.getType(definition));
            return isStructType(resolved);
        })();

        if (!isStructBased) {
            const msg = `Prototype target '${targetDecl.name}' is not a struct type`;
            this.recordTypeError(node, msg, ErrorCode.TC_PROTOTYPE_NOT_A_STRUCT);
            return this.typeFactory.createVoidType(node);
        }

        const docUri = documentOf(node).uri.toString();

        // Re-entrant call guard: if we're already inferring this exact prototype node,
        // return early to prevent infinite recursion. This happens when method return-type
        // resolution triggers getType(protoDecl) before the first inference call finishes.
        // (DocumentCache does not prevent re-entrant factory calls.)
        if (this.inferringPrototypes.has(node)) {
            return this.typeFactory.createVoidType(node);
        }

        // NOTE: Duplicate prototype detection is handled by the validator
        // (checkStructPrototypeDeclaration), NOT here. This method may be called multiple
        // times for the same node when Langium's WorkspaceCache invalidates the typeCache
        // between validation passes. In that case we simply overwrite the registry entry.

        // Mark as in-progress BEFORE registering the placeholder so any re-entrant call
        // hits the guard above rather than proceeding with a second registration.
        this.inferringPrototypes.add(node);

        // Register a placeholder BEFORE processing methods so that any re-entrant
        // getStructPrototypeMethods call on the same TypeDeclaration finds the (empty) entry
        // rather than triggering inference again.
        if (!this.structPrototypeByUri.has(docUri)) {
            this.structPrototypeByUri.set(docUri, new Map());
        }
        const methods: MethodType[] = [];
        this.structPrototypeByUri.get(docUri)!.set(targetDecl, { methods, node });

        const seenNames = new Set<string>();

        try {
            for (const classMethod of node.methods) {
                const methodHeader = classMethod.method;
                if (!methodHeader) continue;

                if (classMethod.isStatic) {
                    this.recordTypeError(classMethod, 'Static methods are not allowed in struct prototypes', ErrorCode.TC_PROTOTYPE_STATIC_METHOD);
                    continue;
                }
                if (classMethod.isOverride) {
                    this.recordTypeError(classMethod, 'Override methods are not allowed in struct prototypes', ErrorCode.TC_PROTOTYPE_OVERRIDE);
                    continue;
                }

                // No overloading in a prototype, operators included (2.8.2).
                for (const name of methodHeader.names) {
                    if (seenNames.has(name)) {
                        this.recordTypeError(classMethod, `Duplicate method '${name}' in prototype for '${targetDecl.name}'`, ErrorCode.TC_PROTOTYPE_DUPLICATE_METHOD);
                    }
                    seenNames.add(name);
                }

                const genericParams = (methodHeader.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
                const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    arg.type ? this.getType(arg.type) : this.getType(arg.defaultValue),
                    arg.isMut,
                    !!arg.defaultValue
                )) ?? [];

                let returnType: TypeDescription;
                if (methodHeader.header?.returnType) {
                    returnType = this.getType(methodHeader.header.returnType);
                } else if (classMethod.expr) {
                    returnType = this.getType(classMethod.expr);
                } else if (classMethod.body) {
                    returnType = this.inferReturnTypeFromBody(classMethod.body);
                } else {
                    returnType = this.typeFactory.createVoidType(classMethod);
                }

                methods.push({
                    names: methodHeader.names,
                    parameters: params,
                    returnType,
                    node: methodHeader,
                    genericParameters: genericParams,
                    isStatic: false,
                    isOverride: false,
                    isLocal: classMethod.isLocal ?? false,
                    isPure: !classMethod.isStatic && !methodHeader.isMut
                });
            }
        } finally {
            // Always remove from the in-progress set, even if inference throws.
            this.inferringPrototypes.delete(node);
        }

        // methods array is already stored by reference in the registry placeholder above.
        // No need to re-register; the array was mutated in-place during the loop.
        return this.typeFactory.createVoidType(node);
    }

    /**
     * Looks up prototype methods for a named struct type by its TypeDeclaration.
     * Prototypes are unique per TypeDeclaration reference — `prototype Point` and
     * `prototype POINT` (where `type POINT = Point`) are completely independent.
     *
     * Lazily triggers inference if the prototype hasn't been processed yet.
     *
     * @param typeDecl The TypeDeclaration whose prototype to look up
     * @returns Prototype info (methods + AST node), or undefined if none registered
     */
    public getStructPrototypeMethods(typeDecl: ast.TypeDeclaration): { methods: MethodType[], node: ast.StructPrototypeDeclaration } | undefined {
        const document = documentOf(typeDecl);
        const uriStr = document.uri.toString();

        // Check if already in registry
        const uriMap = this.structPrototypeByUri.get(uriStr);
        if (uriMap?.has(typeDecl)) {
            return uriMap.get(typeDecl);
        }

        // Not yet computed — find and trigger inference of the StructPrototypeDeclaration
        // that targets this exact TypeDeclaration. Search the full document AST
        // so namespace-scoped prototypes (e.g., namespace Geo { prototype Rect }) are found.
        const moduleRoot = document.parseResult?.value;
        if (!moduleRoot || !ast.isModule(moduleRoot)) return undefined;

        const findPrototype = (definitions: AstNode[]): ast.StructPrototypeDeclaration | undefined => {
            for (const def of definitions) {
                if (ast.isStructPrototypeDeclaration(def) && def.target?.ref === typeDecl) {
                    return def;
                }
                if (ast.isNamespaceDecl(def)) {
                    const found = findPrototype(def.definitions);
                    if (found) return found;
                }
            }
            return undefined;
        };

        const protoDecl = findPrototype(moduleRoot.definitions);
        if (protoDecl) {
            this.getType(protoDecl); // triggers inferStructPrototypeDeclaration, populates registry
        }

        return this.structPrototypeByUri.get(uriStr)?.get(typeDecl);
    }

    private inferMethodHeader(node: ast.MethodHeader): MethodType {
        const genericParams = (node.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
        const params = node.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
            arg.name ?? '',
            arg.type ? this.getType(arg.type) : this.getType(arg.defaultValue),
            arg.isMut,
            !!arg.defaultValue
        )) ?? [];
        const returnType = node.header?.returnType
            ? this.getType(node.header.returnType)
            : this.typeFactory.createVoidType(node);

        return this.typeFactory.createMethodType(
            node.names,
            params,
            returnType,
            node,
            genericParams,
            false,
            false,
            false,
            !node.isStatic && !node.isMut
        );
    }

    /**
     * Infers the type of a class method with body/expression inference support.
     *
     * Similar to function declaration inference, but for class methods.
     * If the method has an explicit return type annotation, use it.
     * Otherwise, infer from the method body or expression.
     */
    private inferClassMethod(node: ast.ClassMethod): TypeDescription {
        const methodHeader = node.method;
        const genericParams = (methodHeader.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
        const params = methodHeader.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
            arg.name ?? '',
            arg.type ? this.getType(arg.type) : this.getType(arg.defaultValue),
            arg.isMut,
            !!arg.defaultValue
        )) ?? [];

        // Check if we're already inferring this method (cycle detection)
        // This prevents infinite recursion when method body accesses class or impl members
        const owner = node.$container;
        const inferring = ast.isClassType(owner) ? this.inferringMethods : ast.isImplementationType(owner) ? this.inferringImplMethods : undefined;
        if (inferring?.has(node)) {
            // A declared result is the result; an inferred one has no type yet.
            const result = methodHeader.header?.returnType
                ? this.getType(methodHeader.header.returnType)
                : this.recursionPlaceholder(node);
            return this.typeFactory.createFunctionType(params, result, 'fn', genericParams, node);
        }

        // Mark this method as being inferred
        if (ast.isClassType(owner)) this.inferringMethods.set(node, owner);
        else if (ast.isImplementationType(owner)) this.inferringImplMethods.set(node, owner);

        try {
            let returnType: TypeDescription;

            if (methodHeader.header?.returnType) {
                // Explicit return type provided
                returnType = this.getType(methodHeader.header.returnType);
            } else {
                // Infer return type from method body or expression
                // Note: Methods cannot be coroutines directly, but method headers can specify coroutine types

                if (node.expr) {
                    // Expression-body method: fn foo() = expr
                    returnType = this.getType(node.expr);
                } else if (node.body) {
                    // Block-body method: fn foo() { ... }
                    returnType = this.inferReturnTypeFromBody(node.body);
                } else {
                    // No body or expression (abstract method or interface method)
                    returnType = this.typeFactory.createVoidType(node);
                }
            }

            return this.typeFactory.createFunctionType(params, returnType, 'fn', genericParams, node);
        } finally {
            // Always remove from the set, even if inference fails
            inferring?.delete(node);
        }
    }

    /**
     * Converts a MethodHeader to a FunctionType for type display and checking.
     * This is used when hovering over a method or getting its type for other purposes.
     *
     * **IMPORTANT FIX:**
     * If the MethodHeader is part of a ClassMethod, we need to get the type from the
     * ClassMethod instead, which properly infers return types from method bodies/expressions.
     * Otherwise, direct method calls (without `this.` or `ClassName.`) would get void
     * return types instead of the inferred type.
     */
    private inferMethodHeaderAsType(node: ast.MethodHeader): TypeDescription {
        // Check if this MethodHeader is part of a ClassMethod
        // If so, get the inferred type from the ClassMethod (which includes body inference)
        if (node.$container && ast.isClassMethod(node.$container)) {
            return this.inferClassMethod(node.$container);
        }

        // Otherwise, use the MethodHeader directly (for interfaces, etc.)
        const methodType = this.inferMethodHeader(node);
        return this.typeFactory.createFunctionType(
            methodType.parameters,
            methodType.returnType,
            'fn',
            methodType.genericParameters,
            node
        );
    }

    private inferFunctionType(node: ast.FunctionType): TypeDescription {
        const params = node.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
            arg?.name ?? '_',
            this.getType(arg.type),
            arg.isMut
        )) ?? [];
        const returnType = node.header?.returnType
            ? this.getType(node.header.returnType)
            : this.typeFactory.createVoidType(node);

        return this.typeFactory.createFunctionType(params, returnType, node.fnType, [], node);
    }

    /** The function a bare `-> const` result belongs to, when it has a body to infer from. */
    constResultOwner(node: ast.ConstType): ast.FunctionDeclaration | ast.ClassMethod | ast.LambdaExpression | undefined {
        const header = node.$container;
        if (!ast.isFunctionHeader(header) || header.returnType !== node) return undefined;
        const owner = ast.isMethodHeader(header.$container) ? header.$container.$container : header.$container;
        if (!(ast.isFunctionDeclaration(owner) || ast.isClassMethod(owner) || ast.isLambdaExpression(owner))) return undefined;
        return owner.body || owner.expr ? owner : undefined;
    }

    /** `-> const` (2.5.x): the result inferred from the body, made deeply const. */
    private inferConstResult(node: ast.ConstType): TypeDescription {
        const owner = this.constResultOwner(node);
        if (!owner) {
            return this.typeFactory.createErrorType(`'-> const' alone needs a body to infer the result from`, REPORTED_BY_VALIDATOR_CAUSE, node);
        }
        if (this.inferringConstResults.has(node)) {
            return this.recursionPlaceholder(node);
        }
        this.inferringConstResults.add(node);
        try {
            const inferred = ast.isFunctionDeclaration(owner) && owner.fnType === 'cfn'
                ? this.inferYieldTypeFromBody(owner.body, owner.expr)
                : this.inferReturnTypeFromBody(owner.body, owner.expr);
            return this.typeFactory.createConstType(inferred, node);
        } finally {
            this.inferringConstResults.delete(node);
        }
    }

    private inferCoroutineType(node: ast.CoroutineType): TypeDescription {
        const params = node.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
            arg.name ?? '',
            this.getType(arg.type),
            arg.isMut
        )) ?? [];
        const yieldType = node.header?.returnType
            ? this.getType(node.header.returnType)
            : this.typeFactory.createVoidType(node);

        return this.typeFactory.createCoroutineType(params, yieldType, node);
    }

    private inferReferenceType(node: ast.ReferenceType): TypeDescription {
        const declaration: AstNode | undefined = node?.field?.ref;
        if (!declaration) {
            const bareConstructor = this.bareConstructorPatternType(node);
            if (bareConstructor) return bareConstructor;
            if (this.isUntypedParameterName(node)) {
                return this.typeFactory.createErrorType(`Parameter '${node.field?.$refText ?? ''}' has no type`, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            // a name the linker could not resolve is reported once, as an unknown type (Appendix A)
            if (node.field?.error) return this.typeFactory.createErrorType('Unresolved type reference', REPORTED_BY_VALIDATOR_CAUSE, node);
            this.recordTypeError(node, 'Unresolved type reference', ErrorCode.TC_VARIABLE_USED_BEFORE_DECLARATION);
            return this.typeFactory.createErrorType('Unresolved type reference', { code: ErrorCode.TC_VARIABLE_USED_BEFORE_DECLARATION }, node);
        }


        /** Resolve */

        // Handle references to generic type parameters (e.g., T in Array<T>)
        if (ast.isGenericType(declaration)) {
            // This is a reference to a generic type parameter
            // We already have the type computed for it, just return it
            return this.getType(declaration);
        }

        // Handle references to type declarations (e.g., Array, MyClass, etc.)
        if (ast.isTypeDeclaration(declaration)) {
            // a type declared in error is an error type wherever it is used; its declaration is reported (2.3.3)
            if (this.isDeclaredInError(declaration)) {
                return this.typeFactory.createErrorType(`Type '${declaration.name}' is declared in error`, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            let genericArgs = node.genericArgs?.map(arg => this.getType(arg)) ?? [];
            // Regular type reference (e.g., Option, Array<T>)
            return this.typeFactory.createReferenceType(declaration, genericArgs, node);
        }

        // A namespace is a qualifier (`ns.T`), never the type itself (2.2.4, 2.3)
        if (ast.isNamespaceDecl(declaration)) {
            if (ast.isReferenceType(node.$container) && node.$container.parent === node) {
                return this.typeFactory.createNamespaceType(declaration.name, declaration, node);
            }
            const message = `'${declaration.name}' is a namespace, not a type`;
            this.recordTypeError(node, message, ErrorCode.TC_VARIABLE_USED_AS_TYPE);
            return this.typeFactory.createErrorType(message, { code: ErrorCode.TC_VARIABLE_USED_AS_TYPE }, node);
        }

        // We could also reference a variant constructor directly
        if (ast.isVariantConstructor(declaration) && node.parent) {
            let baseVariant = this.resolveReference(this.inferReferenceType(node.parent));
            // an alias of the variant names the same type
            for (let depth = 0; depth < 32 && isReferenceType(baseVariant); depth++) {
                const next = this.resolveReference(baseVariant);
                if (next === baseVariant) break;
                baseVariant = next;
            }
            if (isVariantType(baseVariant)) {
                let genericArgs = node.genericArgs?.map(arg => this.getType(arg)) ?? [];
                const variantContainer = baseVariant.node?.$container;
                const typeDecl = variantContainer && ast.isTypeDeclaration(variantContainer) ? variantContainer : undefined;
                return this.typeFactory.createVariantConstructorType(baseVariant, declaration.name, declaration, genericArgs, node, typeDecl);
            }
            return this.typeFactory.createErrorType(
                `Expected variant type`,
                undefined,
                node
            );
        }

        // Handle enum case references (e.g., Response.Ok in match patterns)
        if (ast.isEnumCase(declaration)) {
            const enumType = AstUtils.getContainerOfType(declaration, ast.isEnumType);
            return enumType ? this.getType(enumType) : this.typeFactory.createErrorType('Enum case outside enum', undefined, node);
        }

        // Anything else named where a type is expected is not a type (2.3); a variable or a
        // function there is reported by the reference type's own check
        const what = ast.isExternFFIDecl(declaration) ? 'an extern declaration' : ast.isFunctionDeclaration(declaration) ? 'a function'
            : ast.isVariableDeclaration(declaration) || ast.isFunctionParameter(declaration) ? 'a variable' : `a ${declaration.$type}`;
        const message = `'${node.field?.$refText ?? ''}' is ${what}, not a type`;
        if (what === 'a variable' || what === 'a function') {
            return this.typeFactory.createErrorType(message, REPORTED_BY_VALIDATOR_CAUSE, node);
        }
        this.recordTypeError(node, message, ErrorCode.TC_VARIABLE_USED_AS_TYPE);
        return this.typeFactory.createErrorType(message, { code: ErrorCode.TC_VARIABLE_USED_AS_TYPE }, node);
    }

    /**
     * Whether the context of `node` is only a cast's target, reached through the operand's
     * literals and branches: a cast gives no context (3.4.2), so such a node takes no type and
     * selects no overload from it. The literal `[]` written as the operand itself takes its
     * type from the target; it is not such a node.
     */
    castContextOnly(node: AstNode): boolean {
        let value: AstNode = node;
        for (let depth = 0; depth < 64; depth++) {
            const parent = value.$container;
            if (!parent) return false;
            if (ast.isTypeCastExpression(parent)) return parent.left === value && value !== node;
            if (ast.isExpressionElement(parent) && ast.isArrayConstructionExpression(parent.$container)) value = parent.$container;
            else if (ast.isConditionalExpression(parent) && (parent.thens.includes(value as ast.Expression) || parent.elseExpr === value)) value = parent;
            else if (ast.isMatchCaseExpression(parent) && parent.body === value && ast.isMatchExpression(parent.$container)) value = parent.$container;
            else if (ast.isMatchExpression(parent) && parent.defaultExpr === value) value = parent;
            else if ((ast.isSelectRecvCase(parent) || ast.isSelectSendCase(parent)) && parent.body === value && ast.isSelectExpression(parent.$container)) value = parent.$container;
            else if (ast.isSelectExpression(parent) && parent.defaults.includes(value as ast.Expression)) value = parent;
            else if (ast.isBinaryExpression(parent) && parent.op === '??') value = parent;
            else if (ast.isReturnStatement(parent) && parent.expr === value) {
                const doExpr = containingDoExpression(parent);
                if (!doExpr) return false;
                value = doExpr;
            } else return false;
        }
        return false;
    }

    /** Whether a type declaration is on an alias cycle or holds itself flat (`declaredInError`), once per declaration. */
    private isDeclaredInError(decl: ast.TypeDeclaration): boolean {
        let found = this.declarationsInError.get(decl);
        if (found === undefined) {
            found = declaredInError(decl);
            this.declarationsInError.set(decl, found);
        }
        return found;
    }

    /**
     * Resolves a reference type to its actual type definition.
     * Handles generic substitution.
     *
     * Note: We don't cache at this level because different generic instantiations
     * need different resolved types, and the main typeCache handles AST node caching.
     */
    resolveReference(refType: TypeDescription): TypeDescription {
        if (!isReferenceType(refType)) {
            return refType;
        }

        // Check if already resolved in actualType property
        if (refType.actualType) {
            return refType.actualType;
        }


        // Get the actual type from the declaration
        let actualType = this.getType(refType.declaration.definition);

        // If there are generic arguments, substitute them
        if (refType.genericArgs.length > 0 && refType.declaration.genericParameters) {
            // Global monomorphization cache (primitive args only — see field doc):
            // substitute each concrete instantiation ONCE and share it, instead of
            // re-building the full substituted type tree at every occurrence.
            const argsKey = refType.genericArgs.every(a => isPrimitiveType(a))
                ? refType.genericArgs.map(a => a.toString()).join(',')
                : undefined;
            let bucket: Map<string, TypeDescription> | undefined;
            let cached: TypeDescription | undefined;
            if (argsKey !== undefined) {
                bucket = this.monomorphCache.get(refType.declaration);
                if (bucket === undefined) {
                    bucket = new Map();
                    this.monomorphCache.set(refType.declaration, bucket);
                }
                cached = bucket.get(argsKey);
            }

            if (cached !== undefined) {
                actualType = cached;
            } else {
                const substitutions = new Map<string, TypeDescription>();
                refType.declaration.genericParameters.forEach((param, i) => {
                    if (i < refType.genericArgs.length) {
                        substitutions.set(param.name, refType.genericArgs[i]);
                    }
                });

                actualType = this.typeUtils.substituteGenerics(actualType, substitutions);
                if (bucket !== undefined && argsKey !== undefined) {
                    bucket.set(argsKey, actualType);
                }
            }
        }

        if(actualType.errors) {
            if(refType.errors){
                refType.errors.push(...(actualType.errors ?? []))
            }
            else {
                refType.errors = [...actualType.errors]
            }
        }

        // Cache the resolved type on this reference object. resolveReference is a
        // pure function of (refType.declaration, refType.genericArgs) — both fixed
        // on the object — so the result is stable for this object's lifetime. The
        // guard at the top of this method already reads `refType.actualType`; this
        // is the write-back that makes that cache live. Without it, every reference
        // re-runs substituteGenerics (which recursively `toString`s every generic
        // arg to build a recursion-guard key) — O(refs × type-size) and heavily
        // allocating, the dominant cost when compiling generic-instantiation-heavy
        // packages (e.g. moon/tensorbolt with both Tensor<f32> and Tensor<f64>).
        refType.actualType = actualType;
        return actualType;
    }

    /** Tracks generic types currently being inferred to prevent infinite recursion
     *  from self-referential constraints like `T: interface { fn +(T) -> T }`. */
    private readonly inferringGenerics = new Set<ast.GenericType>();

    /** The bound of each type parameter once computed, read by the parameter's uses inside its own bound. */
    private readonly genericBounds = new WeakMap<ast.GenericType, TypeDescription | undefined>();

    private inferGenericType(node: ast.GenericType): TypeDescription {
        if (this.inferringGenerics.has(node)) {
            // A use of the parameter inside its own bound (`T: Shape<T>`), or inside the bound
            // of a parameter of the same list (`U: Back<T>`): it takes the bound once it is known.
            const pending = this.typeFactory.createGenericType(node.name, undefined, node, node);
            Object.defineProperty(pending, 'constraint', { get: () => this.genericBounds.get(node), enumerable: true });
            return pending;
        }
        this.inferringGenerics.add(node);
        try {
            const constraint = node.constraint ? this.getType(node.constraint) : undefined;
            this.genericBounds.set(node, constraint);
            const result = this.typeFactory.createGenericType(node.name, constraint, node, node);
            // Explicitly overwrite the cache entry for this node. During recursive constraint
            // processing (e.g., T: interface { fn +(T) -> T }), the cycle detection path
            // caches a GenericType with constraint=undefined. We must ensure the final
            // result with the correct constraint overwrites that stale cache entry.
            if (constraint) {
                const documentUri = documentOf(node).uri;
                this.typeCache.set(documentUri, node, result);
            }
            return result;
        } finally {
            this.inferringGenerics.delete(node);
        }
    }

    private inferFFIDecl(node: ast.ExternFFIDecl): TypeDescription {
        const methods = node.methods?.map(m => {
            const params = m.header.args?.map(arg => this.typeFactory.createFunctionParameterType(
                arg.name ?? '',
                this.getType(arg.type),
                arg.isMut,
                !!arg.defaultValue
            )) ?? [];
            const returnType = m.header.returnType
                ? this.getType(m.header.returnType)
                : this.typeFactory.createVoidType(m);

            return this.typeFactory.createMethodType([m.name], params, returnType, undefined, [], false, false, false, false);
        }) ?? [];

        return this.typeFactory.createFFIType(
            node.name,
            node.dynlib,
            methods,
            node.isLocal ?? false,
            node
        );
    }

    /**
     * Converts a built-in prototype definition to a PrototypeTypeDescription.
     * 
     * **Purpose:**
     * Parses the built-in prototype syntax (e.g., for arrays and coroutines) and
     * creates a structured type description that can be used for type checking
     * and auto-completion.
     * 
     * **Input format:**
     * ```
     * prototype for array {
     *     length: u64
     *     fn slice<T>(start: u64, end: u64) -> T[]
     * }
     * ```
     * 
     * **Output:**
     * ```
     * PrototypeTypeDescription {
     *   targetKind: 'array',
     *   properties: [{ name: 'length', type: u64 }],
     *   methods: [{ name: 'slice', functionType: fn<T>(u64, u64) -> T[] }]
     * }
     * ```
     * 
     * **How it works:**
     * 1. Iterate through all symbols in the builtin definition
     * 2. Separate into methods (BuiltinSymbolFn) and properties (BuiltinSymbolID)
     * 3. For methods: create FunctionTypeDescription with parameters and return type
     * 4. For properties: extract type directly
     * 5. Package into a PrototypeTypeDescription
     * 
     * **Used by:**
     * - `getArrayPrototype()`: Loads array builtin methods
     * - `getCoroutinePrototype()`: Loads coroutine builtin methods
     * - `getIdentifiableFields()`: Provides AST nodes for auto-completion
     * 
     * @param node BuiltinDefinition AST node from prototypes file
     * @returns PrototypeTypeDescription with methods and properties
     */
    private inferBuiltinDefinition(node: ast.BuiltinDefinition): TypeDescription {
        const methods: PrototypeMethodType[] = [];
        const properties: StructFieldType[] = [];

        for (const symbol of node.symbols) {
            if (ast.isBuiltinSymbolFn(symbol)) {
                // Function/method symbol
                // Extract generic parameters from the function's AST
                const genericParams = (symbol.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);

                const params = symbol.args.map(arg => this.typeFactory.createFunctionParameterType(
                    arg.name ?? '',
                    this.getType(arg.type),
                    arg.isMut
                ));
                const returnType = this.getType(symbol.returnType);

                // Create function type WITH generic parameters from the AST
                const functionType = this.typeFactory.createFunctionType(params, returnType, 'fn', genericParams, symbol);
                symbol.names.forEach(name => {
                    methods.push({
                        name,
                        functionType
                    });
                });
            } else if (ast.isBuiltinSymbolID(symbol)) {
                // Property symbol (e.g., array.length)
                properties.push({
                    name: symbol.name,
                    type: this.getType(symbol.type),
                    node: symbol
                });
            }
        }

        return this.typeFactory.createPrototypeType(node.name, methods, properties, node);
    }

    // ========================================================================
    // Declaration Type Inference
    // ========================================================================

    /**
     * Infers the type of a function declaration.
     *
     * **For recursive functions:**
     * - If return type is explicitly annotated → use it
     * - If not annotated → try to infer from non-recursive paths (base cases)
     * - If inference fails (no base cases) → ERROR
     *
     * **For coroutines:**
     * - Return type represents the yield type (what the coroutine yields)
     * - Inferred from yield expressions instead of return statements
     *
     * Examples:
     * ```
     * fn fib(n: u32) -> u32 = ...        // ✅ Explicit type
     * fn fib(n: u32) = if n < 2 => n ... // ✅ Can infer u32 from base case
     * fn fib(n: u32) = fib(n-1)          // ❌ Error: no base case to infer from
     *
     * cfn gen() -> u32 { yield 1; yield 2; } // ✅ Yields u32
     * cfn gen() { yield 1; yield 2; }        // ✅ Can infer u32 from yields
     * ```
     */
    private inferFunctionDeclaration(node: ast.FunctionDeclaration): TypeDescription {
        const genericParams = (node.genericParameters?.map(g => this.inferGenericType(g)).filter((g): g is GenericTypeDescription => isGenericType(g)) ?? []);
        const params = node.header?.args?.map(arg => this.typeFactory.createFunctionParameterType(
            arg.name ?? '',
            arg.type ? this.getType(arg.type) : this.getType(arg.defaultValue),
            arg.isMut,
            !!arg.defaultValue
        )) ?? [];

        const isCoroutine = node.fnType === 'cfn';

        // For recursive functions: use explicit type if available
        if (this.inferringFunctions.has(node)) {
            if (node.header?.returnType) {
                // Explicit return type provided - use it
                const returnType = this.getType(node.header.returnType);
                return this.typeFactory.createFunctionType(params, returnType, node.fnType, genericParams, node);
            } else {
                // In recursive call - return an error placeholder to break cycle
                // The actual return type will be inferred from non-recursive paths
                // Using error type instead of void so validators ignore it
                return this.typeFactory.createFunctionType(
                    params,
                    this.recursionPlaceholder(node),
                    node.fnType,
                    genericParams,
                    node
                );
            }
        }

        // Mark this function as being inferred
        this.inferringFunctions.add(node);

        try {
            let returnType: TypeDescription;

            if (node.header?.returnType) {
                // Explicit return/yield type provided
                returnType = this.getType(node.header.returnType);
            } else {
                // Infer type from body
                if (isCoroutine) {
                    // For coroutines: infer from yield expressions
                    returnType = this.inferYieldTypeFromBody(node.body, node.expr);
                } else {
                    // For regular functions: infer from return statements
                    returnType = this.inferReturnTypeFromBody(node.body, node.expr);
                }
            }

            return this.typeFactory.createFunctionType(params, returnType, node.fnType, genericParams, node);
        } finally {
            // Always remove from the set, even if inference fails
            this.inferringFunctions.delete(node);
        }
    }

    /**
     * Infer return type from function body or expression.
     *
     * Strategy:
     * 1. If expression-body function: use expression type
     * 2. If block-body function: collect all return statements (only from this function!)
     * 3. Find common type of all returns
     * 4. If no returns → void
     */
    private inferReturnTypeFromBody(body?: ast.BlockStatement, expr?: ast.Expression): TypeDescription {
        // Expression-body function: fn foo() = expr
        // (an inferred return type is reached through every call: a literal is no longer fresh)
        if (expr) {
            return this.typeUtils.settleLiteral(this.getType(expr));
        }

        // Block-body function: fn foo() { ... }
        if (body) {
            const returnStatements = this.collectReturnStatements(body);

            if (returnStatements.length === 0) {
                return this.typeFactory.createVoidType();
            }

            const returnExprs = returnStatements.map(stmt => stmt.expr);
            const allReturnTypes = returnExprs
                .map(expr => expr ? this.getType(expr) : this.typeFactory.createVoidType());
            if (allReturnTypes.length === 0) {
                return this.typeFactory.createVoidType();
            }
            return this.typeUtils.settleLiteral(this.commonTypeOfValues(returnExprs, allReturnTypes));
        }

        return this.typeFactory.createVoidType();
    }

    /**
     * Infer yield type from coroutine body or expression.
     *
     * Strategy:
     * 1. If expression-body coroutine: use expression type (treating it as a yield)
     * 2. If block-body coroutine: collect all yield expressions (only from this coroutine!)
     * 3. Find common type of all yields
     * 4. If no yields → void
     */
    private inferYieldTypeFromBody(body?: ast.BlockStatement, expr?: ast.Expression): TypeDescription {
        // Expression-body coroutine: cfn foo() = expr (expression is implicitly yielded)
        if (expr) {
            return this.getType(expr);
        }

        // Block-body coroutine: cfn foo() { ... }
        if (body) {
            const yieldExpressions = this.collectYieldExpressions(body);

            if (yieldExpressions.length === 0) {
                return this.typeFactory.createVoidType();
            }

            // The result is what the yields and the final returns give (2.5.10): `yield 1` and
            // `return 2.5` make an f64.
            const yieldExprs = [...yieldExpressions.map(yieldExpr => yieldExpr.expr),
                ...this.collectReturnStatements(body).flatMap(r => r.expr ? [r.expr] : [])];
            const allYieldTypes = yieldExprs
                .map(expr => expr ? this.getType(expr) : this.typeFactory.createVoidType());
            return this.commonTypeOfValues(yieldExprs, allYieldTypes);
        }

        return this.typeFactory.createVoidType();
    }

    /**
     * Collect all return statements from a block, but ONLY from this function level.
     * Does NOT collect returns from nested functions OR do expressions!
     */
    private collectReturnStatements(block: ast.BlockStatement): ast.ReturnStatement[] {
        const returns: ast.ReturnStatement[] = [];

        const visit = (node: AstNode) => {
            // Stop if we hit a nested function or lambda (fn/cfn) - don't collect its returns!
            if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node)) {
                return; // Don't traverse into nested functions/lambdas
            }

            // Stop if we hit a do expression - it has its own return scope
            if (ast.isDoExpression(node)) {
                return; // Don't traverse into do expressions
            }

            if (ast.isReturnStatement(node)) {
                returns.push(node);
            }

            // Traverse children
            for (const child of AstUtils.streamContents(node)) {
                visit(child);
            }
        };

        // Visit all statements in the block
        for (const stmt of block.statements || []) {
            visit(stmt);
        }

        return returns;
    }

    /**
     * Collect all yield expressions from a block, but ONLY from this coroutine level.
     * Does NOT collect yields from nested coroutines OR do expressions!
     */
    private collectYieldExpressions(block: ast.BlockStatement): ast.YieldExpression[] {
        const yields: ast.YieldExpression[] = [];

        const visit = (node: AstNode) => {
            // Stop if we hit a nested function or lambda (fn/cfn) - don't collect its yields!
            if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node)) {
                return; // Don't traverse into nested functions/lambdas
            }

            // Stop if we hit a do expression - it has its own scope
            if (ast.isDoExpression(node)) {
                return; // Don't traverse into do expressions
            }

            if (ast.isYieldExpression(node)) {
                yields.push(node);
            }

            // Traverse children
            for (const child of AstUtils.streamContents(node)) {
                visit(child);
            }
        };

        // Visit all statements in the block
        for (const stmt of block.statements || []) {
            visit(stmt);
        }

        return yields;
    }


    /** Whether a variable's initializer reads the variable itself (`let a = a + 1`). */
    /** A global whose initializer reads it through functions or other globals: global.initializer-cycle names it (2.4.2). */
    private globalReadsItself(node: ast.VariableDeclaration): boolean {
        if (!isGlobalDeclaration(node)) return false;
        try {
            return new GlobalReads().reaches(node, node);
        } catch {
            return false;
        }
    }

    private readsItselfInInitializer(node: ast.VariableDeclaration): boolean {
        if (!node.initializer) return false;
        return AstUtils.streamAst(node.initializer).some(n => ast.isQualifiedReference(n) && n.reference?.ref === node);
    }

    /**
     * Infers the type of a variable declaration.
     * 
     * **Handles three cases:**
     * 1. Explicit annotation: `let x: u32 = ...`
     * 2. Nullable suffix: `let x? = ...` → wraps inferred type in nullable
     * 3. Type inference: `let x = ...` → infers from initializer
     * 
     * **Examples:**
     * ```typescript
     * let x: u32 = 10           → u32
     * let y = 10                → u32 (inferred)
     * let z? = 10               → u32? (nullable)
     * let arr? = new Array<u32> → Array<u32>? (nullable)
     * ```
     * 
     * @param node VariableDeclaration AST node
     * @returns Type of the variable
     */
    private inferVariableDeclaration(node: ast.VariableDeclaration): TypeDescription {
        const type = this.inferVariableValueType(node);
        return node.isConst ? this.constView(type, node) : type;
    }

    /**
     * The type a `let const` binding gives every read (3.7, the compiler's `tc_sem_const`): the
     * const view of its type. A value copied on every read (a number, a string, an enum, a
     * handle) has no const view and keeps its type.
     */
    constView(type: TypeDescription, node?: AstNode): TypeDescription {
        const resolved = this.typeUtils.resolveDeepIfReference(type);
        if (isErrorType(resolved) || resolved.kind === TypeKind.Any || resolved.kind === TypeKind.Unset) return type;
        return this.typeFactory.createConstType(type, node);
    }

    /**
     * What a method called through a read-only receiver gives back from the receiver stays
     * read-only (the compiler's `const_receiver_call`, 3.7): a method of an array gives an
     * array result with const elements; another method gives the const view of its result
     * when its body may give back what the receiver holds, or when it has no body. A call by
     * name, a call through `()`, and an operator method (an index, a binary, unary or step
     * operator) are such calls.
     */
    private constReceiverResult(node: ast.Expression, result: TypeDescription): TypeDescription {
        if (isErrorType(result) || this.typeUtils.isConstQualified(result)) return result;
        // the method is looked up only for a read-only receiver: a class being inferred calls its own methods
        const readOnly = (receiver: ast.Expression) => {
            const type = this.receiverType(receiver);
            return type !== undefined && this.typeUtils.isConstQualified(type);
        };
        if (!this.receiverCandidates(node).some(readOnly)) return result;
        const receiver = this.methodReceiver(node);
        if (!receiver || !readOnly(receiver)) return result;
        const receiverType = this.receiverType(receiver)!;
        const method = this.receiverMethod(node, receiverType);
        if (!method || method.isStatic || !method.flowsSelf) return result;
        let holder = this.typeUtils.resolveIfReference(this.typeUtils.accessType(receiverType));
        if (isNullableType(holder)) holder = this.typeUtils.resolveIfReference(holder.baseType);
        if (isArrayType(holder) || (method.returnsNew && isArrayType(this.typeUtils.resolveDeepIfReference(result)))) {
            return this.arrayOfConst(result);
        }
        const view = this.constView(result, node);
        return view !== result && (!method.body || this.constSources.bodyMayReturn(method.body, undefined)) ? view : result;
    }

    /**
     * The type of a receiver for the const receiver rule. Inside a call whose overloads are
     * being resolved, and while a narrowing query runs (where a type that met a cycle cut is
     * not cached), the receiver is not typed a second time: its type is the one already settled, or none (each level of a call chain
     * would otherwise type the chain below it again).
     */
    private receiverType(receiver: ast.Expression): TypeDescription | undefined {
        if (this.typedWithoutCache(receiver) || this.narrowingContext?.inQuery) return this.typeCache.get(documentOf(receiver).uri, receiver);
        return this.getType(receiver);
    }

    /** What may be the receiver of the method `node` calls, before the method is known. */
    private receiverCandidates(node: ast.Expression): ast.Expression[] {
        if (ast.isFunctionCall(node)) return ast.isMemberAccess(node.expr) ? [node.expr.expr, node.expr] : node.expr ? [node.expr] : [];
        if (ast.isBinaryExpression(node)) return node.left ? [node.left] : [];
        if (ast.isIndexAccess(node) || ast.isReverseIndexAccess(node) || ast.isUnaryExpression(node) || ast.isPostfixOp(node)) return node.expr ? [node.expr] : [];
        return [];
    }

    /** An array result (possibly nullable) with const elements; any other result as it is. */
    private arrayOfConst(result: TypeDescription): TypeDescription {
        const resolved = this.typeUtils.resolveIfReference(result);
        const array = isNullableType(resolved) ? this.typeUtils.resolveIfReference(resolved.baseType) : resolved;
        if (!isArrayType(array)) return result;
        const constElements = this.typeFactory.createArrayType(this.typeFactory.createConstType(array.elementType));
        return isNullableType(resolved) ? this.typeFactory.createNullableType(constElements) : constElements;
    }

    /**
     * The receiver of the method `node` may call (the compiler's `method_receiver`): of a call
     * by name, what holds the method; of a call through `()`, the callee; of an operator, its
     * left or only operand.
     */
    private methodReceiver(node: ast.Expression): ast.Expression | undefined {
        if (ast.isFunctionCall(node)) {
            const target = ast.isMemberAccess(node.expr) ? node.expr.element?.ref : undefined;
            const method = ast.isMethodHeader(target) || ast.isClassMethod(target) || ast.isImplementationMethodDecl(target) || ast.isBuiltinSymbolFn(target);
            return ast.isMemberAccess(node.expr) && method ? node.expr.expr : node.expr;
        }
        if (ast.isBinaryExpression(node)) return node.left;
        if (ast.isIndexAccess(node) || ast.isReverseIndexAccess(node) || ast.isUnaryExpression(node) || ast.isPostfixOp(node)) return node.expr;
        return undefined;
    }

    /**
     * The method `node` calls on its receiver: whether it is static, and its body (none for an
     * interface method or a built-in one). Undefined when `node` calls no method.
     */
    private receiverMethod(node: ast.Expression, receiverType: TypeDescription): { isStatic: boolean; body: AstNode | undefined; flowsSelf: boolean; returnsNew: boolean } | undefined {
        const declared = (method: MethodType | undefined) => {
            if (!method) return undefined;
            const decl = method.node?.$container;
            const body = ast.isClassMethod(decl) || ast.isImplementationMethodDecl(decl) ? decl.body ?? decl.expr : undefined;
            return { isStatic: method.isStatic, body, flowsSelf: methodExports(method), returnsNew: methodFresh(method) };
        };
        if (ast.isFunctionCall(node) && ast.isMemberAccess(node.expr)) {
            const target = node.expr.element?.ref;
            const decl = ast.isMethodHeader(target) ? target.$container : target;
            if (ast.isClassMethod(decl) || ast.isImplementationMethodDecl(decl)) return {
                isStatic: decl.isStatic, body: decl.body ?? decl.expr,
                flowsSelf: !!decl.method?.flowsSelf, returnsNew: !!decl.method?.header?.returnsNew
            };
            if (ast.isMethodHeader(target) || ast.isBuiltinSymbolFn(target)) return {
                isStatic: false, body: undefined, flowsSelf: target.flowsSelf,
                returnsNew: ast.isBuiltinSymbolFn(target) ? target.returnsNew : !!target.header?.returnsNew
            };
        }
        if (ast.isFunctionCall(node) || ast.isBinaryExpression(node) || ast.isIndexAccess(node)) {
            const selection = this.operatorSelection(node);
            return selection?.outcome.kind === 'resolved' ? declared(selection.methods[selection.outcome.index]) : undefined;
        }
        if (ast.isReverseIndexAccess(node) || ast.isUnaryExpression(node) || ast.isPostfixOp(node)) {
            const op = ast.isReverseIndexAccess(node) ? '[-]' : node.op;
            const operands = ast.isReverseIndexAccess(node) ? 1 : 0;
            return declared(this.operatorMethodsOf(this.typeUtils.accessType(receiverType), op).find(m => m.parameters.length === operands));
        }
        return undefined;
    }

    /**
     * Inside a message builder that does not declare it, a local `let const` name reads its
     * message-local copy (3.10.3, the compiler's `unbound_type`): the type its annotation or
     * its initializer gives, without the binding's read-only view.
     */
    private builderCopyType(read: AstNode, decl: AstNode): TypeDescription | undefined {
        if (!ast.isVariableDeclSingle(decl) || !decl.isConst || isGlobalDeclaration(decl)) return undefined;
        for (let node: AstNode = read; node.$container; node = node.$container) {
            const parent: AstNode = node.$container;
            if (ast.isChannelBuilderExpression(parent) && parent.target !== node) {
                return AstUtils.hasContainerOfType(decl, c => c === parent) ? undefined : this.inferVariableValueType(decl);
            }
        }
        return undefined;
    }

    private inferVariableValueType(node: ast.VariableDeclaration): TypeDescription {
        // If there's an explicit annotation, use it
        if (node.annotation) {
            return this.getType(node.annotation);
        }

        // Cycle detection for self-referential `let` without annotation.
        // Common shapes: `let v = v`, `let v = v + 1`, `let v = match 1 { 1 => v, _ => 0 }`,
        // and mutual `let a = b; let b = a`. Without this guard, the initializer's
        // QualifiedReference resolves to the variable being declared, triggering
        // unbounded recursion: inferExpression → inferQualifiedReference →
        // getType(varDecl) → computeType → inferVariableDeclaration → ... → stack
        // overflow with no diagnostic context.
        //
        // Returning ErrorType lets downstream validators (e.g., variable-usage)
        // surface "used before declared" cleanly. Mirrors the existing
        // inferringFunctions cycle-break pattern at inferFunctionDeclaration.
        //
        // A cycle through a local, or through a variable's own initializer, always
        // contains a read before a declaration, which decl.used-before-declaration
        // reports once at the read; the error type then stays silent. A cycle between
        // globals is reported here.
        if (this.inferringVariables.has(node)) {
            return this.cut(() => {
                this.recursionCuts++;
                const reportedByValidator = AstUtils.getContainerOfType(node, ast.isBlockStatement) !== undefined
                    || this.readsItselfInInitializer(node) || this.globalReadsItself(node);
                return this.typeFactory.createErrorType(
                    'Circular type reference: variable initializer references the variable being declared',
                    reportedByValidator ? REPORTED_BY_VALIDATOR_CAUSE : { code: ErrorCode.TC_VARIABLE_USED_BEFORE_DECLARATION },
                    node
                );
            });
        }

        // Infer type from initializer
        let inferredType: TypeDescription;
        if (node.initializer) {
            this.inferringVariables.add(node);
            try {
                // bound to a name, a literal can be reached a second way: no longer fresh
                inferredType = this.typeUtils.settleLiteral(this.inferExpression(node.initializer));
            } finally {
                this.inferringVariables.delete(node);
            }
        } else {
            this.recordTypeError(node, 'Variable has no type annotation or initializer');
            return this.typeFactory.createErrorType('Variable has no type annotation or initializer', undefined, node);
        }

        // Check if variable is marked as nullable with the `?` suffix
        // Example: let arr? = new Array<u32>(10) → Array<u32>?
        if (ast.isVariableDeclSingle(node) && node.isNullable) {
            return this.typeFactory.createNullableType(inferredType, node);
        }

        return inferredType;
    }

    // ========================================================================
    // Expression Type Inference
    // ========================================================================

    /**
     * The type of an expression, through the type cache. Inside a call whose overloads are
     * being resolved (its arguments read no expected types) it is not cached: it is kept
     * only until the outermost resolution ends (`resolutionType`). Code outside that call
     * keeps its own context and its cached types.
     */
    private inferExpression(node: ast.Expression): TypeDescription {
        if (node == undefined) return this.computeExpressionType(node);
        if (this.typedWithoutCache(node)) return this.resolutionType(node);
        return this.getType(node);
    }

    /**
     * The type of a node inside a call whose overloads are being resolved. It does not depend
     * on the candidate (each candidate's parameter type is checked against it), so it is kept
     * until the outermost resolution ends: a chain `a + b + c ...` in an argument is then typed
     * once per operand, not twice per level. A lambda being typed against one candidate, and a
     * type that met a cycle cut or waits for linking, are computed each time.
     */
    private resolutionType(node: ast.Expression): TypeDescription {
        if (this.inScratch(node)) return this.computeExpressionType(node);
        const known = this.resolutionTypes.get(node);
        if (known) return known;
        const outer = this.provisional;
        this.provisional = false;
        const cuts = this.cycleCuts;
        try {
            const type = this.computeExpressionType(node);
            if (!this.provisional && this.cycleCuts === cuts) this.resolutionTypes.set(node, type);
            return type;
        } finally {
            this.provisional ||= outer;
        }
    }

    private typedWithoutCache(node: AstNode): boolean {
        return this.overloadResolutionDepth > 0 && this.withinResolvingCall(node);
    }

    private computeExpressionType(node: ast.Expression): TypeDescription {
        // Defensive guard: parse-time errors can leave AST sub-nodes
        // undefined (e.g., a malformed match-case body). Without this,
        // every downstream `node.$type`/`ast.is*(node)` call throws.
        if (node == undefined) {
            return this.typeFactory.createErrorType('Cannot infer type for missing expression (parse error)', PARSE_RECOVERY_CAUSE, undefined);
        }
        // References
        if (ast.isQualifiedReference(node)) {
            const res = this.inferQualifiedReference(node);
            return res;
        }
        // Literals
        if (ast.isIntegerLiteral(node)) return this.inferIntegerLiteral(node);
        if (ast.isFloatingPointLiteral(node)) return this.inferFloatLiteral(node);
        if (ast.isStringLiteralExpression(node)) {
            // STRING terminal includes quotes, so we need to strip them
            // node.value = "red" (with quotes) -> we want "red" (without quotes)
            const stringValue = node.value.startsWith('"') && node.value.endsWith('"')
                ? node.value.substring(1, node.value.length - 1)
                : node.value;

            // Use contextual typing to determine if we should keep as literal or widen to string
            let expectedType = this.getExpectedType(node);
            expectedType = expectedType ? this.typeUtils.resolveIfReference(expectedType) : expectedType;

            // If expected type is a string enum (or nullable string enum), keep as literal for validation
            if (expectedType && isStringEnumType(expectedType)) {
                return this.typeFactory.createStringLiteralType(stringValue, node);
            }
            if (expectedType && isNullableType(expectedType)) {
                const base = this.typeUtils.resolveIfReference(expectedType.baseType);
                if (isStringEnumType(base)) {
                    return this.typeFactory.createStringLiteralType(stringValue, node);
                }
            }

            // Otherwise, widen to string type (for better compatibility with generic inference)
            // This includes: expected type is string, expected type is generic, or no expected type
            return this.typeFactory.createStringType(node);
        }
        if (ast.isBinaryStringLiteralExpression(node)) {
            return this.typeFactory.createArrayType(this.typeFactory.createByteType(node), node);
        }
        if (ast.isTrueBooleanLiteral(node) || ast.isFalseBooleanLiteral(node)) {
            return this.typeFactory.createBoolType(node);
        }
        if (ast.isNullLiteralExpression(node)) return this.typeFactory.createNullType(node);


        // Operations
        if (ast.isBinaryExpression(node)) return this.constReceiverResult(node, this.inferBinaryExpression(node));
        if (ast.isUnaryExpression(node)) return this.constReceiverResult(node, this.inferUnaryExpression(node));

        // Member access
        // Strip function defaults when member access is used as a value (not a call target)
        if (ast.isMemberAccess(node)) {
            let memberType = this.inferMemberAccess(node);
            memberType = this.narrowedMember(node, memberType) ?? memberType;
            if (this.typeUtils.isConstQualified(this.inferExpression(node.expr))) {
                memberType = this.typeFactory.createConstType(memberType, node);
            }
            if ((node.genericArgs?.length ?? 0) > 0) {
                if (isFunctionType(memberType) && isVariantConstructorType(memberType.returnType) && ast.isVariantConstructor(memberType.node)) {
                    return this.instantiateConstructorValue(node, memberType, memberType.returnType);
                }
                const named = this.typeUtils.resolveIfReference(memberType);
                return isErrorType(named) ? named : this.instantiateFunctionValue(node, named);
            }
            if (!this.isInCalleePosition(node)) {
                // A constructor without fields may be written without its parentheses:
                // `Shape.Empty` is the value `Shape.Empty()`.
                if (isFunctionType(memberType) && isVariantConstructorType(memberType.returnType) &&
                    ast.isVariantConstructor(memberType.node) &&
                    memberType.returnType.parentConstructor?.params.length === 0 &&
                    memberType.parameters.length === 0) {
                    return this.inferVariantConstructorCall(memberType.returnType, node);
                }
                return this.typeFactory.stripFunctionDefaults(memberType);
            }
            return memberType;
        }
        if (ast.isFunctionCall(node)) return this.constReceiverResult(node, this.inferFunctionCall(node));
        if (ast.isIndexAccess(node)) return this.constReceiverResult(node, this.inferIndexAccess(node));
        if (ast.isIndexSet(node)) return this.inferIndexSet(node);
        if (ast.isReverseIndexAccess(node)) return this.constReceiverResult(node, this.inferReverseIndexAccess(node));
        if (ast.isReverseIndexSet(node)) return this.inferReverseIndexSet(node);
        if (ast.isPostfixOp(node)) return this.constReceiverResult(node, this.inferPostfixOp(node));

        // Construction
        if (ast.isArrayConstructionExpression(node)) return this.inferArrayConstruction(node);
        if (ast.isNamedStructConstructionExpression(node)) return this.inferNamedStructConstruction(node);
        if (ast.isAnonymousStructConstructionExpression(node)) return this.inferAnonymousStructConstruction(node);
        if (ast.isNewExpression(node)) return this.inferNewExpression(node);
        if (ast.isLambdaExpression(node)) return this.inferLambdaExpression(node);

        // Control flow
        if (ast.isConditionalExpression(node)) return this.inferConditionalExpression(node);
        if (ast.isMatchExpression(node)) return this.inferMatchExpression(node);
        if (ast.isLetInExpression(node)) return this.inferLetInExpression(node);
        if (ast.isDoExpression(node)) return this.inferDoExpression(node);

        // Type operations
        if (ast.isTypeCastExpression(node)) return this.inferTypeCastExpression(node);
        if (ast.isInstanceCheckExpression(node)) return this.typeFactory.createBoolType(node);

        // Special
        if (ast.isThisExpression(node)) return this.inferThisExpression(node);
        if (ast.isThrowExpression(node)) return this.typeFactory.createNeverType(node);
        if (ast.isUnreachableExpression(node)) return this.typeFactory.createNeverType(node);
        if (ast.isYieldExpression(node)) return this.inferYieldExpression(node);
        if (ast.isCoroutineExpression(node)) return this.inferCoroutineExpression(node);
        if (ast.isSpawnExpression(node)) return this.inferSpawnExpression(node);
        if (ast.isChannelConstructionExpression(node)) return this.inferChannelConstructionExpression(node);
        if (ast.isInboxConstructionExpression(node)) return this.inferInboxConstructionExpression(node);
        if (ast.isChannelBuilderExpression(node)) return this.inferChannelBuilderExpression(node);
        if (ast.isWhenExpression(node)) return this.inferWhenExpression(node);
        if (ast.isStringStaticCall(node)) return this.inferStringStaticCall(node);
        if (ast.isProcessStaticCall(node)) return this.inferProcessStaticCall(node);
        if (ast.isStringConstructionExpression(node)) return this.inferStringConstructionExpression(node);
        if (ast.isProcessSelfExpression(node)) return this.inferProcessSelfExpression(node);
        if (ast.isProcessPidExpression(node)) return this.typeFactory.createUintType(node);
        if (ast.isProcessYieldExpression(node)) return this.inferProcessYieldExpression(node);
        if (ast.isProcessLinkExpression(node)) return this.inferProcessLinkExpression(node);
        if (ast.isProcessUnlinkExpression(node)) return this.inferProcessUnlinkExpression(node);
        if (ast.isProcessMonitorExpression(node)) return this.inferProcessMonitorExpression(node);
        if (ast.isProcessTrapExitExpression(node)) return this.inferProcessTrapExitExpression(node);
        if (ast.isProcessRecvSignalExpression(node)) return this.inferProcessRecvSignalExpression(node);
        if (ast.isSelectExpression(node)) return this.inferSelectExpression(node);
        if (ast.isDenullExpression(node)) return this.inferDenullExpression(node);
        if (ast.isTupleExpression(node)) return this.inferTupleExpression(node);
        // `_` is a wildcard, not a value (B.2): the statement-syntax validator reports it once.
        if (ast.isWildcardExpression(node)) return this.typeFactory.createErrorType('Wildcard used as a value', REPORTED_BY_VALIDATOR_CAUSE, node);
        if (ast.isDestructuringElement(node)) return this.inferDestructuringElement(node);

        const inferExprMsg = `Cannot infer type for expression: ${node.$type}`;
        this.recordTypeError(node, inferExprMsg);
        return this.typeFactory.createErrorType(inferExprMsg, undefined, node);
    }

    /**
     * Infer the type of an integer literal.
     *
     * Uses contextual typing when available:
     * - `let x: uint = 10` → infers 10 as uint
     * - `n < 2` where n is uint → infers 2 as uint
     * - `let x = 10` → defaults to int
     *
     * This makes compiled language semantics work naturally without explicit suffixes everywhere.
     */
    private inferIntegerLiteral(node: ast.IntegerLiteral): TypeDescription {
        // Check for explicit suffix: 'u' → uint, 'i' → int
        const raw = node.value;

        // Try to use contextual typing
        let expectedType = this.getExpectedType(node);
        // Resolve reference types (e.g., type aliases)
        if (expectedType && isReferenceType(expectedType)) {
            expectedType = this.resolveReference(expectedType);
        }
        if (expectedType && isNullableType(expectedType)) {
            expectedType = expectedType.baseType;
            if (isReferenceType(expectedType)) expectedType = this.resolveReference(expectedType);
        }
        // Beside an int-enum operand a literal adapts to the enum's BACKING integer, exactly as
        // it adapts to a plain byte/uint (`Code.A + 1` is a byte for `enum as byte`). A literal
        // never becomes the enum itself: `let p: Priority = 1` needs a cast.
        if (expectedType && isEnumType(expectedType)) {
            expectedType = expectedType.encoding ?? this.typeFactory.createIntType(node);
        }

        if (raw.endsWith('u') || raw.endsWith('i')) {
            // A literal with a suffix keeps its type (2.9.9.1)
            return raw.endsWith('u') ? this.typeFactory.createUintType(node) : this.typeFactory.createIntType(node);
        }

        if (expectedType && this.isIntegerType(expectedType)) {
            // Use the expected integer type
            return expectedType;
        }

        // An unsuffixed integer literal adapts to an expected floating-point type (2.9.9)
        if (expectedType && this.isFloatType(expectedType)) {
            return expectedType;
        }

        // Default to int (signed) for integer literals
        return this.typeFactory.createIntType(node);
    }

    /**
     * Check if a type is an integer type (not float).
     * Note: This expects a resolved type (not a ReferenceType).
     */
    private isIntegerType(type: TypeDescription): boolean {
        return type.kind === TypeKind.Int || type.kind === TypeKind.Uint || type.kind === TypeKind.Byte;
    }

    /**
     * Check if a type is a float type (f32 or f64).
     * Note: This expects a resolved type (not a ReferenceType).
     */
    private isFloatType(type: TypeDescription): boolean {
        return type.kind === TypeKind.F32 || type.kind === TypeKind.F64;
    }

    /**
     * Infer the type of a floating-point literal.
     *
     * Uses contextual typing when available:
     * - `let x: f32 = 3.14` → infers 3.14 as f32
     * - `let x: f64 = 3.14` → infers 3.14 as f64
     * - `let x = 3.14` → defaults to f64
     * - Explicit suffix overrides context: `3.14f` → always f32
     */
    private inferFloatLiteral(node: ast.FloatingPointLiteral): TypeDescription {
        // If there's an explicit 'f' suffix, it's f32
        if (ast.isFloatLiteral(node)) {
            return this.typeFactory.createF32Type(node);
        }

        // Try to use contextual typing
        let expectedType = this.getExpectedType(node);
        // Resolve reference types (e.g., type aliases like `type float = f32`)
        if (expectedType && isReferenceType(expectedType)) {
            expectedType = this.resolveReference(expectedType);
        }
        if (expectedType && isNullableType(expectedType)) {
            expectedType = expectedType.baseType;
            if (isReferenceType(expectedType)) expectedType = this.resolveReference(expectedType);
        }
        if (expectedType && this.isFloatType(expectedType)) {
            // Use the expected float type (f32 or f64)
            return expectedType;
        }

        // Default to f64 (double precision)
        return this.typeFactory.createF64Type(node);
    }

    /**
     * Check whether an expression node is in callee position (i.e., the `expr` of a FunctionCall).
     * When a function reference is used as a value (not being called), we strip hasDefault
     * from its parameters since default expansion is a declaration-site feature.
     */
    private isInCalleePosition(node: ast.Expression): boolean {
        return ast.isFunctionCall(node.$container) && node.$container.expr === node;
    }

    /**
     * Whether a reference is a generic class named with type arguments right before a
     * `.`, as in `Box<int>.count` (class.instantiated-static).
     */
    isInstantiatedStaticQualifier(node: ast.QualifiedReference): boolean {
        const ref = node.reference?.ref;
        return (node.genericArgs?.length ?? 0) > 0
            && ast.isMemberAccess(node.$container) && node.$containerProperty === 'expr'
            && ast.isTypeDeclaration(ref) && (ref.genericParameters?.length ?? 0) > 0
            && ast.isClassType(ref.definition);
    }

    private inferQualifiedReference(node: ast.QualifiedReference): TypeDescription {
        // Langium cross-references have a .ref property pointing to the target AST node
        const ref = node.reference;
        if (!ref || !('ref' in ref) || !ref.ref) {
            // A bare name naming a class member is reported once, as class.bare-member,
            // with the linking errors.
            if (ref && isBareClassMemberLinkingError(ref.error)) {
                return this.typeFactory.createErrorType('Bare class member', REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            // An overload resolution failure is reported once, with the linking errors.
            if (ref && isOverloadLinkingError(ref.error)) {
                return this.typeFactory.createErrorType(ref.error.message, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            const message = `unknown identifier '${ref?.$refText ?? ''}'`;
            this.recordTypeError(node, message, ErrorCode.TC_VARIABLE_USED_BEFORE_DECLARATION);
            return this.typeFactory.createErrorType(message, undefined, node);
        }

        const refNode = ref.ref;
        if (!refNode) {
            this.recordTypeError(node, 'Invalid reference node');
            return this.typeFactory.createErrorType('Invalid reference node', undefined, node);
        }
        let type = this.builderCopyType(node, refNode) ?? this.getType(refNode);

        // Apply control flow narrowing for variable/parameter references
        if (ast.isVariableDeclaration(refNode) || ast.isDestructuringElement(refNode) || ast.isFunctionParameter(refNode) ||
            ast.isVariablePattern(refNode) || ast.isIteratorVar(refNode) || ast.isSelectRecvVar(refNode)) {
            const narrowed = this.getNarrowingContext().getNarrowedType(node, refNode, type);
            if (narrowed !== undefined && !this.isOptionalReceiverOfNull(node, narrowed)) {
                type = this.typeUtils.preserveConstInView(type, narrowed);
            }
        }

        const originalType = type;
        if (isReferenceType(type)) {
            type = this.resolveReference(type);
        }
        // An alias is another name for its type (2.3.2): a variant's constructors, an enum's cases
        // and a class's static side are reached through any chain of them.
        if (isReferenceType(type) && ast.isTypeDeclaration(refNode)) {
            const named = this.typeUtils.resolveDeepIfReference(type);
            if (isVariantType(named) || isEnumType(named) || isClassType(named)) type = named;
        }

        // `Box<int>.count`: a generic class has one static side, qualified by its bare
        // name. class.instantiated-static is reported at the qualifier by the validator;
        // the type arguments are ignored here so the static member still resolves.
        if (this.isInstantiatedStaticQualifier(node) && isClassType(type)) {
            return this.typeFactory.createMetaClassType(type, node);
        }

        // `Opt<string>.Some(…)`: a generic variant named with its type arguments qualifies
        // a constructor of that instance (3.1.15).
        if (this.isInstantiatedVariantQualifier(node) && ast.isTypeDeclaration(refNode)) {
            const instance = this.resolveReference(this.typeFactory.createReferenceType(refNode, node.genericArgs.map(a => this.getType(a)), node));
            if (isVariantType(instance)) return this.typeFactory.createMetaVariantType(instance, node.genericArgs.map(a => this.getType(a)), node);
        }

        // `identity<int>`: one instance of a generic function (2.5.5).
        if (node.genericArgs && node.genericArgs.length > 0) {
            return this.instantiateFunctionValue(node, type);
        }

        if (isVariantType(type) && ast.isTypeDeclaration(node.reference.ref)) {
            // Generics are pushed to the constuctor i.e Option.Some<T>
            return this.typeFactory.createMetaVariantType(type, [], node);
        }

        if (isEnumType(type) && ast.isTypeDeclaration(node.reference.ref)) {
            return this.typeFactory.createMetaEnumType(type, node);
        }

        if (isClassType(type) && ast.isTypeDeclaration(node.reference.ref)) {
            return this.typeFactory.createMetaClassType(type, node);
        }

        // Strip defaults when function reference is used as a value (not direct call)
        if (!this.isInCalleePosition(node)) {
            return this.typeFactory.stripFunctionDefaults(originalType);
        }
        return originalType;
    }

    /** The declared type a constructor is reached through: `Opt` in `Opt.Some`, `P` in `ns.P.Some`. */
    constructorQualifier(access: ast.MemberAccess): ast.TypeDeclaration | undefined {
        const qualifier = access.expr;
        const named = ast.isQualifiedReference(qualifier) ? qualifier.reference?.ref
            : ast.isMemberAccess(qualifier) ? qualifier.element?.ref : undefined;
        return ast.isTypeDeclaration(named) ? named : undefined;
    }

    /**
     * A variant constructor named with type arguments and no call: `Opt.None<int>` (2.5.5, 3.1.12).
     * The type it is reached through takes them: none when that type takes no type arguments
     * (type.not-generic), one per type parameter otherwise (generic.argument-count).
     */
    private instantiateConstructorValue(node: ast.MemberAccess, constructor: FunctionTypeDescription, constructorType: VariantConstructorTypeDescription): TypeDescription {
        const variantDecl = constructorType.variantDeclaration;
        const written = this.constructorQualifier(node) ?? variantDecl;
        const expected = written?.genericParameters?.length ?? 0;
        if (!variantDecl || !written || expected === 0) {
            const message = `'${written?.name ?? constructorType.constructorName}' takes no type arguments: its constructor '${constructorType.constructorName}' takes none`;
            this.recordTypeError(node, message, ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS);
            return this.typeFactory.createErrorType(message, undefined, node);
        }
        if (expected !== node.genericArgs.length) {
            const message = `Generic argument count mismatch: expected ${expected}, got ${node.genericArgs.length}`;
            this.recordTypeError(node, message, ErrorCode.TC_GENERIC_ARGUMENT_COUNT);
            return this.typeFactory.createErrorType(message, undefined, node);
        }
        if (constructor.parameters.length > 0 || this.isInCalleePosition(node)) return constructor;
        let instance: TypeDescription = this.typeFactory.createReferenceType(written, node.genericArgs.map(a => this.getType(a)), node);
        for (let depth = 0; depth < 32 && isReferenceType(instance) && instance.declaration !== variantDecl; depth++) {
            instance = this.resolveReference(instance);
        }
        const variant = this.typeUtils.resolveDeepIfReference(instance);
        if (!isReferenceType(instance) || !isVariantType(variant)) return constructor;
        return this.typeFactory.createVariantConstructorType(variant, constructorType.constructorName,
            constructorType.parentConstructor, [...instance.genericArgs], node, variantDecl);
    }

    /**
     * A function named with its type arguments, by a plain name or through a namespace
     * path: the instance they select (2.5.5).
     */
    private instantiateFunctionValue(node: ast.QualifiedReference | ast.MemberAccess, type: TypeDescription): TypeDescription {
        // Only function types can be generically instantiated in this context
        if (isFunctionType(type)) {
            const genericParams = type.genericParameters || [];

            // a function that is not generic takes no type arguments (2.5.5)
            if (genericParams.length === 0) {
                const name = ast.isQualifiedReference(node) ? node.reference.$refText : node.element.$refText;
                const message = `'${name}' is not generic: it takes no type arguments`;
                this.recordTypeError(node, message, ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS);
                return this.typeFactory.createErrorType(message, undefined, node);
            }
            if (genericParams.length !== node.genericArgs.length) {
                const countMsg = `Generic argument count mismatch: expected ${genericParams.length}, got ${node.genericArgs.length}`;
                this.recordTypeError(node, countMsg, ErrorCode.TC_GENERIC_ARGUMENT_COUNT);
                return this.typeFactory.createErrorType(countMsg, undefined, node);
            }

            // Every type argument is substituted into the bounds before one is checked (2.6.2):
            // a bound may name its own parameter or another of the list
            const typeArgs = genericParams.map((_, index) => this.getType(node.genericArgs[index]));
            const substitutions = new Map<string, TypeDescription>(genericParams.map((param, index) => [param.name, typeArgs[index]]));

            for (let index = 0; index < genericParams.length; index++) {
                const param = genericParams[index];
                const concreteType = typeArgs[index];

                // Substitute generics in the constraint before validating
                const constraint = param.constraint
                    ? this.typeUtils.substituteGenerics(param.constraint, substitutions)
                    : param.constraint;
                const constraintCheck = this.typeUtils.validateGenericConstraint(concreteType, constraint);
                if (!constraintCheck.success) {
                    const constraintMsg = constraintCheck.message || `Type argument does not satisfy generic constraint`;
                    this.recordTypeError(node, constraintMsg, ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED);
                    return this.typeFactory.createErrorType(constraintMsg, undefined, node);
                }
            }

            // An instance with `void` under `?` would contain the inadmissible `void?` (3.1.8).
            const voidParam = this.typeUtils.findNullableVoidSubstitution(
                [...type.parameters.map(p => p.type), type.returnType], substitutions);
            if (voidParam) {
                const voidMsg = `Type argument 'void' for '${voidParam}' makes the instance contain 'void?'; a nullable void is not a valid type`;
                this.recordTypeError(node, voidMsg, ErrorCode.TC_NULLABLE_VOID);
                return this.typeFactory.createErrorType(voidMsg, undefined, node);
            }

            // Apply substitutions to the function type
            const substituted = this.typeUtils.substituteGenerics(type, substitutions);
            // Strip defaults when function reference is used as a value (not direct call)
            if (!this.isInCalleePosition(node)) {
                return this.typeFactory.stripFunctionDefaults(substituted);
            }
            return substituted;
        }

        // If not a function type, having generic args is an error; on a name the validator
        // reports it (`checkQualifiedReferenceGenerics`, type.not-generic)
        const nonGenericMsg = `Cannot apply generic arguments to non-generic type '${type.toString()}'`;
        if (ast.isQualifiedReference(node)) return this.typeFactory.createErrorType(nonGenericMsg, REPORTED_BY_VALIDATOR_CAUSE, node);
        this.recordTypeError(node, nonGenericMsg);
        return this.typeFactory.createErrorType(nonGenericMsg, undefined, node);
    }

    /** `Opt<string>` before `.Constructor`: a generic variant with one argument per type parameter. */
    isInstantiatedVariantQualifier(node: ast.QualifiedReference): boolean {
        const decl = node.reference?.ref;
        if (!ast.isTypeDeclaration(decl) || !node.genericArgs || node.genericArgs.length === 0) return false;
        if (!ast.isMemberAccess(node.$container) || node.$container.expr !== node) return false;
        if (decl.genericParameters.length !== node.genericArgs.length) return false;
        return isVariantType(this.typeUtils.resolveDeepIfReference(this.getType(decl)));
    }

    private inferBinaryExpression(node: ast.BinaryExpression): TypeDescription {
        const left = this.inferExpression(node.left);
        const right = this.inferExpression(node.right);

        // If either operand is an error type, propagate it; an empty array literal is combined by `??` (3.4.4)
        if (left.kind === TypeKind.Error) return left;
        if (right.kind === TypeKind.Error && !(node.op === '??' && this.isEmptyArrayValue(node.right))) return right;

        // An assignment's value has the declared type of its target (2.9.24); a compound
        // assignment calls its operator as `left op right` does.
        if (isAssignmentOperator(node.op)) {
            const failure = this.operatorFailure(node);
            if (failure) this.recordTypeError(node, failure.message, failure.code);
            return this.inferLHSType(node.left);
        }

        // Null coalescing
        if (node.op === '??') {
            const resolvedLeft = this.typeUtils.resolveDeepIfReference(left);
            const side = this.typeUtils.coalescingSide(left);
            if (side === 'right') return right;
            // A nonnullable left side supplies the result without evaluating the fallback.
            // Generic parameters may be nullable in an instance, so retain both paths.
            if (side === 'left') return left;
            const valueType = isNullableType(resolvedLeft) ? resolvedLeft.baseType : left;
            // A struct literal fallback is typed against the left side's struct, so it keeps
            // that struct's name (and its prototype): `(p ?? { x: 1 }).g()`.
            if (isNullableType(resolvedLeft) &&
                (ast.isNamedStructConstructionExpression(node.right) || ast.isAnonymousStructConstructionExpression(node.right)) &&
                isStructType(this.typeUtils.resolveDeepIfReference(valueType)) &&
                this.typeUtils.isAssignable(right, valueType).success) {
                return valueType;
            }
            const common = this.commonTypeOfValues([node.left, node.right], [valueType, right]);
            return isErrorType(common) ? this.noCommonTypeAt(node, common, ErrorCode.TC_EXPR_NO_COMMON_TYPE) : common;
        }

        // Check for operator overloads on classes/interfaces FIRST
        // Classes/interfaces can override the return type of any operator
        const selection = this.operatorSelection(node);
        if (selection?.outcome.kind === 'resolved') return selection.result!;
        const failure = this.operatorFailure(node);
        if (failure) {
            this.recordTypeError(node, failure.message, failure.code);
            return this.typeFactory.createErrorType(failure.message, undefined, node);
        }
        const operatorOverload = this.resolveOperatorOverload(left, node.op, [right], node);
        if (operatorOverload) {
            return operatorOverload;
        }

        const numericBound = this.numericBoundOperand(node);
        if (numericBound) {
            return ['<', '>', '<=', '>=', '==', '!='].includes(node.op) ? this.typeFactory.createBoolType(node) : numericBound;
        }

        // Check for operator constraints on generic types
        const resolvedLeftForConstraint = this.typeUtils.resolveIfReference(left);
        const resolvedRightForConstraint = this.typeUtils.resolveIfReference(right);
        if (isGenericType(resolvedLeftForConstraint) || isGenericType(resolvedRightForConstraint)) {
            const constraintResult = this.findOperatorConstraint(node.op, resolvedLeftForConstraint, resolvedRightForConstraint, node);
            if (constraintResult) return constraintResult;
        }

        // Primitive fallback: comparison→bool, logical→bool, string concat→string,
        // arithmetic→common numeric, bitwise→common numeric
        const primitiveResult = computeBinaryResultType(node.op, left, right, this.typeUtils, this.typeFactory, node);
        if (primitiveResult) return primitiveResult;

        // An operand that never produces a value leaves nothing to operate on.
        if (isNeverType(this.typeUtils.resolveIfReference(left)) || isNeverType(this.typeUtils.resolveIfReference(right))) return left;
        // The operands do not take this operator: the validator reports it, and the value has no type.
        return this.typeFactory.createErrorType(
            `Operator '${node.op}' cannot be applied to '${left.toString()}' and '${right.toString()}'`, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    /**
     * A type parameter bounded by a union of numbers is an arithmetic or ordering operand
     * beside itself or beside an unsuffixed literal that adapts to every alternative.
     */
    numericBoundOperand(node: ast.BinaryExpression): GenericTypeDescription | undefined {
        const ops = ['+', '-', '*', '/', '%', '<', '>', '<=', '>=', '==', '!='];
        if (!ops.includes(node.op)) return undefined;
        const bound = (expr: ast.Expression): { generic: GenericTypeDescription; members: TypeDescription[] } | undefined => {
            const type = this.typeUtils.resolveIfReference(this.getType(expr));
            if (!isGenericType(type) || !type.constraint) return undefined;
            const constraint = this.typeUtils.resolveIfReference(type.constraint);
            if (!isUnionType(constraint)) return undefined;
            const members = constraint.types.map(t => this.typeUtils.resolveIfReference(t));
            return members.every(t => isNumericType(t)) ? { generic: type, members } : undefined;
        };
        const left = bound(node.left);
        const right = bound(node.right);
        if (left && right) return left.generic.declaration === right.generic.declaration ? left.generic : undefined;
        const side = left ?? right;
        const other = left ? node.right : node.left;
        if (!side || !this.unsuffixedNumericLiteral(other)) return undefined;
        return side.members.every(m => this.literalNumericKind(other, m) !== undefined) ? side.generic : undefined;
    }

    private inferUnaryExpression(node: ast.UnaryExpression): TypeDescription {
        const exprType = this.inferExpression(node.expr);
        if (isErrorType(exprType)) return exprType;

        // `a[-1u, 0u]` reads as a reverse index given extra indices. The index count is the
        // error (reported by the validator); the leading `-` is not an arithmetic negation.
        const container = node.$container;
        if (node.op === '-' && (ast.isIndexAccess(container) || ast.isIndexSet(container)) &&
            container.indexes.length > 1 && container.indexes[0] === node &&
            this.isBuiltinIndexable(this.inferExpression(container.expr))) {
            return exprType;
        }

        // Check for operator overloads on classes/interfaces FIRST
        // Classes/interfaces can override the return type of any operator (including !)
        const operatorOverload = this.resolveOperatorOverload(exprType, node.op, [], node);
        if (operatorOverload) {
            return operatorOverload;
        }

        // Check for operator constraints on generic types
        const resolvedExpr = this.typeUtils.resolveIfReference(exprType);
        if (isGenericType(resolvedExpr)) {
            const constraintResult = this.findOperatorConstraint(node.op, resolvedExpr, undefined, node);
            if (constraintResult) return constraintResult;
        }

        // # serialization operator: primitives/bool/string/null → string, else error
        if (node.op === '#') {
            const resolved = this.typeUtils.resolveIfReference(exprType);
            if (isNumericType(resolved) || resolved.kind === TypeKind.Bool ||
                isStringType(resolved) || isStringLiteralType(resolved) || isStringEnumType(resolved) || isEnumType(resolved) ||
                (isUnionType(resolved) && resolved.types.every(t => isStringLiteralType(this.typeUtils.resolveIfReference(t)))) ||
                resolved.kind === TypeKind.Null || isGenericType(resolved)) {
                return this.typeFactory.createStringType(node);
            }
            if (resolved.kind === TypeKind.Void) return this.voidOperand(node, 'it cannot be an operand');
            const msg = `Type '${resolved.toString()}' does not implement the '#' serialization operator.`;
            this.recordTypeError(node, msg, resolved.kind === TypeKind.Opaque ? ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC : ErrorCode.TC_SERIALIZE_NOT_IMPLEMENTED);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }

        // Primitive fallback: !→bool, unsigned negation→error, -/~→preserve type
        const primitiveResult = computeUnaryResultType(node.op, exprType, this.typeUtils, this.typeFactory, node);
        if (primitiveResult) return primitiveResult;

        // `-` and `~` on an operand that does not take them: the validator reports it, and the value has no type.
        if ((node.op === '-' || node.op === '~') && resolvedExpr.kind === TypeKind.Void) return this.voidOperand(node, 'it cannot be an operand');
        if ((node.op === '-' || node.op === '~') && !isNeverType(resolvedExpr) && !isGenericType(resolvedExpr) &&
            resolvedExpr.kind !== TypeKind.Any && resolvedExpr.kind !== TypeKind.Unset) {
            return this.typeFactory.createErrorType(
                `Operator '${node.op}' cannot be applied to '${exprType.toString()}'`, REPORTED_BY_VALIDATOR_CAUSE, node);
        }

        // Other unary operators preserve the type
        return exprType;
    }

    /**
     * Finds a matching operator constraint in the enclosing generic function/method/type declaration.
     * Walks up the AST to find operator constraints declared with the `||` syntax.
     *
     * @param operator The operator string (e.g., '+', '-', '!')
     * @param leftType The left operand type (or only operand for unary)
     * @param rightType The right operand type (undefined for unary)
     * @param node The expression node for context
     * @returns The result type if a matching constraint is found, undefined otherwise
     */
    findOperatorConstraint(
        operator: string,
        leftType: TypeDescription,
        rightType: TypeDescription | undefined,
        node: AstNode
    ): TypeDescription | undefined {
        let current: AstNode | undefined = node;
        while (current) {
            let constraints: ast.OperatorConstraint[] | undefined;

            if (ast.isFunctionDeclaration(current)) {
                constraints = current.operatorConstraints;
            } else if (ast.isClassMethod(current)) {
                constraints = current.method?.operatorConstraints;
            } else if (ast.isTypeDeclaration(current)) {
                constraints = current.operatorConstraints;
            } else if (ast.isStructPrototypeDeclaration(current)) {
                // Prototypes are siblings of the TypeDeclaration, not children.
                // Follow the target reference to pick up the type's operator constraints.
                const targetDecl = current.target?.ref;
                if (targetDecl && ast.isTypeDeclaration(targetDecl)) {
                    constraints = targetDecl.operatorConstraints;
                }
            } else if (ast.isLambdaExpression(current)) {
                // Lambdas don't have their own operator constraints, skip
            }

            if (constraints && constraints.length > 0) {
                for (const constraint of constraints) {
                    if (constraint.op !== operator) continue;

                    if (rightType !== undefined) {
                        // Binary constraint check
                        if (!constraint.isBinary || !constraint.leftType || !constraint.rightType) continue;

                        const constraintLeftType = this.getType(constraint.leftType);
                        const constraintRightType = this.getType(constraint.rightType);

                        if (this.typeUtils.areTypesEqual(leftType, constraintLeftType).success &&
                            this.typeUtils.areTypesEqual(rightType, constraintRightType).success) {
                            return this.getType(constraint.resultType);
                        }
                    } else {
                        // Unary constraint check
                        if (constraint.isBinary || !constraint.operandType) continue;

                        const constraintOperandType = this.getType(constraint.operandType);

                        if (this.typeUtils.areTypesEqual(leftType, constraintOperandType).success) {
                            return this.getType(constraint.resultType);
                        }
                    }
                }
            }

            current = current.$container;
        }

        return undefined;
    }

    /**
     * Resolves operator overloads for binary and unary expressions.
     *
     * **How it works:**
     * 1. Check if the LHS (left-hand side) type is a class or interface
     * 2. Find all methods with the operator name (e.g., '+', '-', '[]')
     * 3. Use the same resolution mechanism as function calls to find the best match
     * 4. Return the return type of the selected method
     *
     * **Example:**
     * ```
     * class Vector {
     *     fn +(other: Vector) -> Vector { ... }
     *     fn +(scalar: f32) -> Vector { ... }
     * }
     *
     * let v1: Vector = ...
     * let v2: Vector = ...
     * v1 + v2  // Resolves to Vector.+(Vector) -> Vector
     * v1 + 2.0 // Resolves to Vector.+(f32) -> Vector
     * ```
     *
     * @param lhsType Type of the left-hand side operand (or the only operand for unary)
     * @param operator The operator string (e.g., '+', '-', '!', '[]')
     * @param rhsTypes Array of right-hand side operand types (empty for unary operators)
     * @param node The expression node (for error reporting)
     * @returns The return type if an overload is found, undefined otherwise
     */
    private resolveOperatorOverload(
        lhsType: TypeDescription,
        operator: string,
        rhsTypes: TypeDescription[],
        node: AstNode,
        anyArity: boolean = false,
        checkOperands: boolean = false
    ): TypeDescription | undefined {
        const set = this.operatorMethodSet(lhsType, operator);
        if (!set) return undefined;

        // A union bound licenses the operator when every alternative defines it; the result
        // is the alternatives' results joined.
        if ('union' in set) {
            const results = set.union.types.map(t => this.resolveOperatorOverload(t, operator, rhsTypes, node, anyArity, true));
            if (results.some(r => r === undefined || isErrorType(r))) return undefined;
            const common = this.commonTypeOfValues(results.map(() => undefined), results as TypeDescription[]);
            return isErrorType(common) ? undefined : common;
        }
        const { methods, parameterType: resolveParamType } = set;
        const applySubstitutions = (method: MethodType) => set.result(method, () => rhsTypes);

        // Use the same resolution logic as function calls
        // Filter by argument count first; a rest group is spelled out for the operands (2.5.2.1)
        const argBasedCandidates = methods.flatMap(method => {
            const parameters = this.operatorParametersFor(method, rhsTypes.length);
            return parameters ? [{ method, parameters }] : [];
        });

        if (argBasedCandidates.length === 0 && !anyArity) {
            return undefined;
        }

        if (argBasedCandidates.length === 0) {
            // anyArity: no operator takes this many arguments; use the first one's type
            return applySubstitutions(methods[0]);
        }

        if (argBasedCandidates.length === 1 && !checkOperands) {
            return applySubstitutions(argBasedCandidates[0].method);
        }

        // Multiple candidates - find best match
        // First try exact match
        for (const { method, parameters } of argBasedCandidates) {
            if (parameters.slice(0, rhsTypes.length).every((param, index) => this.typeUtils.areTypesEqual(rhsTypes[index], resolveParamType(param.type)).success)) {
                return applySubstitutions(method);
            }
        }

        // Then try assignable match (a generic operator method is instantiated by its call); a
        // read-only operand meets a parameter without `mut` as its const view (`arg_receiver`)
        const receiving = (param: FunctionParameterType, index: number, type: TypeDescription) => this.typeUtils.argumentReceiver(rhsTypes[index], param, type);
        for (const { method, parameters } of argBasedCandidates) {
            const ownGenerics = (method.genericParameters ?? []).map(g => g.name);
            if (checkOperands && ownGenerics.length > 0) {
                const inferred = this.inferGenericsFromArguments(ownGenerics,
                    parameters.map(param => resolveParamType(param.type)), rhsTypes);
                if (parameters.slice(0, rhsTypes.length).every((param, index) => this.typeUtils.isAssignable(rhsTypes[index],
                    receiving(param, index, this.typeUtils.substituteGenerics(resolveParamType(param.type), inferred))).success)) {
                    return applySubstitutions(method);
                }
                continue;
            }
            if (checkOperands && parameters.some(param => containsGenericType(resolveParamType(param.type)))) {
                return applySubstitutions(method);
            }
            if (parameters.slice(0, rhsTypes.length).every((param, index) => this.typeUtils.isAssignable(rhsTypes[index], receiving(param, index, resolveParamType(param.type))).success)) {
                return applySubstitutions(method);
            }
        }

        // No matching overload found
        return undefined;
    }

    /**
     * The operator methods of one spelling that a receiver of `lhsType` has: a class's own and
     * its implementations', an interface's (through a type parameter's bound too) or a
     * struct prototype's, with the parameter type and the result each has for this receiver.
     * `union` when the receiver is a type parameter bounded by a union; undefined when the
     * receiver has no such methods.
     */
    private operatorMethodSet(lhsType: TypeDescription, operator: string):
        | { methods: MethodType[]; parameterType: (type: TypeDescription) => TypeDescription; result: (method: MethodType, operands: () => readonly TypeDescription[]) => TypeDescription }
        | { union: UnionTypeDescription }
        | undefined {
        // A const operand has the operators of its type; what it may call is a matter of permissions (3.7).
        lhsType = this.typeUtils.accessType(lhsType);
        // Resolve reference types first — use deep resolution so that multi-level aliases
        // like `type Z = Vec2` (Z_ref → Vec2_ref → StructTypeDescription) are fully unwrapped.
        let resolvedLhs = this.typeUtils.resolveDeepIfReference(lhsType);

        // Unwrap nullable types
        if (isNullableType(resolvedLhs)) {
            resolvedLhs = resolvedLhs.baseType;
        }

        // CRITICAL: Handle generic types with constraints for operator overloads
        // If LHS is a generic type parameter (e.g., T in fn<T: Addable>),
        // use its constraint for operator overload resolution
        // Example: T: Addable where Addable has fn +(other: Addable) -> Addable
        const boundReceiver = isGenericType(resolvedLhs) && resolvedLhs.constraint ? resolvedLhs : undefined;
        resolvedLhs = this.typeUtils.resolveDeepIfReference(this.typeUtils.resolveIfGeneric(resolvedLhs));

        if (boundReceiver && isUnionType(resolvedLhs)) return { union: resolvedLhs };

        // Keep track of generic substitutions if we have a reference type with concrete args
        let genericSubstitutions: Map<string, TypeDescription> | undefined;
        if (isReferenceType(lhsType)) {
            genericSubstitutions = this.buildGenericSubstitutions(lhsType);
        }

        // Check if it's a class, interface, or struct type (these can have operator overloads)
        const classType = isClassType(resolvedLhs) ? resolvedLhs : undefined;
        const interfaceType = this.typeUtils.asInterfaceType(resolvedLhs);
        const structType = isStructType(resolvedLhs) ? resolvedLhs : undefined;

        // For struct prototypes, extract the TypeDeclaration from the ORIGINAL lhsType
        // (before deep-resolution) so we look up the declared alias's prototype, not the
        // underlying struct's. e.g., `z1 + z2` where `z1: Z` uses `prototype Z`, not `prototype Vec2`.
        const structProtoDecl = isReferenceType(lhsType) && ast.isTypeDeclaration(lhsType.declaration)
            ? lhsType.declaration
            : undefined;

        // an implementation body: its own operators and those of the interfaces it requires (3.1.18)
        const implType = isImplementationType(resolvedLhs) ? resolvedLhs : undefined;

        if (!classType && !interfaceType && !structType && !implType) {
            return undefined;
        }

        // Add Self → LHS type to generic substitutions so Self in return types
        // is properly resolved (including when nested inside other types)
        if (!genericSubstitutions) {
            genericSubstitutions = new Map();
        }
        genericSubstitutions.set('Self', resolvedLhs);

        // Collect all methods with the operator name
        // Track per-method impl substitutions for generic impl operator methods
        const methods: MethodType[] = [];
        const methodImplSubstitutions: Map<MethodType, Map<string, TypeDescription>> = new Map();

        if (classType) {
            for (const method of classType.methods) {
                if (method.names.includes(operator)) {
                    methods.push(method);
                }
            }

            // Also check methods from impl blocks
            for (const implTypeDesc of classType.implementations) {
                let implRef = implTypeDesc;
                let resolvedImpl = implTypeDesc;

                if (isReferenceType(implRef)) {
                    resolvedImpl = this.resolveReference(implRef);
                }

                if (isImplementationType(resolvedImpl)) {
                    for (const method of resolvedImpl.methods) {
                        if (method.names.includes(operator)) {
                            methods.push(method);

                            // Build impl-level generic substitutions
                            // The impl reference may have generic args (e.g., DefaultCallBehavior<T>)
                            // that need class-level substitution applied first
                            if (isReferenceType(implRef) && implRef.genericArgs && implRef.genericArgs.length > 0) {
                                const implSubs = new Map<string, TypeDescription>();
                                const implRefSubstituted = genericSubstitutions && genericSubstitutions.size > 0
                                    ? this.typeUtils.substituteGenerics(implRef, genericSubstitutions)
                                    : implRef;
                                if (isReferenceType(implRefSubstituted)) {
                                    const subs = this.buildGenericSubstitutions(implRefSubstituted);
                                    if (subs) {
                                        for (const [k, v] of subs) {
                                            implSubs.set(k, v);
                                        }
                                    }
                                }
                                if (implSubs.size > 0) {
                                    methodImplSubstitutions.set(method, implSubs);
                                }
                            }
                        }
                    }
                }
            }
        }

        if (implType) {
            for (const method of [...implType.methods, ...this.implRequirementMethods(implType)]) {
                if (method.names.includes(operator)) methods.push(method);
            }
        }

        if (interfaceType) {
            // Effective signatures below already bind receiver Self. A second
            // name-based substitution would capture unrelated Self type arguments.
            genericSubstitutions.delete('Self');
            for (const method of this.typeUtils.collectAllInterfaceMethods(interfaceType)) {
                if (method.names.includes(operator)) {
                    methods.push(this.specializeBoundMethodSelf(method, interfaceType, boundReceiver));
                }
            }
        }

        if (structType && structProtoDecl) {
            const proto = this.getStructPrototypeMethods(structProtoDecl);
            if (proto) {
                for (const method of proto.methods) {
                    if (method.names.includes(operator)) {
                        methods.push(method);
                    }
                }
            }
        }

        if (methods.length === 0) {
            // No operator overload found
            return undefined;
        }

        const substitutions = genericSubstitutions;
        // Helper to apply both class-level and impl-level generic substitutions to a method's return type
        const result = (method: MethodType, operands: () => readonly TypeDescription[]): TypeDescription => {
            let returnType = method.returnType;
            // Apply impl-level substitutions first (e.g., impl's T → u32)
            const implSubs = methodImplSubstitutions.get(method);
            if (implSubs && implSubs.size > 0) {
                returnType = this.typeUtils.substituteGenerics(returnType, implSubs);
            }
            // Then apply class-level substitutions (includes Self → LHS type)
            if (substitutions.size > 0) {
                returnType = this.typeUtils.substituteGenerics(returnType, substitutions);
            }
            // A method with its own type parameters is instantiated by its operands (2.6.5)
            const own = (method.genericParameters ?? []).map(g => g.name);
            const rhsTypes = own.length > 0 ? operands() : [];
            if (own.length > 0 && rhsTypes.length > 0) {
                const params = method.parameters.map(p => substitutions.size > 0
                    ? this.typeUtils.substituteGenerics(p.type, substitutions) : p.type);
                const inferred = this.inferGenericsFromArguments(own, params, [...rhsTypes]);
                for (const name of own) {
                    const type = inferred.get(name);
                    if (!type || isNeverType(type) || isErrorType(type)) inferred.delete(name);
                }
                if (inferred.size > 0) returnType = this.typeUtils.substituteGenerics(returnType, inferred);
            }
            return returnType;
        };

        // Helper to substitute generics in a parameter type for matching
        const parameterType = (paramType: TypeDescription): TypeDescription =>
            substitutions.size > 0 ? this.typeUtils.substituteGenerics(paramType, substitutions) : paramType;

        return { methods, parameterType, result };
    }

    /**
     * Self in an interface method is the receiver interface; reached through a type parameter
     * bounded by it, a result that is `Self` or `Self?` is that type parameter.
     */
    private specializeBoundMethodSelf(method: MethodType, iface: TypeDescription, bound: GenericTypeDescription | undefined): MethodType {
        const specialized = this.typeUtils.specializeMethodSelf(method, iface);
        if (!bound) return specialized;
        const result = isNullableType(method.returnType) ? method.returnType.baseType : method.returnType;
        if (!isSelfType(result)) return specialized;
        return { ...specialized, returnType: this.typeUtils.specializeMethodSelf(method, bound).returnType };
    }

    /**
     * Determines the result type of `leftType op rightType` (or `op operandType` for unary)
     * without requiring an AST expression node. Used to resolve generic return types
     * from operator constraints at call sites.
     */
    public resolveOperatorResultType(
        operator: string,
        leftType: TypeDescription,
        rightType: TypeDescription | undefined,
        node: AstNode
    ): TypeDescription | undefined {
        if (rightType !== undefined) {
            // Binary operator
            // 1. Try class/interface operator overload
            const overload = this.resolveOperatorOverload(leftType, operator, [rightType], node);
            if (overload) return overload;

            // 2-6. Primitive fallbacks (shared with inferBinaryExpression)
            return computeBinaryResultTypeStrict(operator, leftType, rightType, this.typeUtils, this.typeFactory, node);
        } else {
            // Unary operator
            const overload = this.resolveOperatorOverload(leftType, operator, [], node);
            if (overload) return overload;

            // `#` gives the text of a value that has one (2.9.7)
            if (operator === '#') {
                const resolved = this.typeUtils.resolveIfReference(leftType);
                if (isNumericType(resolved) || resolved.kind === TypeKind.Bool || isStringType(resolved) ||
                    isStringLiteralType(resolved) || resolved.kind === TypeKind.Null) return this.typeFactory.createStringType(node);
            }

            // Primitive fallbacks (shared with inferUnaryExpression)
            return computeUnaryResultTypeStrict(operator, leftType, this.typeUtils, this.typeFactory, node);
        }
    }

    /**
     * Resolves still-`never` generic parameters by evaluating operator constraints.
     * For example, given `fn<U, V, W || (U + V) -> W>`, if U=string and V=u32 are
     * already inferred but W is `never`, this evaluates `string + u32 → string` and
     * sets W=string.
     */
    private resolveGenericsFromOperatorConstraints(
        constraints: ast.OperatorConstraint[],
        substitutions: Map<string, TypeDescription>,
        genericParamNames: string[],
        node: AstNode
    ): void {
        for (const constraint of constraints) {
            const resultType = this.getType(constraint.resultType);
            if (!isGenericType(resultType)) continue;
            if (!genericParamNames.includes(resultType.name)) continue;

            const currentValue = substitutions.get(resultType.name);
            if (currentValue && !isNeverType(currentValue)) continue;

            if (constraint.isBinary && constraint.leftType && constraint.rightType) {
                let leftType = this.getType(constraint.leftType);
                let rightType = this.getType(constraint.rightType);
                leftType = this.typeUtils.substituteGenerics(leftType, substitutions);
                rightType = this.typeUtils.substituteGenerics(rightType, substitutions);

                if (isGenericType(leftType) || isGenericType(rightType)) continue;
                if (isNeverType(leftType) || isNeverType(rightType)) continue;

                const resolved = this.resolveOperatorResultType(constraint.op, leftType, rightType, node);
                if (resolved) {
                    substitutions.set(resultType.name, resolved);
                }
            } else if (!constraint.isBinary && constraint.operandType) {
                let operandType = this.getType(constraint.operandType);
                operandType = this.typeUtils.substituteGenerics(operandType, substitutions);

                if (isGenericType(operandType) || isNeverType(operandType)) continue;

                const resolved = this.resolveOperatorResultType(constraint.op, operandType, undefined, node);
                if (resolved) {
                    substitutions.set(resultType.name, resolved);
                }
            }
        }
    }

    /**
     * Infers the type of member access expressions (e.g., `obj.field`, `arr.length`, `arr?.clone()`).
     * 
     * **This is the most critical method for generic type substitution.**
     * 
     * **How it works:**
     * 1. Infer the type of the base expression (`obj` in `obj.field`)
     * 2. Handle nullable member access (`?.`):
     *    - If base is nullable, unwrap to get inner type
     *    - Perform member lookup on inner type
     *    - Wrap result in nullable (since it may be null)
     * 3. If the base is a reference type with generic args (e.g., `Array<u32>`):
     *    - Extract the generic substitutions (T → u32)
     *    - Resolve to the actual type definition (Array)
     * 4. Look up the member in the appropriate place:
     *    - Arrays: check array prototype (length, slice, etc.)
     *    - Classes: check attributes and methods
     *    - Structs: check fields
     *    - Interfaces: check methods  
     * 5. Apply generic substitutions to the member's type
     * 6. If using `?.`, wrap final result in nullable
     * 7. Return the fully resolved type
     * 
     * **Generic substitution example:**
     * ```
     * arr: Array<u32>
     * arr.clone() where clone is defined as: fn clone() -> Array<T>
     * 
     * 1. Base type: ReferenceType { Array, genericArgs: [u32] }
     * 2. Substitutions: { T → u32 }
     * 3. Member type: fn() -> Array<T>
     * 4. After substitution: fn() -> Array<u32>  ✅
     * ```
     * 
     * **Nullable member access example:**
     * ```
     * arr?: Array<u32>
     * arr?.clone()
     * 
     * 1. Base type: NullableType { baseType: Array<u32> }
     * 2. Using ?.  → Unwrap: Array<u32>
     * 3. Member type: fn() -> Array<u32>
     * 4. Wrap result: fn() -> Array<u32>?  ✅
     * ```
     * 
     * **Why this matters:**
     * - Without substitution: hover shows `fn() -> Array<T>` (generic)
     * - With substitution: hover shows `fn() -> Array<u32>` (concrete)
     * - With `?.`: hover shows nullable result type
     * 
     * @param node MemberAccess AST node (`base.member` or `base?.member`)
     * @returns Type of the accessed member with generics substituted (and wrapped in nullable if using `?.`)
     */
    /**
     * A class member reached from the wrong side (2.9.13): an instance member through the
     * class's name (member.instance-through-type), or a static member through a value
     * (member.static-through-value). The member scope offers each side its own members, so
     * such a name does not link; this names the rule instead of member.unknown.
     */
    wrongSideMember(node: ast.MemberAccess, memberName: string): { message: string; code: ErrorCode } | undefined {
        if (!memberName || !node.expr) return undefined;
        let receiver = this.typeUtils.resolveIfReference(this.typeUtils.accessType(this.getType(node.expr)));
        if (isNullableType(receiver)) receiver = this.typeUtils.resolveIfReference(receiver.baseType);
        const named = (members: AstNode[]) => members.some(m => ast.isClassMethod(m) ? m.method.names.includes(memberName)
            : ast.isImplementationMethodDecl(m) ? m.method.names.includes(memberName)
            : 'name' in m && m.name === memberName);
        const typeName = this.typeNameReceiver(node.expr);
        if (typeName && !isMetaClassType(receiver)) {
            if (!named(this.getIdentifiableFields(this.typeFactory.createReferenceType(typeName, [], node.expr)))) return undefined;
            return {
                message: `'${memberName}' is a member of a value of '${typeName.name}': it is not reached through the type's name`,
                code: ErrorCode.TC_MEMBER_INSTANCE_THROUGH_TYPE
            };
        }
        if (isMetaClassType(receiver)) {
            if (!named(this.getIdentifiableFields(receiver.baseClass))) return undefined;
            return {
                message: `'${memberName}' is an instance member: it is reached through a value of the class, not through the class's name`,
                code: ErrorCode.TC_MEMBER_INSTANCE_THROUGH_TYPE
            };
        }
        if (isClassType(receiver) && receiver.node && ast.isClassType(receiver.node)) {
            const statics: AstNode[] = [...receiver.node.attributes.filter(a => a.isStatic), ...receiver.node.methods.filter(m => m.isStatic)];
            if (!named(statics)) return undefined;
            return {
                message: `'${memberName}' is a static member: it is reached through the class's name, not through a value`,
                code: ErrorCode.TC_MEMBER_STATIC_THROUGH_VALUE
            };
        }
        return undefined;
    }

    /**
     * The type declaration a receiver expression names, when it is a type with no static
     * side (a struct, an array, a string or a basic type): its members belong to its values.
     */
    typeNameReceiver(expr: ast.Expression): ast.TypeDeclaration | undefined {
        const ref = ast.isQualifiedReference(expr) ? expr.reference?.ref : ast.isMemberAccess(expr) ? expr.element?.ref : undefined;
        if (!ast.isTypeDeclaration(ref)) return undefined;
        const definition = this.typeUtils.resolveDeepIfReference(this.getType(ref));
        const valueOnly = isStructType(definition) || isArrayType(definition) || isStringType(definition) ||
            isPrimitiveType(definition) || isJoinType(definition);
        return valueOnly ? ref : undefined;
    }

    /**
     * A member that does not exist: TCE016 — or, when the receiver is always `null`,
     * TCE070 (no member can be read from it at all).
     */
    /**
     * The member `node` names. While its own reference is being linked (its type is asked
     * again from the body or initializer the linker went through), the member of a class is
     * found by name, and the type computed from it is kept only until the document is linked.
     */
    private linkedMember(node: ast.MemberAccess, baseType: TypeDescription): AstNode | undefined {
        try {
            return node.element.ref;
        } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('Cyclic reference resolution')) throw error;
        }
        this.provisional = true;
        const host = isMetaClassType(baseType) ? baseType.baseClass : baseType;
        if (!isClassType(host) || !host.node || !ast.isClassType(host.node)) return undefined;
        const isStatic = isMetaClassType(baseType);
        const name = node.element.$refText;
        return host.node.attributes.find(a => a.name === name && !!a.isStatic === isStatic)
            ?? host.node.methods.find(m => !!m.isStatic === isStatic && m.method?.names.includes(name));
    }

    private memberNotFound(node: ast.MemberAccess, memberName: string): TypeDescription {
        // A member read while its own name is being linked (a cycle) is not known yet: the
        // type is computed again once the document is linked, and reported then.
        if (this.provisional) return this.typeFactory.createErrorType(`Member '${memberName}' is not linked yet`, REPORTED_BY_VALIDATOR_CAUSE, node);
        const wrongSide = this.wrongSideMember(node, memberName);
        if (wrongSide) return this.typeFactory.createErrorType(wrongSide.message, REPORTED_BY_VALIDATOR_CAUSE, node);
        const receiver = this.typeUtils.resolveIfReference(this.getType(node.expr));
        if (this.isImplementationReceiver(receiver)) {
            // An implementation body sees only its declared requirements and provided
            // methods; an undeclared host member is not reachable (3.1.18).
            const message = `Member '${memberName}' is not a declared requirement or provided method of this implementation; ` +
                `an implementation that needs another host capability declares it as an attribute or interface requirement`;
            if (!this.getTypeDiagnostics(node).some(d => d.message === message)) {
                this.recordTypeError(node, message, ErrorCode.TC_IMPL_UNKNOWN_MEMBER);
            }
            return this.typeFactory.createErrorType(message, undefined, node);
        }
        const base = isNullableType(receiver) ? this.typeUtils.resolveIfReference(receiver.baseType) : receiver;
        const [message, code] = receiver.kind === TypeKind.Null
            ? [`Member access on a value that is always null: '${memberName}' cannot be read`, ErrorCode.TC_NULLABLE_ACCESSED_WITHOUT_OPTIONAL_CHAINING]
            : isProcessType(base) && base.isShared && memberName === 'mb'
            ? [`The mailbox of a shared handle is local to its class: only a 'when' posts to it (3.10.4)`, ErrorCode.TC_LOCAL_METHOD_ACCESS_OUTSIDE_CLASS]
            : [`Member '${memberName}' not found`, ErrorCode.TC_MEMBER_NOT_FOUND];
        this.recordTypeError(node, message, code);
        return this.typeFactory.createErrorType(message, undefined, node);
    }

    private inferMemberAccess(node: ast.MemberAccess): TypeDescription {
        if (this.isInvalidBuilderTarget(node)) {
            return this.typeFactory.createErrorType(`Not the send of a channel or a sender`, REPORTED_BY_VALIDATOR_CAUSE, node);
        }
        const receiverType = this.inferExpression(node.expr);
        let baseType = this.typeUtils.accessType(receiverType);
        if (isErrorType(baseType)) return baseType;
        if (baseType.kind === TypeKind.Void) return this.voidOperand(node, 'it has no members');
        const memberName = node.element?.$refText || '';
        // Parser recovery (`x.` with no name yet) leaves no member reference. The parser has
        // already reported it, so this is not a member-not-found.
        if (!node.element) {
            return this.typeFactory.createErrorType('Member access has no member name (parse error)', PARSE_RECOVERY_CAUSE, node);
        }

        // Track if the base is nullable (for optional chaining propagation)
        // In TypeScript, a?.b.c.e means all accesses after a?. are nullable
        let baseIsNullable = false;

        // If base type is nullable, unwrap it for member lookup. Only an optional chain makes the
        // member nullable: `x.f` on a nullable `x` is an error of its own (member.nullable-receiver),
        // and the member keeps its type so nothing follows from it (Appendix A).
        if (isNullableType(baseType)) {
            baseIsNullable = node.isNullable || this.hasOptionalChaining(node.expr);
            baseType = baseType.baseType;
        }

        // CRITICAL: Handle generic types with constraints
        // If base type is a generic type parameter (e.g., T in fn<T: ComparableObject>),
        // use its constraint for member access resolution
        // Example: T: ComparableObject → T.eq() resolves to ComparableObject.eq()
        const boundReceiver = isGenericType(baseType) && baseType.constraint ? baseType : undefined;
        baseType = this.typeUtils.resolveIfGeneric(baseType);

        // A Self value inside a class is that class; inside an implementation it offers
        // what `this` offers, the declared requirements and provided methods (3.1.19).
        if (isSelfType(baseType)) {
            baseType = this.selfContextType(baseType) ?? baseType;
        }

        // Keep track of generic substitutions if we have a reference type with concrete args
        let genericSubstitutions: Map<string, TypeDescription> | undefined;

        // Track the TypeDeclaration used to annotate the base expression so we can look up
        // prototype methods using the declared type (not the resolved struct). This preserves
        // alias identity: `prototype Z` methods are only accessible on values declared as `Z`,
        // not on values declared as `Vec2` even though `type Z = Vec2`.
        let protoLookupDecl: ast.TypeDeclaration | undefined;

        // CRITICAL FIX: Check if reference type points to a class or impl being inferred BEFORE resolving
        // This prevents triggering full inference of nested classes/impls during member access
        if (isReferenceType(baseType)) {
            const refDecl = baseType.declaration;

            // Check if this reference points to a class currently being inferred
            if (refDecl && ast.isTypeDeclaration(refDecl) && ast.isClassType(refDecl.definition)) {
                const targetClassNode = refDecl.definition;
                if (this.inferringClasses.has(targetClassNode)) {
                    // The referenced class is currently being inferred
                    // Get its partial type directly from the cache (which includes stub methods)
                    const partialClassType = this.getType(targetClassNode);
                    if (isClassType(partialClassType)) {
                        // Build generic substitutions for the partial type
                        genericSubstitutions = this.buildGenericSubstitutions(baseType);

                        // Apply substitutions to the partial class type
                        if (genericSubstitutions && genericSubstitutions.size > 0) {
                            baseType = this.typeUtils.substituteGenerics(partialClassType, genericSubstitutions);
                        } else {
                            baseType = partialClassType;
                        }

                        // Now continue with member lookup on the partial type
                        // This will use the stub methods, preventing the cycle
                    }
                } else {
                    // Normal case: resolve the reference fully
                    const refType = baseType;
                    genericSubstitutions = this.buildGenericSubstitutions(refType);
                    baseType = this.resolveAndSubstituteReference(refType);
                }
            }
            // Check if this reference points to an implementation type currently being inferred
            else if (refDecl && ast.isTypeDeclaration(refDecl) && ast.isImplementationType(refDecl.definition)) {
                const targetImplNode = refDecl.definition;
                if (this.inferringImplementations.has(targetImplNode)) {
                    // The referenced implementation type is currently being inferred
                    // Get its partial type directly from the cache (which includes stub methods)
                    const partialImplType = this.getType(targetImplNode);
                    if (isImplementationType(partialImplType)) {
                        // Build generic substitutions for the partial type
                        genericSubstitutions = this.buildGenericSubstitutions(baseType);

                        // Apply substitutions to the partial impl type
                        if (genericSubstitutions && genericSubstitutions.size > 0) {
                            baseType = this.typeUtils.substituteGenerics(partialImplType, genericSubstitutions);
                        } else {
                            baseType = partialImplType;
                        }

                        // Now continue with member lookup on the partial type
                        // This will use the stub methods, preventing the cycle
                    }
                } else {
                    // Normal case: resolve the reference fully
                    const refType = baseType;
                    genericSubstitutions = this.buildGenericSubstitutions(refType);
                    baseType = this.resolveAndSubstituteReference(refType);
                }
            }
            else {
                // Not a class or impl reference — could be a struct prototype target.
                // Save the TypeDeclaration BEFORE resolving so prototype lookup uses the
                // declared alias (Z, Pt, ...) not the underlying struct type.
                const refType = baseType;
                if (ast.isTypeDeclaration(refType.declaration)) {
                    protoLookupDecl = refType.declaration;
                }
                genericSubstitutions = this.buildGenericSubstitutions(refType);
                baseType = this.resolveAndSubstituteReference(refType);
            }
        }

        // If we resolved a type alias (e.g., type Z = Vec2), one step gives ReferenceType(Vec2)
        // rather than the struct directly. Deep-resolve to reach the struct, while keeping
        // protoLookupDecl fixed on the original alias so prototype lookup stays correct.
        if (protoLookupDecl && isReferenceType(baseType)) {
            baseType = this.typeUtils.resolveDeepIfReference(baseType);
        }

        // If base type is a variant constructor type (e.g., Option<u32>.Some), extract generic substitutions
        if (isVariantConstructorType(baseType)) {
            const constructorType = baseType;
            // Create a temporary reference type to use the helper method
            if (constructorType.variantDeclaration && constructorType.genericArgs.length > 0) {
                const tempRef = this.typeFactory.createReferenceType(
                    constructorType.variantDeclaration,
                    constructorType.genericArgs,
                    constructorType.node
                );
                genericSubstitutions = this.buildGenericSubstitutions(tempRef);
            }
        }

        // If the base resolved to a generic CLASS instance carrying concrete
        // generic args (e.g. a `Self`-returning method on Box<string> produced a
        // resolved ClassType, not a ReferenceType), recover {param -> arg} from it.
        // The reference path above only builds substitutions for ReferenceType
        // receivers, so without this a chained call on such a value leaves the
        // method's params on the class generics (V) unsubstituted — surfacing as
        // "X is not assignable to V". Mirrors the variant-constructor case above.
        if (!genericSubstitutions && isClassType(baseType) && baseType.genericArgs.length > 0) {
            const classNode = baseType.node;
            const typeDecl = classNode?.$container;
            if (typeDecl && ast.isTypeDeclaration(typeDecl) && typeDecl.genericParameters && typeDecl.genericParameters.length > 0) {
                const subs = new Map<string, TypeDescription>();
                typeDecl.genericParameters.forEach((p: ast.GenericType, i: number) => {
                    if (i < baseType.genericArgs.length) {
                        subs.set(p.name, baseType.genericArgs[i]);
                    }
                });
                if (subs.size > 0) {
                    genericSubstitutions = subs;
                }
            }
        }

        // Add Self → baseType substitution for types that support Self.
        // This ensures Self is resolved in all member access paths uniformly.
        if (isClassType(baseType) || isInterfaceType(baseType) || isImplementationType(baseType)) {
            if (!genericSubstitutions) {
                genericSubstitutions = new Map();
            }
            genericSubstitutions.set('Self', baseType);
        }

        // Concurrency types: substitute prototype method generic T with the container's type parameter.
        // e.g., process<u32>.await() → prototype has fn await<T>() -> (T, ProcessStatus),
        //        substitute T → u32 to get fn() -> (u32, ProcessStatus)
        if (isArrayType(baseType)) {
            if (!genericSubstitutions) genericSubstitutions = new Map();
            genericSubstitutions.set('T', baseType.elementType);
        } else if (isProcessType(baseType)) {
            if (baseType.isShared && memberName === 'p' && node.element?.ref) {
                const owner = this.typeFactory.createProcessType(baseType.valueType, node);
                return node.isNullable || baseIsNullable ? this.typeFactory.createNullableType(owner, node) : owner;
            }
            if (!genericSubstitutions) genericSubstitutions = new Map();
            genericSubstitutions.set('T', baseType.valueType);
        } else if (isChannelType(baseType)) {
            if (!genericSubstitutions) genericSubstitutions = new Map();
            genericSubstitutions.set('T', baseType.elementType);
        } else if (isSenderType(baseType)) {
            if (!genericSubstitutions) genericSubstitutions = new Map();
            genericSubstitutions.set('T', baseType.elementType);
        } else if (isReceiverType(baseType)) {
            if (!genericSubstitutions) genericSubstitutions = new Map();
            genericSubstitutions.set('T', baseType.elementType);
        }

        // Variable to hold the resolved member type
        let memberType: TypeDescription | undefined;

        // CRITICAL FIX: Resolve from type when we're inferring METHOD bodies
        // This prevents Langium's linker cycle detection when accessing class/impl members
        // during method inference. For normal cases, we use Langium's ref which handles overloads correctly.
        const isInMethodInferenceContext = this.inferringMethods.size > 0 || this.inferringImplMethods.size > 0;

        if (isClassType(baseType) && isInMethodInferenceContext) {
            // We're accessing a member of a class type while inferring ANY class
            // Resolve directly from the type to avoid Langium's cycle detection

            // Check attributes first
            const attribute = baseType.attributes.find(a => a.name === memberName);
            if (attribute) {
                memberType = attribute.type;
                // Apply generic substitutions if we have them
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                // Wrap in nullable if using optional chaining (BNT v2: basic
                // types are wrapped too — the chain may still produce null)
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }

            // Check methods - note: may return stub methods during inference
            const method = baseType.methods.find(m => m.names.includes(memberName));
            if (method) {
                // Convert method to function type
                memberType = this.typeFactory.createFunctionType(
                    method.parameters,
                    method.returnType,
                    'fn',
                    method.genericParameters,
                    method.node
                );
                // Apply generic substitutions if we have them
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                // Wrap in nullable if using optional chaining (BNT v2: basic
                // types are wrapped too — the chain may still produce null)
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }

            // Member not found in the class type
            return this.memberNotFound(node, memberName);
        }

        // Handle implementation types during method inference
        if (isImplementationType(baseType) && isInMethodInferenceContext) {
            // We're accessing a member of an impl type while inferring ANY impl
            // Resolve directly from the type to avoid Langium's cycle detection

            // Check attributes first
            const attribute = baseType.attributes.find(a => a.name === memberName);
            if (attribute) {
                memberType = attribute.type;
                // Apply generic substitutions if we have them
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                // Wrap in nullable if using optional chaining (BNT v2: basic
                // types are wrapped too — the chain may still produce null)
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }

            // Check methods - note: may return stub methods during inference
            const method = baseType.methods.find(m => m.names.includes(memberName));
            if (method) {
                // Convert method to function type
                memberType = this.typeFactory.createFunctionType(
                    method.parameters,
                    method.returnType,
                    'fn',
                    method.genericParameters,
                    method.node
                );
                // Apply generic substitutions if we have them
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                // Wrap in nullable if using optional chaining (BNT v2: basic
                // types are wrapped too — the chain may still produce null)
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }

            // Methods promised by the interface requirements, own and inherited (3.1.18),
            // unless an impl method with the same signature shadows them.
            const requirement = this.implRequirementMethods(baseType).find(m =>
                m.names.includes(memberName) && !this.isInterfaceMethodShadowedByImpl(m, baseType.methods));
            if (requirement) {
                memberType = this.typeFactory.createFunctionType(
                    requirement.parameters,
                    requirement.returnType,
                    'fn',
                    requirement.genericParameters,
                    requirement.node
                );
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }

            // Member not found in the impl type or its interfaces
            return this.memberNotFound(node, memberName);
        }

        // For impl types (even outside method inference context), check interface methods
        // This handles the case where we access interface methods from impl instances
        if (isImplementationType(baseType)) {
            const implType = baseType;
            const requirement = this.implRequirementMethods(implType).find(m =>
                m.names.includes(memberName) && !this.isInterfaceMethodShadowedByImpl(m, implType.methods) &&
                (!node.element.ref || m.node === node.element.ref));
            if (requirement?.node) {
                // the requirement as the implementation's interface gives it: `impl J<string>` makes `get(x: X)` take a string
                const declared = this.getType(requirement.node);
                memberType = isFunctionType(declared)
                    ? this.typeFactory.createFunctionType([...requirement.parameters], requirement.returnType, declared.fnType, declared.genericParameters, declared.node)
                    : declared;
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(memberType)) {
                        memberType = this.typeFactory.createNullableType(memberType, node);
                    }
                }
                return memberType;
            }
        }

        // When the base is a struct type (e.g., from a substituted generic field like `d.pos`
        // where `pos: {x: T, y: T}` was substituted to `{x: u32, y: u32}`), look up fields
        // directly from the struct type. Langium's linker would resolve to the ORIGINAL
        // StructField AST node (with type T), losing the generic substitution.
        if (isStructType(baseType)) {
            const field = baseType.fields.find(f => f.name === memberName);
            if (field) {
                // the struct is already the instance: substituting again would capture a type
                // argument that names a parameter of the same name (`Holder<T[]>` in `fn f<T>`)
                let fieldType = field.type;
                if (node.isNullable || baseIsNullable) {
                    if (!isNullableType(fieldType)) {
                        fieldType = this.typeFactory.createNullableType(fieldType, node);
                    }
                }
                return fieldType;
            }

            // Field not found — check prototype methods.
            // Use the TypeDeclaration that the value was declared with (protoLookupDecl),
            // preserving alias identity: `prototype Z` is only found for `z: Z`, not for `v: Vec2`.
            const proto = protoLookupDecl ? this.getStructPrototypeMethods(protoLookupDecl) : undefined;
            if (proto) {
                const method = proto.methods.find(m => m.names.includes(memberName));
                if (method) {
                    let memberType: TypeDescription = this.typeFactory.createFunctionType(
                        method.parameters,
                        method.returnType,
                        'fn',
                        method.genericParameters,
                        method.node
                    );
                    if (genericSubstitutions && genericSubstitutions.size > 0) {
                        memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                    }
                    if (node.isNullable || baseIsNullable) {
                        if (!isNullableType(memberType)) {
                            memberType = this.typeFactory.createNullableType(memberType, node);
                        }
                    }
                    return memberType;
                }
            }
        }

        // Normal case: Get the target node via Langium's linker (handles overload resolution)
        const targetRef = this.linkedMember(node, baseType);
        if (!targetRef) {
            // An overload resolution failure is reported once, with the linking errors.
            if (isOverloadLinkingError(node.element.error)) {
                return this.typeFactory.createErrorType(node.element.error.message, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            return this.memberNotFound(node, memberName);
        }

        /**
         * CRITICAL FIX: Look up interface methods from the substituted type, not the AST.
         *
         * **Why this is needed:**
         * When accessing methods on interfaces with generic supertypes, we must use the
         * already-substituted baseType instead of getting the method from the original AST node.
         * The AST node has the original generic type (e.g., `T`), but the baseType has been
         * substituted with concrete types (e.g., `string`).
         *
         * **Example:**
         * ```
         * type Serializable<T> = interface {
         *     fn serialize() -> T
         * }
         * type Entity = Drawable & Serializable<string>
         * let e: Entity = ...
         * e.serialize()  // Should return `string`, not `T`
         * ```
         *
         * **What happens:**
         * 1. baseType is `JoinType{Drawable, Serializable<string>}` (already substituted)
         * 2. We find `serialize()` method in `Serializable<string>`
         * 3. Method's return type is `string` (substituted), not `T` ✓
         *
         * **Recursive supertype handling:**
         * We also recursively search through interface supertypes, handling cases where
         * supertypes are themselves generic references (e.g., `interface Foo extends Bar<T>`).
         * For each supertype reference, we:
         * 1. Extract its generic arguments
         * 2. Resolve the reference to get the actual interface definition
         * 3. Substitute generics in the resolved interface
         * 4. Search for the method recursively
         */
        const baseInterface = this.typeUtils.asInterfaceType(baseType);
        if (baseInterface && ast.isMethodHeader(targetRef)) {
            // Every overload named `memberName` in the interface hierarchy: an inherited
            // overload with a different parameter list is retained next to the child's
            // (3.1.16), reached through generic and plain parent references alike.
            const collectMethodsInInterface = (iface: InterfaceTypeDescription): MethodType[] =>
                this.typeUtils.collectInterfaceRequirementSources(iface)
                    .map(source => source.method)
                    .filter(m => m.names.includes(memberName));

            const overloads = collectMethodsInInterface(baseInterface);
            // Default to the overload the linker resolved into `targetRef` (mirrors
            // the class path's `getType(targetRef)`); for a non-generic exact call
            // that is the correct overload, so the call's parameter/return types
            // match the selected signature. Fall back to the first declared overload
            // when the linker-resolved node isn't in the collected set.
            let method: MethodType | undefined =
                overloads.find(m => m.node === targetRef) ?? overloads[0];

            // Overload-over-generic dispatch (mirrors the free-function path in
            // inferTypePreservingOverloadOverGeneric): for an overloaded interface
            // method called with an argument that tracks an abstract union-
            // constrained generic `T: f32 | f64` (directly `T` or nested `T[]`),
            // link-time resolution froze `targetRef` to the FIRST declared overload
            // — rejecting the abstract arg (f32-first) or silently mis-binding the
            // widest member (f64-first). When the overload set is type-preserving
            // for `T`, keep the call's parameter/return types tracking `T` so the
            // static check passes and each monomorphization re-dispatches correctly.
            if (overloads.length >= 2 && ast.isFunctionCall(node.$container) && node.$container.expr === node) {
                const preservedMethod = this.selectTypePreservingOverloadMethod(
                    node.$container, overloads
                );
                if (preservedMethod) {
                    method = preservedMethod;
                }
            }

            if (method) {
                method = this.specializeBoundMethodSelf(method, baseInterface, boundReceiver);
                memberType = this.typeFactory.createFunctionType(
                    method.parameters,
                    method.returnType,
                    'fn',
                    method.genericParameters,
                    method.node ?? targetRef
                );
                // Apply Self → interfaceType (and any other generic substitutions)
                if (genericSubstitutions && genericSubstitutions.size > 0) {
                    memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                }
            }
        }

        // Overloaded CLASS-method call over an abstract generic argument: the
        // member-access analogue of the interface branch above (and of the
        // free-function inferTypePreservingOverloadOverGeneric). The linker froze
        // `targetRef` to the first/widest overload; when the receiver class has 2+
        // overloads of this name and the overload set is type-preserving for `T`,
        // select the per-monomorph-correct overload so the call's parameter/return
        // types track `T`. (Codegen re-resolves the concrete overload per monomorph
        // via reResolveMethodOverloadUnderSubstitution.)
        if (!memberType && isClassType(baseType) && ast.isClassMethod(targetRef)
            && ast.isFunctionCall(node.$container) && node.$container.expr === node) {
            const sameName = baseType.methods.filter(m => m.names.includes(memberName));
            if (sameName.length >= 2) {
                const preservedMethod = this.selectTypePreservingOverloadMethod(node.$container, sameName);
                if (preservedMethod) {
                    memberType = this.typeFactory.createFunctionType(
                        preservedMethod.parameters,
                        preservedMethod.returnType,
                        'fn',
                        preservedMethod.genericParameters,
                        preservedMethod.node ?? targetRef
                    );
                    if (genericSubstitutions && genericSubstitutions.size > 0) {
                        memberType = this.typeUtils.substituteGenerics(memberType, genericSubstitutions);
                    }
                }
            }
        }

        // If we didn't find it in the interface, fall back to getting from AST
        if (!memberType) {
            let targetType = this.getType(targetRef);

            // Check if this method comes from an impl block and apply impl generic substitutions
            // This handles cases like: impl Default3DImpl<vec3>(pos, scale, rot)
            // where methods should have T substituted with vec3
            // An adopted static method reached through the host's name takes the same
            // adoption arguments (3.1.18.4).
            const hostClass = isClassType(baseType) ? baseType
                : isMetaClassType(baseType) ? baseType.baseClass : undefined;
            if (ast.isClassMethod(targetRef) && hostClass) {
                const methodNode = targetRef;
                const implTypeNode = methodNode.$container;

                // Check if this method is from an impl block (not directly in a class)
                if (implTypeNode && ast.isImplementationType(implTypeNode)) {
                    const classNode = hostClass.node;
                    if (classNode && ast.isClassType(classNode)) {
                        // Find the ClassImplementationMethodDecl that references this impl
                        for (const implDecl of classNode.implementations ?? []) {
                            const implRefType = this.getType(implDecl.type);

                            // Check if this impl reference points to our impl type
                            if (isReferenceType(implRefType)) {
                                const resolvedImplType = this.resolveReference(implRefType);
                                if (isImplementationType(resolvedImplType) && resolvedImplType.node === implTypeNode) {
                                    // Found the matching impl declaration in the class!
                                    // The impl reference may have generic args that are still
                                    // class-level generics (e.g., DefaultGenericImpl<T> where T
                                    // is the class's generic param). Apply class-level substitutions
                                    // to the impl reference first so the args become concrete
                                    // (e.g., DefaultGenericImpl<u32>), then build impl substitutions.
                                    let effectiveImplRef = implRefType;
                                    if (genericSubstitutions && genericSubstitutions.size > 0) {
                                        const substituted = this.typeUtils.substituteGenerics(implRefType, genericSubstitutions);
                                        if (isReferenceType(substituted)) {
                                            effectiveImplRef = substituted;
                                        }
                                    }
                                    const implSubstitutions = this.buildGenericSubstitutions(effectiveImplRef);

                                    // Merge impl substitutions with existing substitutions
                                    if (implSubstitutions && implSubstitutions.size > 0) {
                                        if (!genericSubstitutions) {
                                            genericSubstitutions = implSubstitutions;
                                        } else {
                                            for (const [key, value] of implSubstitutions) {
                                                genericSubstitutions.set(key, value);
                                            }
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            // Apply generic substitutions if we have them (e.g., T -> u32 in Array<u32>)
            if (genericSubstitutions) {
                memberType = this.typeUtils.substituteGenerics(targetType, genericSubstitutions);
            } else {
                memberType = targetType;
            }
        }

        // Post process the member type
        // If the element is a type-decl, we wrap it in a meta type!
        if (ast.isTypeDeclaration(targetRef)) {
            if (isReferenceType(memberType)) {
                const named = this.typeUtils.resolveDeepIfReference(memberType);
                if (isVariantType(named)) memberType = named;
            }
            if (isVariantType(memberType)) {
                memberType = this.typeFactory.createMetaVariantType(memberType);
            }
            else if (isVariantConstructorType(memberType)) {
                memberType = this.typeFactory.createMetaVariantConstructorType(memberType, [], targetRef);
            }
            else if (isEnumType(memberType)) {
                memberType = this.typeFactory.createMetaEnumType(memberType, targetRef);
            }
            else if (isClassType(memberType)) {
                memberType = this.typeFactory.createMetaClassType(memberType, targetRef);
            }
        }

        // Wrap in nullable if:
        // 1. Current node uses optional chaining (?.)
        // 2. OR base was nullable (propagate nullability through chain: a?.b.c → c is nullable)
        // BNT v2: basic types are wrapped too (the chain may still produce null).
        if (node.isNullable || baseIsNullable) {
            if (!isNullableType(memberType)) {
                memberType = this.typeFactory.createNullableType(memberType, node);
            }
        }
        return memberType;
    }

    /**
     * Type-preserving overload over an abstract generic argument.
     *
     * For a call like `tag(x)` / `add(x, y)` made INSIDE a generic
     * `fn g<T: f32 | f64>(...)` where the argument(s) have the abstract generic
     * type `T`, link-time overload resolution cannot pick an exact overload (no
     * candidate has parameter type `T`) and falls back to assignability, freezing
     * the widest member (f64). That makes the call's inferred type a concrete
     * member, which then (a) fails an explicit `-> T` return check and (b) pins
     * every monomorphization's return type to the wrong member.
     *
     * When the overload set is "type-preserving" for `T` — for each constraint
     * member `M`, substituting `T := M` into the call's argument types matches
     * exactly one candidate whose return type is `M` — the result genuinely
     * tracks `T`. This covers `T` passed directly (`tag(x: T)`) and `T` nested
     * in an argument (`tag(a: T[])`, the elementwise-kernel pattern). In that
     * case return `T` so the call is typed `T`.
     *
     * Returns undefined when the pattern does not apply, leaving normal
     * (frozen-overload) inference untouched.
     */
    private inferTypePreservingOverloadOverGeneric(node: ast.FunctionCall): TypeDescription | undefined {
        const dispatch = this.resolveUnionOverloadDispatch(node);
        return dispatch?.kind === 'resolved' ? dispatch.returnType : undefined;
    }

    /**
     * Per-member overload dispatch for a call to an OVERLOADED FREE FUNCTION made
     * with an argument of a union-constrained generic type `T: A | B | …`
     * (directly, or nested as `T[]` / `T?`).
     *
     * No overload has a parameter of type `T`, so the call is resolved once per
     * constraint member `M`: substitute `T := M` into the argument types and pick
     * the overload those arguments select — an exact match first, otherwise the
     * single overload they are assignable to (a class or interface member reaches
     * an overload whose parameter it satisfies, e.g. `Hashable` → `hashOf(x: Hashable)`).
     *
     * - `resolved`: every member selects exactly one overload. The call is typed `T`
     *   when each selected overload returns its own member, otherwise the return
     *   type they all share. `returnType` is undefined when their returns differ
     *   (the call is still valid; normal inference types it).
     * - `unmatched`: `member` selects no overload (or several, ambiguously).
     * - undefined: the pattern does not apply (no union-constrained argument, or
     *   not an overloaded free function).
     */
    resolveUnionOverloadDispatch(node: ast.FunctionCall):
        | { kind: 'resolved'; returnType: TypeDescription | undefined }
        | { kind: 'unmatched'; member: TypeDescription; generic: GenericTypeDescription; functionName: string }
        | undefined {
        if (!node.args || node.args.length === 0) return undefined;
        if (!ast.isQualifiedReference(node.expr)) return undefined;
        const ref = node.expr.reference?.ref;
        if (!ref || !ast.isFunctionDeclaration(ref)) return undefined;

        // Argument types; at least one must involve an abstract generic parameter,
        // directly (`T`) or nested (`T[]`, `T?`, …).
        const argTypes = node.args.map(a => this.inferExpression(a));
        let genericArg: GenericTypeDescription | undefined;
        for (const at of argTypes) {
            genericArg = this.findUnionConstrainedGeneric(at);
            if (genericArg) break;
        }
        if (!genericArg || !genericArg.constraint || !isUnionType(genericArg.constraint)) return undefined;
        const members = genericArg.constraint.types;

        // Non-generic overload siblings in the same document.
        const doc = documentOf(ref);
        const candidates = AstUtils.streamAllContents(doc.parseResult.value)
            .filter(ast.isFunctionDeclaration)
            .filter(fn => fn.name === ref.name && (fn.genericParameters?.length ?? 0) === 0)
            .map(fn => this.getType(fn))
            .filter((t): t is FunctionTypeDescription => isFunctionType(t) && t.parameters.length === argTypes.length)
            .toArray();
        if (candidates.length < 2) return undefined;

        const selected: FunctionTypeDescription[] = [];
        for (const member of members) {
            const subs = new Map<string, TypeDescription>([[genericArg.name, member]]);
            const concreteArgTypes = argTypes.map(t => this.typeUtils.substituteGenerics(t, subs));
            const choice = this.selectOverloadForArgs(candidates, concreteArgTypes);
            if (!choice) {
                return { kind: 'unmatched', member, generic: genericArg, functionName: ref.name };
            }
            selected.push(choice);
        }

        // Each overload returns its own member: the call genuinely returns `T`.
        if (selected.every((ft, i) => this.typeUtils.areTypesEqual(ft.returnType, members[i]).success)) {
            return { kind: 'resolved', returnType: genericArg };
        }
        // Otherwise the result is the return type they all share, if any.
        const first = selected[0].returnType;
        const shared = selected.every(ft => this.typeUtils.areTypesEqual(ft.returnType, first).success);
        return { kind: 'resolved', returnType: shared ? first : undefined };
    }

    /**
     * The one candidate that concrete argument types select: an exact positional
     * match if exactly one exists, otherwise the single candidate every argument
     * is assignable to. Undefined when none matches or the choice is ambiguous.
     */
    private selectOverloadForArgs<C extends { parameters: readonly { type: TypeDescription }[] }>(
        candidates: readonly C[],
        concreteArgTypes: readonly TypeDescription[]
    ): C | undefined {
        const exact = candidates.filter(c =>
            c.parameters.every((p, i) => this.typeUtils.areTypesEqual(p.type, concreteArgTypes[i]).success));
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) return undefined;
        const assignable = candidates.filter(c =>
            c.parameters.every((p, i) => this.typeUtils.isAssignable(concreteArgTypes[i], p.type).success));
        return assignable.length === 1 ? assignable[0] : undefined;
    }

    /**
     * Type-preserving overload selection for an OVERLOADED CLASS / INTERFACE METHOD
     * called with an abstract-generic argument — the member-access analogue of
     * `inferTypePreservingOverloadOverGeneric` (which handles free functions).
     *
     * For a call like `this.backend.binary(op, this.data, …)` where `binary` is an
     * overloaded method and `this.data` has the abstract generic type `T[]` (with
     * `T: f32 | f64` from the enclosing `Tensor<T>` method), link-time resolution
     * cannot pick a concrete overload (no declared signature has parameter type
     * `T[]`) and froze `node.element.ref` to the FIRST/widest declared overload.
     * That either rejects the abstract arg (when the first overload's element type
     * can't accept every member of `T` — e.g. f32-first) or silently mis-binds the
     * widest member (f64-first), pinning every monomorphization to one overload.
     *
     * When the overload set is "type-preserving" for `T` — for each constraint
     * member `M`, substituting `T := M` into the call's argument types matches
     * exactly one overload — the dispatch genuinely tracks `T`. In that case return
     * a synthetic `MethodType` whose generic-bearing parameter positions keep the
     * ABSTRACT argument types (so the static arg check accepts `T[]`) and whose
     * return type tracks `T` when an overload returns its member. Each
     * monomorphization re-dispatches per member (class: re-resolved direct call;
     * interface: distinct signature-mangled vtable slot).
     *
     * Returns undefined when the pattern does not apply, leaving the first-overload
     * (historical) pick untouched.
     */
    private selectTypePreservingOverloadMethod(
        call: ast.FunctionCall,
        overloads: readonly MethodType[]
    ): MethodType | undefined {
        if (!call.args || call.args.length === 0) return undefined;
        // The name of an overloaded function and a lambda take their type from the parameter
        // they are passed to (3.9 step 3): they are not typed, nor linked, before the
        // candidates are compared.
        if (call.args.some(a => ast.isLambdaExpression(a) || this.overloadedFunctionValue(a) !== undefined)) return undefined;

        // Argument types; at least one must involve an abstract generic parameter,
        // directly (`T`) or nested (`T[]`, `T?`, …).
        const argTypes = call.args.map(a => this.inferExpression(a));
        let genericArg: GenericTypeDescription | undefined;
        for (const at of argTypes) {
            genericArg = this.findUnionConstrainedGeneric(at);
            if (genericArg) break;
        }
        if (!genericArg) return undefined;

        // The generic must be constrained to a union of concrete members.
        const constraint = genericArg.constraint;
        if (!constraint || !isUnionType(constraint)) return undefined;
        const members = constraint.types;
        if (members.length < 2) return undefined;

        // Only consider non-generic overloads with matching arity.
        const candidates = overloads.filter(
            m => (m.genericParameters?.length ?? 0) === 0 && m.parameters.length === argTypes.length
        );
        if (candidates.length < 2) return undefined;

        // For every constraint member M, substitute T := M into the argument types
        // and require them to select exactly one candidate (exact match, else the
        // single assignable one). A non-generic argument substitutes to itself and
        // must still match, keeping dispatch in-set. Use the first member's selected
        // overload as the structural template — its parameter shape (which positions
        // carry `T`) is identical across members by construction.
        let chosen: MethodType | undefined;
        const selected: MethodType[] = [];
        for (const member of members) {
            const subs = new Map<string, TypeDescription>([[genericArg.name, member]]);
            const concreteArgTypes = argTypes.map(t => this.typeUtils.substituteGenerics(t, subs));
            const match = this.selectOverloadForArgs(candidates, concreteArgTypes);
            if (!match) return undefined;
            if (!chosen) chosen = match;
            selected.push(match);
        }
        if (!chosen) return undefined;

        // Build the abstract-preserving signature: at each parameter position that
        // carried `T` keep the ABSTRACT call argument type so the static check sees
        // `T[]` vs `T[]`. Other positions keep the template overload's declared type.
        const abstractParams = chosen.parameters.map((p, i) => {
            const argIsGeneric = this.findUnionConstrainedGeneric(argTypes[i]) !== undefined;
            return this.typeFactory.createFunctionParameterType(
                p.name,
                argIsGeneric ? argTypes[i] : p.type,
                p.isMut,
                p.hasDefault
            );
        });

        // Return type: if the template's return type equals a generic member, the
        // call returns `T`; otherwise keep the declared return (covers `void`/in-
        // place kernels and `-> T` reductions alike).
        let abstractReturn: TypeDescription = chosen.returnType;
        if (selected.every((m, i) => this.typeUtils.areTypesEqual(m.returnType, members[i]).success)) {
            abstractReturn = genericArg;
        }

        return {
            names: chosen.names,
            genericParameters: chosen.genericParameters,
            parameters: abstractParams,
            returnType: abstractReturn,
            isStatic: chosen.isStatic,
            isOverride: chosen.isOverride,
            isLocal: chosen.isLocal,
            isPure: chosen.isPure,
            node: chosen.node,
        };
    }

    /**
     * The first union-constrained generic type parameter appearing in `td`,
     * directly (`T`) or nested inside an array/nullable (`T[]`, `T?`, `T[][]`).
     * Used to detect a call argument that tracks an abstract `T: A | B | …`.
     */
    private findUnionConstrainedGeneric(td: TypeDescription): GenericTypeDescription | undefined {
        if (isGenericType(td)) {
            return (td.constraint && isUnionType(td.constraint) && td.constraint.types.length >= 2)
                ? td
                : undefined;
        }
        if (isArrayType(td)) return this.findUnionConstrainedGeneric(td.elementType);
        if (isNullableType(td)) return this.findUnionConstrainedGeneric(td.baseType);
        return undefined;
    }

    private inferFunctionCall(node: ast.FunctionCall): TypeDescription {
        // Type-preserving overload dispatched on an abstract generic argument
        // (e.g. `tag(x)` inside `fn g<T: f32 | f64>(x: T)`) genuinely returns `T`,
        // not the link-time-frozen widest member. Detect that before falling
        // through to the frozen-overload-driven inference below.
        const preserved = this.inferTypePreservingOverloadOverGeneric(node);
        if (preserved) return preserved;

        let fnType = this.inferExpression(node.expr);

        if (isErrorType(fnType) && this.isEmptyArrayValue(node.expr)) {
            const arrayCallMsg = 'Cannot call an array. Only functions, callable classes/interfaces, and variant constructors can be called.';
            this.recordTypeError(node, arrayCallMsg, ErrorCode.TC_NOT_CALLABLE);
            return this.typeFactory.createErrorType(arrayCallMsg, undefined, node);
        }
        if (isErrorType(fnType)) return fnType;

        // Keep the original (pre-resolution) type: struct prototype lookup needs the
        // reference type to find the declared alias's `prototype` (see resolveOperatorOverload).
        const originalFnType = fnType;

        // Resolve reference types first; a const value is called by the `()` of its type: what
        // the call may do through it is a matter of permissions (3.7)
        fnType = this.typeUtils.resolveIfReference(this.typeUtils.accessType(fnType));

        if (isErrorType(fnType)) return fnType;

        // Only unwrap nullable function types if they come from optional chaining
        // Check if ANY part of the expression chain uses optional chaining (?.)
        let isOptionalCall = false;
        if (isNullableType(fnType)) {
            // Check if optional chaining was used anywhere in the chain
            // e.g., a?.b.c() should work (a?.b uses ?.), and `f?(x)` calls a nullable f
            const isFromOptionalChaining = node.isNullable || this.hasOptionalChaining(node.expr);

            if (isFromOptionalChaining) {
                isOptionalCall = true;
                fnType = this.typeUtils.resolveIfReference(this.typeUtils.accessType(fnType.baseType));
            }
            // Otherwise, leave as nullable and it will error below
        }
        // `f?(x)` gives a nullable result even where `f` is never null (its `?` is only unnecessary)
        if (node.isNullable) isOptionalCall = true;

        // A type parameter is called through its bound: a function type, or a class,
        // interface or struct with `()` (2.6.2, 2.9.15).
        const callBound = isGenericType(fnType) && fnType.constraint ? this.typeUtils.resolveIfReference(fnType.constraint) : undefined;
        if (callBound && isFunctionType(callBound)) fnType = callBound;

        // Handle coroutine types - calling a coroutine instance yields its yieldType
        if (isCoroutineType(fnType)) {
            // Coroutine instances are callable and yield their yieldType
            // No need to apply generic substitutions here - already done in coroutine creation
            return isOptionalCall ? this.optionalResult(fnType.yieldType, node) : fnType.yieldType;
        }

        // Handle regular function types
        if (isFunctionType(fnType)) {
            // A constructor's type arguments come from the call; a function that returns a
            // constructor type is an ordinary call.
            if (isVariantConstructorType(fnType.returnType) && ast.isVariantConstructor(fnType.node)) {
                const returnType = this.inferVariantConstructorCall(fnType.returnType, node);
                return isOptionalCall ? this.optionalResult(returnType, node) : returnType;
            }

            const genericParams = fnType.genericParameters || [];
            let substitutions: Map<string, TypeDescription> | undefined;

            // Handle explicit generic type arguments
            if (node.genericArgs && node.genericArgs.length > 0) {
                if (node.genericArgs.length === genericParams.length) {
                    // Build substitution map and validate constraints
                    // Every type argument is substituted into the bounds before one is checked (2.6.2):
                    // a bound may name its own parameter or another of the list
                    const explicitSubstitutions = new Map<string, TypeDescription>(
                        genericParams.map((param, index) => [param.name, this.getType(node.genericArgs[index])]));

                    for (let index = 0; index < genericParams.length; index++) {
                        const param = genericParams[index];
                        const concreteType = explicitSubstitutions.get(param.name)!;

                        // Substitute generics in the constraint before validating
                        const constraint = param.constraint
                            ? this.typeUtils.substituteGenerics(param.constraint, explicitSubstitutions)
                            : param.constraint;
                        const constraintCheck = this.typeUtils.validateGenericConstraint(concreteType, constraint);
                        if (!constraintCheck.success) {
                            const fnConstraintMsg = constraintCheck.message || `Type argument does not satisfy generic constraint`;
                            this.recordTypeError(node, fnConstraintMsg, ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED);
                            return this.typeFactory.createErrorType(fnConstraintMsg, undefined, node);
                        }
                    }
                    
                    substitutions = explicitSubstitutions;
                }
            }
            // Attempt automatic generic inference if no explicit type arguments provided
            else if (genericParams.length > 0) {
                const instance = this.instantiateGenericCall(node, fnType);
                if (instance.error) {
                    this.recordTypeError(node, instance.error.message, instance.error.code);
                    return this.typeFactory.createErrorType(instance.error.message, undefined, node);
                }
                const reported = [...instance.substitutions.values()].find(type => isAlreadyReportedError(type));
                if (reported) return reported;
                substitutions = instance.substitutions;
            }

            // If inference produced an ErrorType substitution, fail fast: the call has no
            // usable instantiation.
            if (substitutions) {
                const firstErrorSubstitution = Array.from(substitutions.entries())
                    .find(([, type]) => isErrorType(type));
                if (firstErrorSubstitution) {
                    const [genericName, candidateType] = firstErrorSubstitution;
                    const errorType = isErrorType(candidateType) ? candidateType : undefined;
                    const inferArgMsg = errorType?.message || `Cannot infer type argument for generic parameter '${genericName}'`;
                    this.recordTypeError(node, inferArgMsg);
                    return this.typeFactory.createErrorType(inferArgMsg, undefined, node);
                }
            }

            // An instance with `void` under `?` would contain the inadmissible `void?` (3.1.8).
            if (substitutions && substitutions.size > 0) {
                const voidParam = this.typeUtils.findNullableVoidSubstitution(
                    [...fnType.parameters.map(p => p.type), fnType.returnType], substitutions);
                if (voidParam) {
                    const voidMsg = `Type argument 'void' for '${voidParam}' makes the instance contain 'void?'; a nullable void is not a valid type`;
                    this.recordTypeError(node, voidMsg, ErrorCode.TC_NULLABLE_VOID);
                    return this.typeFactory.createErrorType(voidMsg, undefined, node);
                }
            }

            // Apply substitutions to return type if we have any
            let returnType = fnType.returnType;
            if (substitutions && substitutions.size > 0) {
                returnType = this.typeUtils.substituteGenerics(fnType.returnType, substitutions);
            }

            // Wrap return type in nullable if this was an optional call
            return isOptionalCall ? this.optionalResult(returnType, node) : returnType;
        }

        // Handle variant constructor calls (e.g., Result.Ok(42))
        // This is the key feature: infer generics from arguments and create a properly typed constructor
        if (isVariantConstructorType(fnType)) {
            const returnType = this.inferVariantConstructorCall(fnType, node);
            return isOptionalCall ? this.optionalResult(returnType, node) : returnType;
        }

        // Handle old-style variant constructor calls (backward compatibility)
        if (fnType.kind === TypeKind.Variant) {
            return isOptionalCall ? this.optionalResult(fnType, node) : fnType;
        }

        // Handle callable classes/interfaces/structs (with () operator overload)
        // Only check this if fnType is a class, interface or struct, not if it's already a function
        const host = callBound && !isUnionType(callBound) ? callBound : fnType;
        const baseClassType = isClassType(host) ? host : undefined;
        const baseInterfaceType = this.typeUtils.asInterfaceType(host);
        const baseStructType = isStructType(host) ? host : undefined;

        if (baseClassType || baseInterfaceType || baseStructType) {
            // Use operator overload resolution for () operator
            // This handles multiple overloads correctly
            const args = node.args || [];
            const argTypes = args.map(arg => this.inferExpression(arg));

            // Structs resolve their `()` operator through the declared alias's prototype,
            // so resolution needs the original (un-resolved) reference type, not the
            // deep-resolved struct shape. Classes/interfaces are unaffected.
            const lookupType = baseStructType ? (callBound && isGenericType(fnType) && fnType.constraint ? fnType.constraint : originalFnType) : fnType;
            const selection = this.operatorSelection(node);
            if (selection?.outcome.kind === 'resolved' && selection.methods.length > 1) {
                return isOptionalCall ? this.optionalResult(selection.result!, node) : selection.result!;
            }
            const failure = this.operatorFailure(node);
            if (failure) {
                this.recordTypeError(node, failure.message, failure.code);
                return this.typeFactory.createErrorType(failure.message, undefined, node);
            }
            // one `()` is judged against the arguments like several: a mismatch is the error below (3.4.2)
            const operatorOverload = this.resolveOperatorOverload(lookupType, '()', argTypes, node, false, true);
            if (operatorOverload) {
                return isOptionalCall ? this.optionalResult(operatorOverload, node) : operatorOverload;
            }

            const perAlternative = this.unionArgumentOperator(lookupType, '()', argTypes, node);
            if (perAlternative) return isOptionalCall ? this.optionalResult(perAlternative, node) : perAlternative;

            // No `()` is call.not-callable; `()` methods none of which takes this many
            // arguments is call.argument-count; otherwise no overload accepts the types (3.9).
            const typeName = baseClassType ? 'Class' : baseStructType ? 'Struct' : 'Interface';
            const operators = this.operatorMethodsOf(baseStructType ? lookupType : host, '()');
            if (operators.length === 0) {
                const noCallMsg = `${typeName} type '${fnType.toString()}' does not have a call operator '()'. ${baseClassType ? "Use 'new' for constructors." : ''}`;
                this.recordTypeError(node, noCallMsg, ErrorCode.TC_NOT_CALLABLE);
                return this.typeFactory.createErrorType(noCallMsg, undefined, node);
            }
            const arity = operators.filter(m => this.operatorParametersFor(m, args.length) !== undefined);
            if (arity.length === 0) {
                const counts = [...new Set(operators.map(m => {
                    const min = getMinArity(m.parameters);
                    return min === m.parameters.length ? `${min}` : `${min} to ${m.parameters.length}`;
                }))].sort();
                const countMsg = `Call operator '()' of '${fnType.toString()}' takes ${counts.join(' or ')} argument(s), but got ${args.length}`;
                this.recordTypeError(node, countMsg, ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH);
                return this.typeFactory.createErrorType(countMsg, undefined, node);
            }
            const noMatchMsg = `No call operator '()' of '${fnType.toString()}' accepts (${argTypes.map(t => t.toString()).join(', ')})`;
            this.recordTypeError(node, noMatchMsg, arity.length > 1 ? ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD : ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            return this.typeFactory.createErrorType(noMatchMsg, undefined, node);
        }

        if (isMetaVariantConstructorType(fnType)) {
            const returnType = this.inferVariantConstructorCall(fnType.baseVariantConstructor, node);
            return isOptionalCall ? this.optionalResult(returnType, node) : returnType;
        }

        // A nullable function value is called with `f?(…)`, or narrowed first.
        if (isNullableType(fnType)) {
            let callee = this.typeUtils.resolveIfReference(fnType.baseType);
            if (isGenericType(callee) && callee.constraint) callee = this.typeUtils.resolveIfReference(callee.constraint);
            if (isFunctionType(callee) || isCoroutineType(callee) || isClassType(callee) || isStructType(callee) ||
                this.typeUtils.asInterfaceType(callee)) {
                const nullableMsg = `A nullable ${isFunctionType(callee) || isCoroutineType(callee) ? 'function ' : ''}value of type '${fnType.toString()}' cannot be called with '()'. ` +
                    `Write 'f?(…)' to call it when it is present, or narrow it first.`;
                this.recordTypeError(node, nullableMsg, ErrorCode.TC_NULLABLE_CALLEE);
                return this.typeFactory.createErrorType(nullableMsg, undefined, node);
            }
        }

        if (callBound && isUnionType(callBound) &&
            callBound.types.every(t => { const r = this.typeUtils.resolveIfReference(t); return isClassType(r) || isInterfaceType(r); })) {
            const result = this.unionAlternativesOperator(callBound, '()', (node.args ?? []).map(arg => this.inferExpression(arg)), node);
            return isOptionalCall ? this.optionalResult(result, node) : result;
        }

        if (fnType.kind === TypeKind.Void) return this.voidOperand(node, 'it cannot be called');
        const callErrMsg = `Cannot call value of type '${fnType.toString()}'. Only functions, callable classes/interfaces, and variant constructors can be called.`;
        this.recordTypeError(node, callErrMsg, ErrorCode.TC_NOT_CALLABLE);
        return this.typeFactory.createErrorType(callErrMsg, undefined, node);
    }

    /**
     * The result of an optional chain or call: made nullable, never `T??`. A void result stays
     * void: a void-ending chain runs or skips an effect and has no value to make nullable.
     */
    private optionalResult(type: TypeDescription, node: AstNode): TypeDescription {
        if (type.kind === TypeKind.Void || isNullableType(type)) return type;
        return this.typeFactory.createNullableType(type, node);
    }

    /**
     * Infers the type when calling a variant constructor.
     *
     * Key responsibilities:
     * 1. Infer generic parameters from the constructor's argument types
     * 2. Fill uninferrable generics with `never` type
     * 3. Return a VariantConstructorTypeDescription with inferred generics
     *
     * Example:
     * - Result.Ok(42) → Result<i32, never>.Ok
     * - Result.Err("error") → Result<never, string>.Err
     *
     * @param constructorType The variant constructor type (e.g., Result.Ok)
     * @param callNode The function call AST node
     * @returns A VariantConstructorTypeDescription with inferred generic args
     */

    private inferVariantConstructorCall(
        constructorType: VariantConstructorTypeDescription,
        callNode: ast.FunctionCall | ast.MemberAccess
    ): TypeDescription {
        // A field-less constructor written without parentheses has no arguments to read.
        const explicitGenerics = ast.isFunctionCall(callNode) ? callNode.genericArgs ?? [] : [];
        // Get the base variant (always a VariantTypeDescription now)
        const baseVariant = constructorType.baseVariant;

        // Get the variant declaration to extract generic parameter names
        const variantAstNode = baseVariant.node;
        let genericParamNames: string[] = [];
        let variantDecl: ast.TypeDeclaration | undefined;

        if (variantAstNode && ast.isVariantType(variantAstNode)) {
            variantDecl = AstUtils.getContainerOfType(variantAstNode, ast.isTypeDeclaration);
            if (variantDecl) {
                genericParamNames = variantDecl.genericParameters?.map(p => p.name) ?? [];
            }
        }

        if (!variantDecl) {
            return this.typeFactory.createErrorType(
                `Could not find variant declaration for constructor ${constructorType.constructorName}`,
                undefined,
                callNode
            );
        }

        // Find the specific constructor definition
        const constructorDef = baseVariant.constructors.find(
            c => c.name === constructorType.constructorName
        );

        if (!constructorDef) {
            return this.typeFactory.createErrorType(
                `Constructor '${constructorType.constructorName}' not found in variant`,
                undefined,
                callNode
            );
        }

        // Build a map of generic parameters to their inferred types
        let genericMap = new Map<string, TypeDescription>();

        // Infer generic types from the constructor arguments
        const callArgs = ast.isFunctionCall(callNode) ? callNode.args ?? [] : [];
        const constructorParams = constructorDef.parameters;


        const written = explicitGenerics.length > 0 ? undefined : this.writtenConstructorArguments(callNode, variantDecl);
        if (explicitGenerics.length > 0) {
            // Explicit type arguments are the qualifier's: an alias passes them on to the variant
            const through = this.writtenConstructorArguments(callNode, variantDecl, explicitGenerics.map(a => this.getType(a)));
            if (through instanceof Map) genericMap = through;
            else genericParamNames.forEach((param, index) => genericMap.set(param, this.getType(explicitGenerics[index])));
        }
        else if (written instanceof Map) {
            genericMap = written;
        }
        else {
            // The payload decides the type arguments (3.4.3): a stored value's invariantly, a
            // constructor value still being built by the common-type rules (3.4.4).
            const argumentTypes = callArgs.map(arg => this.inferExpression(arg));
            const fresh = callArgs.map(arg => this.freshConstructorCall(arg) !== undefined);
            const evidence = this.collectGenericEvidence(genericParamNames, constructorParams.map(p => p.type), argumentTypes, undefined, fresh);
            for (const name of genericParamNames) {
                const found = evidence.get(name) ?? [];
                const decided = this.decideGenericArgument(found);
                // Candidates with no common type: the first is the instance, and the call check
                // reports the arguments that do not fit it.
                genericMap.set(name, decided === undefined ? this.typeFactory.createNeverType()
                    : isErrorType(decided) ? found.find(e => !isErrorType(e.type))?.type ?? this.typeFactory.createNeverType()
                    : decided);
            }
        }

        // Context chooses the slots of a new constructor value before they are populated.
        // An existing constructor value, or one whose arguments are written, never reaches this path.
        if (!explicitGenerics.length && written === undefined) {
            const expected = this.getExpectedType(callNode);
            const resolvedExpected = expected && this.typeUtils.resolveDeepIfReference(expected);
            const expectedConstructor = resolvedExpected && isVariantType(resolvedExpected)
                ? resolvedExpected.constructors.find(c => c.name === constructorType.constructorName)
                : undefined;
            if (expectedConstructor && expectedConstructor.parameters.length === constructorParams.length) {
                const contextualMap = this.inferGenericsFromArguments(genericParamNames,
                    constructorParams.map(p => p.type), expectedConstructor.parameters.map(p => p.type));
                const fits = callArgs.length === constructorParams.length && callArgs.every((arg, i) =>
                    this.constructorArgumentFits(arg, this.typeUtils.substituteGenerics(constructorParams[i].type, contextualMap)));
                if (fits) genericMap = contextualMap;
            }
        }

        // Inferred type arguments satisfy their bounds (2.6.2); explicit ones are checked where written.
        if (!explicitGenerics.length && ast.isFunctionCall(callNode)) {
            for (const param of variantDecl.genericParameters ?? []) {
                const inferred = genericMap.get(param.name);
                if (!param.constraint || !inferred || isNeverType(inferred) || isErrorType(inferred)) continue;
                const bound = this.typeUtils.substituteGenerics(this.getType(param.constraint), genericMap);
                const check = this.typeUtils.validateGenericConstraint(inferred, bound);
                if (!check.success) {
                    const boundMsg = check.message || `Inferred type does not satisfy generic constraint`;
                    this.recordTypeError(callNode, boundMsg, ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED);
                    return this.typeFactory.createErrorType(boundMsg, undefined, callNode);
                }
            }
        }

        // Create a ReferenceType with the inferred generic arguments
        const variantRefWithGenerics = this.typeFactory.createReferenceType(
            variantDecl,
            // Sort names per the original declaration order
            genericParamNames.map(name => genericMap.get(name) ?? this.typeFactory.createNeverType()),
            callNode
        );

        // Resolve the reference to get the actual VariantType with substituted generics
        const resolvedVariant = this.resolveReference(variantRefWithGenerics);
        if (!isVariantType(resolvedVariant)) {
            return this.typeFactory.createErrorType(
                `Failed to resolve variant type for ${constructorType.constructorName}`,
                undefined,
                callNode
            );
        }

        // Return a VariantConstructorType (subtype of the variant)
        // Example: Result.Ok(42) returns Result<i32, never>.Ok
        // This represents that the value is specifically an Ok constructor,
        // which is a subtype of Result<i32, never>
        return this.typeFactory.createVariantConstructorType(
            resolvedVariant,
            constructorType.constructorName,
            constructorType.parentConstructor,
            genericParamNames.map(name => genericMap.get(name) ?? this.typeFactory.createNeverType()),
            callNode,
            variantDecl  // Pass the declaration for display purposes
        );
    }

    /**
     * The type arguments a constructor call takes from where it is written: `Tree<X>.Leaf(…)`
     * names them on the receiver, `Fixed.Leaf(…)` through `type Fixed = Tree<X>` in the alias,
     * `explicit` the arguments written on the call (`Reversed.Both<int, string>(…)`) for the qualifier;
     * a generic alias with a bound (`type Narrow<T: X> = Tree<T>`) pins what its payload infers.
     * Undefined when the payload alone decides them (3.3.3).
     */
    writtenConstructorArguments(call: ast.FunctionCall | ast.MemberAccess, variantDecl: ast.TypeDeclaration,
        explicit?: TypeDescription[]): Map<string, TypeDescription> | 'bounded' | undefined {
        const callee = ast.isFunctionCall(call) ? call.expr : call;
        if (!ast.isMemberAccess(callee) || !(ast.isQualifiedReference(callee.expr) || ast.isMemberAccess(callee.expr))) return undefined;
        let decl: AstNode | undefined = this.constructorQualifier(callee);
        let args = explicit ?? (callee.expr.genericArgs ?? []).map(a => this.getType(a));
        const seen = new Set<ast.TypeDeclaration>();
        while (ast.isTypeDeclaration(decl) && !seen.has(decl)) {
            seen.add(decl);
            const params = decl.genericParameters ?? [];
            if (decl === variantDecl) {
                return args.length > 0 && args.length === params.length ? new Map(params.map((p, i) => [p.name, args[i]])) : undefined;
            }
            if (!ast.isReferenceType(decl.definition)) return undefined;
            if (args.length !== params.length) return params.some(p => p.constraint) ? 'bounded' : undefined;
            const substitutions = new Map(params.map((p, i) => [p.name, args[i]]));
            args = (decl.definition.genericArgs ?? []).map(a => this.typeUtils.substituteGenerics(this.getType(a), substitutions));
            decl = decl.definition.field?.ref;
        }
        return undefined;
    }

    /** A constructor call whose type arguments its payload decides: none explicit, on the receiver or in an alias. */
    private freshConstructorCall(expr: ast.Expression): VariantConstructorTypeDescription | undefined {
        if (!ast.isFunctionCall(expr) || (expr.genericArgs?.length ?? 0) > 0) return undefined;
        const callee = this.typeUtils.resolveIfReference(this.inferExpression(expr.expr));
        const constructor = isFunctionType(callee) && ast.isVariantConstructor(callee.node) && isVariantConstructorType(callee.returnType)
            ? callee.returnType
            : isMetaVariantConstructorType(callee) ? callee.baseVariantConstructor : undefined;
        if (!constructor?.variantDeclaration) return undefined;
        return this.writtenConstructorArguments(expr, constructor.variantDeclaration) === undefined ? constructor : undefined;
    }

    /**
     * Whether a constructor argument fits its slot. A constructor value still being built is
     * built in the slot (3.3.3): each of its payload values is checked against the slot's
     * constructor, nested constructions included. Any other argument fits as a value (3.3).
     */
    constructorArgumentFits(arg: ast.Expression, expected: TypeDescription): boolean {
        const fresh = this.freshConstructorCall(arg);
        if (!fresh) {
            if (this.isValueAssignable(arg, expected).success) return true;
            return this.isContextualArgument(arg) && this.argumentFit(arg, undefined, expected) !== undefined;
        }
        let target = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(expected));
        if (isNullableType(target)) target = this.typeUtils.resolveDeepIfReference(target.baseType);
        let params: readonly TypeDescription[] | undefined;
        if (isVariantType(target)) {
            params = target.constructors.find(c => c.name === fresh.constructorName)?.parameters.map(p => p.type);
        } else if (isVariantConstructorType(target) && target.constructorName === fresh.constructorName) {
            params = target.baseVariant.constructors.find(c => c.name === fresh.constructorName)?.parameters
                .map(p => this.typeUtils.resolveConstructorParamType(p.type, target));
        }
        if (!params) return this.isValueAssignable(arg, expected).success;
        const args = (arg as ast.FunctionCall).args ?? [];
        return params.length === args.length && args.every((a, i) => this.constructorArgumentFits(a, params![i]));
    }

    /**
     * The message type of a select send arm's endpoint: the channel or sender its endpoint
     * expression gives (2.9.27). Undefined when the endpoint is no channel or sender.
     */
    selectSendMessageType(arm: ast.SelectSendCase): TypeDescription | undefined {
        if (!arm.channel) return undefined;
        const type = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(this.inferExpression(arm.channel)));
        return isChannelType(type) || isSenderType(type) ? type.elementType : undefined;
    }

    /** The right operand of `??`. */
    isCoalesceFallback(node: AstNode): boolean {
        return ast.isBinaryExpression(node.$container) && node.$container.op === '??' && node.$container.right === node;
    }

    /** A void expression used as an operand: `void` has no value (expr.void-value, 2.9). */
    voidOperand(node: AstNode, position: string): TypeDescription {
        const msg = `'void' has no value - ${position}.`;
        this.recordTypeError(node, msg, ErrorCode.TC_VOID_IS_NOT_A_VALUE);
        return this.typeFactory.createErrorType(msg, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    /**
     * Whether a base type takes the built-in index operator: an array or a string.
     */
    isBuiltinIndexable(type: TypeDescription): boolean {
        let resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(type));
        resolved = this.typeUtils.resolveIfGeneric(resolved);
        return isArrayType(resolved) || isStringType(resolved) || isStringLiteralType(resolved);
    }

    private inferIndexAccess(node: ast.IndexAccess): TypeDescription {
        let baseType = this.inferExpression(node.expr);
        if (isErrorType(baseType)) return baseType;
        if (baseType.kind === TypeKind.Void) return this.voidOperand(node, 'it cannot be indexed');
        // Indexing inside an optional chain (`user?.xs[0]`) indexes the present value; the
        // chain's result stays nullable.
        if (isNullableType(baseType) && this.hasOptionalChaining(node.expr)) {
            const inner = this.inferIndexAccessOn(baseType.baseType, node);
            return isErrorType(inner) ? inner : this.optionalResult(inner, node);
        }
        return this.inferIndexAccessOn(baseType, node);
    }

    private inferIndexAccessOn(baseType: TypeDescription, node: ast.IndexAccess): TypeDescription {
        if (this.typeUtils.isConstQualified(baseType)) {
            const underlying = this.typeUtils.accessType(baseType);
            const result = this.inferIndexAccessOn(underlying, node);
            return isArrayType(this.typeUtils.resolveDeepIfReference(underlying)) ? this.typeFactory.createConstType(result, node) : result;
        }
        // A struct's prototype is found through the name it was declared with
        const declared = isReferenceType(baseType) ? baseType : undefined;
        if (isReferenceType(baseType)) {
            baseType = this.resolveReference(baseType);
        }
        if (isErrorType(baseType)) return baseType;

        if (isNullableType(baseType)) {
            const msg = `A nullable value of type '${baseType.toString()}' cannot be indexed with '[]'. Unwrap it first with '!', '??' or a null check.`;
            this.recordTypeError(node, msg, ErrorCode.TC_NULLABLE_CALLEE);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }

        // CRITICAL: Handle generic types with constraints for index operators
        // If base type is a generic type parameter (e.g., T in fn<T: Indexable<K, V>>),
        // use its constraint for operator resolution
        // Example: T: Indexable<K, V> → T[key] resolves to Indexable<K, V>.[]
        const genericBase = isGenericType(baseType);
        baseType = this.typeUtils.resolveIfGeneric(baseType);

        if ((node.indexes?.length ?? 0) === 0) {
            const iface = this.typeUtils.asInterfaceType(baseType);
            const indexable = isArrayType(baseType) || isStringType(baseType) || isStringLiteralType(baseType) ||
                (isClassType(baseType) && baseType.methods.some(m => m.names.includes('[]'))) ||
                (iface !== undefined && iface.methods.some(m => m.names.includes('[]')));
            const msg = indexable ? 'An index expression takes at least one index' : `'${baseType.toString()}' cannot be indexed`;
            this.recordTypeError(node, msg, indexable ? ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC : ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }

        if (isArrayType(baseType)) {
            return baseType.elementType;
        }

        // A string index gives a string: one code point, or the slice between two indices.
        if (isStringType(baseType) || isStringLiteralType(baseType)) {
            return this.typeFactory.createStringType(node);
        }

        // Check for operator overload on classes/interfaces. A call with the wrong
        // number of indices still takes the operator's type; the count is reported
        // by the validator.
        const indexTypes = node.indexes?.map(idx => this.inferExpression(idx)) ?? [];
        if (declared && isStructType(baseType)) baseType = declared;
        // Several index methods: the indices select one (3.4.2); one method checks them below
        const selection = this.operatorSelection(node);
        if (selection?.outcome.kind === 'resolved' && selection.methods.length > 1) return selection.result!;
        const failure = this.operatorFailure(node);
        if (failure) {
            this.recordTypeError(node, failure.message, failure.code);
            return this.typeFactory.createErrorType(failure.message, undefined, node);
        }
        const operatorOverload = this.resolveOperatorOverload(baseType, '[]', indexTypes, node, true);
        if (operatorOverload) {
            // The indices fit a parameter list of the operator method (3.3)
            const arityMatches = this.resolveOperatorOverload(baseType, '[]', indexTypes, node, false, false) !== undefined;
            // A class's index count is checked with its declaration; other receivers here
            if (!arityMatches && !isClassType(this.typeUtils.resolveDeepIfReference(baseType))) {
                this.recordTypeError(node, `Index operator '[]' of '${baseType.toString()}' does not take ${indexTypes.length} index(es)`,
                    ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC);
            }
            // an unsuffixed literal index adapts to the parameter (2.9.9)
            const fitTypes = (node.indexes ?? []).map((idx, i) => this.unsuffixedNumericLiteral(idx) ? this.typeFactory.createNeverType() : indexTypes[i]);
            if (arityMatches && !indexTypes.some(t => isErrorType(t)) &&
                !this.resolveOperatorOverload(baseType, '[]', fitTypes, node, false, true)) {
                this.recordTypeError(node, `Index type mismatch: no '[]' of '${baseType.toString()}' takes (${indexTypes.map(t => t.toString()).join(', ')})`,
                    ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            }
            return operatorOverload;
        }

        if (genericBase) {
            return isUnionType(baseType) ? this.unionAlternativesOperator(baseType, '[]', indexTypes, node)
                : this.typeFactory.createErrorType('Type does not implement index access operator `[]`', REPORTED_BY_VALIDATOR_CAUSE, node);
        }
        const perAlternative = this.unionArgumentOperator(baseType, '[]', indexTypes, node);
        if (perAlternative) return perAlternative;
        const indexers = this.operatorMethodsOf(baseType, '[]')
            .filter(m => indexTypes.length >= getMinArity(m.parameters) && indexTypes.length <= m.parameters.length);
        if (indexers.length > 0) {
            const noMatchMsg = `No index operator '[]' of '${baseType.toString()}' takes (${indexTypes.map(t => t.toString()).join(', ')})`;
            this.recordTypeError(node, noMatchMsg, indexers.length > 1 ? ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD : ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            return this.typeFactory.createErrorType(noMatchMsg, undefined, node);
        }
        this.recordTypeError(node, 'Type does not implement index access operator `[]`', ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC);
        return this.typeFactory.createErrorType('Type does not implement index access operator `[]`', undefined, node);
    }

    /**
     * An operator whose operand is of a type parameter bounded by a union: the overload each
     * alternative picks, their results joined (2.6.5). An alternative with none is reported by
     * the validator (call.no-overload-for-member). Undefined when no operand has such a bound.
     */
    private unionArgumentOperator(receiver: TypeDescription, op: string, operands: TypeDescription[], node: AstNode): TypeDescription | undefined {
        const index = operands.findIndex(t => {
            const r = this.typeUtils.resolveIfReference(t);
            return isGenericType(r) && !!r.constraint && isUnionType(this.typeUtils.resolveIfReference(r.constraint));
        });
        if (index < 0) return undefined;
        const generic = this.typeUtils.resolveIfReference(operands[index]) as GenericTypeDescription;
        const bound = this.typeUtils.resolveIfReference(generic.constraint!) as UnionTypeDescription;
        let result: TypeDescription | undefined;
        for (const alternative of bound.types) {
            const substitutions = new Map([[generic.name, alternative]]);
            const each = this.resolveOperatorOverload(receiver, op, operands.map(t => this.typeUtils.substituteGenerics(t, substitutions)), node);
            if (!each) return this.typeFactory.createErrorType(`Operator '${op}' has no overload for '${alternative.toString()}'`, REPORTED_BY_VALIDATOR_CAUSE, node);
            if (!result || this.typeUtils.isAssignable(result, each).success) result = each;
            else if (!this.typeUtils.isAssignable(each, result).success) {
                return this.typeFactory.createErrorType(`Operator '${op}' gives incompatible results`, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
        }
        return result;
    }

    /**
     * An operator called through a union bound: each alternative's operator for these
     * operands, the results joined. A missing or disagreeing alternative is reported by the
     * validator (call.no-overload-for-member).
     */
    private unionAlternativesOperator(bound: UnionTypeDescription, op: string, operands: TypeDescription[], node: AstNode): TypeDescription {
        let result: TypeDescription | undefined;
        for (const alternative of bound.types) {
            const each = this.resolveOperatorOverload(alternative, op, operands, node);
            if (!each) return this.typeFactory.createErrorType(`Operator '${op}' is not defined by every alternative`, REPORTED_BY_VALIDATOR_CAUSE, node);
            if (!result || this.typeUtils.isAssignable(result, each).success) result = each;
            else if (!this.typeUtils.isAssignable(each, result).success) {
                return this.typeFactory.createErrorType(`Operator '${op}' gives incompatible results`, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
        }
        return result ?? this.typeFactory.createErrorType(`Operator '${op}' has no alternative`, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    private inferIndexSet(node: ast.IndexSet): TypeDescription {
        let baseType = this.inferExpression(node.expr);
        if (isErrorType(baseType)) return baseType;
        if (isReferenceType(baseType)) {
            baseType = this.resolveReference(baseType);
        }
        if (isErrorType(baseType)) return baseType;

        // CRITICAL: Handle generic types with constraints for index operators
        // If base type is a generic type parameter (e.g., T in fn<T: Indexable<K, V>>),
        // use its constraint for operator resolution
        baseType = this.typeUtils.resolveIfGeneric(baseType);

        // Check for operator overload on classes/interfaces
        // []=  operator takes index types + value type as parameters
        const indexTypes = node.indexes?.map(idx => this.inferExpression(idx)) ?? [];
        const valueType = this.inferExpression(node.value);
        const allArgTypes = [...indexTypes, valueType];

        const selection = this.operatorSelection(node);
        if (selection?.outcome.kind === 'resolved') return selection.result!;
        const operatorOverload = this.resolveOperatorOverload(baseType, '[]=', allArgTypes, node);
        if (operatorOverload) {
            return operatorOverload;
        }

        // Default: return the value type
        return valueType;
    }

    private inferReverseIndexAccess(node: ast.ReverseIndexAccess): TypeDescription {
        let baseType = this.inferExpression(node.expr);
        if (isErrorType(baseType)) return baseType;
        if (baseType.kind === TypeKind.Void) return this.voidOperand(node, 'it cannot be indexed');
        // Indexing inside an optional chain (`user?.xs[0]`) indexes the present value; the
        // chain's result stays nullable.
        if (isNullableType(baseType) && this.hasOptionalChaining(node.expr)) {
            const inner = this.inferReverseIndexAccessOn(baseType.baseType, node);
            return isErrorType(inner) ? inner : this.optionalResult(inner, node);
        }
        return this.inferReverseIndexAccessOn(baseType, node);
    }

    private inferReverseIndexAccessOn(baseType: TypeDescription, node: ast.ReverseIndexAccess): TypeDescription {
        if (this.typeUtils.isConstQualified(baseType)) {
            const underlying = this.typeUtils.accessType(baseType);
            const result = this.inferReverseIndexAccessOn(underlying, node);
            return isArrayType(this.typeUtils.resolveDeepIfReference(underlying)) ? this.typeFactory.createConstType(result, node) : result;
        }
        // A struct's prototype is found through the name it was declared with
        const declared = isReferenceType(baseType) ? baseType : undefined;
        if (isReferenceType(baseType)) {
            baseType = this.resolveReference(baseType);
        }
        if (isErrorType(baseType)) return baseType;

        // CRITICAL: Handle generic types with constraints for index operators
        // If base type is a generic type parameter (e.g., T in fn<T: Indexable<K, V>>),
        // use its constraint for operator resolution; a union bound is resolved per alternative
        // through the parameter itself
        const parameter = baseType;
        baseType = this.typeUtils.resolveIfGeneric(baseType);

        if (isArrayType(baseType)) {
            return baseType.elementType;
        }

        if (isStringType(baseType) || isStringLiteralType(baseType)) {
            return this.typeFactory.createStringType(node);
        }

        // Check for operator overload on classes/interfaces and struct prototypes
        const indexType = this.inferExpression(node.index);
        if (declared && isStructType(baseType)) baseType = declared;
        if (isUnionType(baseType) && isGenericType(parameter)) baseType = parameter;
        const operatorOverload = this.resolveOperatorOverload(baseType, '[-]', [indexType], node);
        if (operatorOverload) {
            // the index is an argument of the operator method (3.3); an unsuffixed literal adapts to it (2.9.9)
            const fitType = this.unsuffixedNumericLiteral(node.index) ? this.typeFactory.createNeverType() : indexType;
            if (!isErrorType(indexType) && !this.resolveOperatorOverload(baseType, '[-]', [fitType], node, false, true)) {
                this.recordTypeError(node, `Index type mismatch: no '[-]' of '${baseType.toString()}' takes (${indexType.toString()})`,
                    ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            }
            return operatorOverload;
        }

        this.recordTypeError(node, 'Type does not implement reverse index access operator `[-]`', ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC);
        return this.typeFactory.createErrorType('Type does not implement reverse index access operator `[-]`', undefined, node);
    }

    private inferReverseIndexSet(node: ast.ReverseIndexSet): TypeDescription {
        let baseType = this.inferExpression(node.expr);
        if (isErrorType(baseType)) return baseType;
        if (isReferenceType(baseType)) {
            baseType = this.resolveReference(baseType);
        }
        if (isErrorType(baseType)) return baseType;

        // CRITICAL: Handle generic types with constraints for index operators
        // If base type is a generic type parameter (e.g., T in fn<T: Indexable<K, V>>),
        // use its constraint for operator resolution
        baseType = this.typeUtils.resolveIfGeneric(baseType);

        // Check for operator overload on classes/interfaces
        // [-]= operator takes index type + value type as parameters
        const indexType = this.inferExpression(node.index);
        const valueType = this.inferExpression(node.value);

        const operatorOverload = this.resolveOperatorOverload(baseType, '[-]=', [indexType, valueType], node);
        if (operatorOverload) {
            return operatorOverload;
        }

        // Default: return the value type
        return valueType;
    }

    private inferPostfixOp(node: ast.PostfixOp): TypeDescription {
        const exprType = this.inferExpression(node.expr);
        if (isErrorType(exprType)) return exprType;

        // Check for operator overload on classes/interfaces
        // ++ and -- are unary operators (no parameters)
        const operatorOverload = this.resolveOperatorOverload(exprType, node.op, [], node);
        if (operatorOverload) {
            return operatorOverload;
        }

        // Default: preserve the type
        return exprType;
    }

    /**
     * Infer the type of an array construction expression (e.g., `[1, 2, 3]` or `[]`).
     *
     * For non-empty arrays, infers element type by computing common type across all elements.
     * For empty arrays, uses contextual typing from the expected type (if available).
     * Handles array spread expressions (e.g., `[...arr, 1, 2]`) by extracting element types.
     *
     * Examples:
     * - `[1, 2, 3]` → `i32[]` (inferred from elements)
     * - `[...arr, 1, 2]` where `arr: u32[]` → `u32[]` (spread contributes u32 elements)
     * - `[Result.Ok(1), Result.Err("error")]` → `Result<i32, string>[]` (unified variant)
     * - `let x: u32[] = []` → `u32[]` (from context)
     * - `let x = []` → ERROR (cannot infer type)
     */
    private inferArrayConstruction(node: ast.ArrayConstructionExpression): TypeDescription {
        if (!node.values || node.values.length === 0) {
            // Empty array - try to get type from context; a cast types the bare `[]` only (3.4.2)
            const expectedType = this.castContextOnly(node) ? undefined : this.getExpectedArrayContextType(node);

            if (expectedType) {
                // Use the expected element type
                return expectedType;
            }

            // The operand of a cast to a type that is no array: an array of no element, which the cast refuses (3.4.2)
            if (ast.isTypeCastExpression(node.$container) && node.$container.left === node) {
                return this.typeFactory.createArrayType(this.typeFactory.createNeverType(node), node);
            }

            // An argument of a call whose overload is not resolved has no context; the call's
            // own error says why.
            if (this.isArgumentOfUnresolvedOverload(node)) {
                return this.typeFactory.createErrorType('Argument of an unresolved overloaded call', REPORTED_BY_VALIDATOR_CAUSE, node);
            }

            // No context available: the literal has no type (3.4.4), and nothing follows from it.
            const emptyArrMsg = 'Cannot infer type of empty array literal. Provide a type annotation (e.g., let x: T[] = [])';
            // A value returned by a function whose result is inferred: the function reports it once.
            if (this.inferredResultOwner(node)) {
                return this.typeFactory.createErrorType(emptyArrMsg, reportedByValidatorAs(ErrorCode.TC_LITERAL_UNTYPED_EMPTY_ARRAY), node);
            }
            // Beside values of their own that have no array type, the combination has no common
            // type and names it (3.4.4).
            if (this.emptyValueHasPartners(node)) {
                return this.typeFactory.createErrorType(emptyArrMsg, REPORTED_BY_VALIDATOR_CAUSE, node);
            }
            // The whole initializer of an attribute without an annotation: the attribute reports it (3.1.17).
            if (ast.isClassAttributeDecl(node.$container) && !node.$container.type) {
                return this.typeFactory.createErrorType(emptyArrMsg, UNTYPED_FIELD_CAUSE, node);
            }
            this.recordTypeError(node, emptyArrMsg, ErrorCode.TC_LITERAL_UNTYPED_EMPTY_ARRAY);
            return this.typeFactory.createErrorType(emptyArrMsg, REPORTED_BY_VALIDATOR_CAUSE, node);
        }

        // An empty literal among other elements takes their common type: the siblings are its context
        const emptyElements = node.values.filter(v => !ast.isArraySpreadExpression(v) && ast.isArrayConstructionExpression(v.expr) && (v.expr.values?.length ?? 0) === 0);
        let siblingType: TypeDescription | undefined;
        if (emptyElements.length > 0 && emptyElements.length < node.values.length && !this.getExpectedArrayContextType(node)) {
            const others = node.values.filter(v => !emptyElements.includes(v));
            const common = this.commonTypeOfValues(others.map(v => v.expr), others.map(v => this.inferExpression(v.expr)));
            if (!isErrorType(common) && isArrayType(this.typeUtils.resolveDeepIfReference(common))) {
                siblingType = common;
                for (const v of emptyElements) this.typeCache.set(documentOf(node).uri, v.expr, common);
            }
        }

        // Infer element types from all elements, handling spread expressions specially
        let elementTypes = node.values.map(v => {
            if (siblingType && emptyElements.includes(v)) return siblingType;
            // Check if this is an array spread expression (...arr)
            if (ast.isArraySpreadExpression(v)) {
                // Infer the type of the spread expression
                const spreadType = this.inferExpression(v.expr);

                // The spread expression should be an array - extract its element type
                const resolvedSpread = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(spreadType));
                if (isArrayType(resolvedSpread)) {
                    return this.typeUtils.isConstQualified(spreadType)
                        ? this.typeFactory.createConstType(resolvedSpread.elementType, v) : resolvedSpread.elementType;
                }

                // If not an array, return an error type; the spread validation reports it
                // (TCE150), so it is recorded only at the spread, which reports nothing itself.
                const spreadMsg = `Array spread requires an array type, but got '${spreadType.toString()}'`;
                this.recordTypeError(v, spreadMsg);
                return this.typeFactory.createErrorType(spreadMsg, undefined, v);
            }

            // Regular expression element
            return this.inferExpression(v.expr);
        });

        // Try contextual typing: if expected type is an array, check if all
        // elements are assignable to the expected element type
        const expectedType = this.getExpectedArrayContextType(node);
        if (expectedType) {
            const expectedElementType = expectedType.elementType;
            const allAssignable = elementTypes.every((elemType, index) =>
                !isErrorType(elemType) &&
                (ast.isExpressionElement(node.values[index])
                    ? this.isValueAssignable(node.values[index].expr, expectedElementType, elemType)
                    : this.typeUtils.isAssignable(elemType, expectedElementType)).success
            );
            if (allAssignable) {
                return expectedType;
            }
            // A fresh literal constructs an array of the expected element type and checks each
            // element as a value (3.3.5): a string or struct literal element that does not fit
            // is reported here, where it is written, when the elements agree among themselves.
            const misfit = elementTypes.findIndex((elemType, index) => !isErrorType(elemType) && ast.isExpressionElement(node.values[index]) &&
                (ast.isStringLiteral(node.values[index].expr) || ast.isNamedStructConstructionExpression(node.values[index].expr)) &&
                !this.isValueAssignable(node.values[index].expr, expectedElementType, elemType).success);
            const agree = misfit >= 0 && !isErrorType(this.typeUtils.getCommonType(elementTypes,
                node.values.map(v => ast.isArraySpreadExpression(v) ? undefined : this.commonTypeLiteral(v.expr))));
            // a cast reports its own target (2.9.18)
            if (agree && !containsGenericType(expectedElementType) && !ast.isTypeCastExpression(node.$container)) {
                this.recordTypeError(node, `Array element ${misfit + 1} of type '${elementTypes[misfit].toString()}' does not fit the element type '${expectedElementType.toString()}'`,
                    ErrorCode.TC_ARRAY_ELEMENT_TYPE_MISMATCH);
                return expectedType;
            }
        }

        // Literal glue: when there's no external contextual type, bare numeric literals
        // (without explicit suffix) should adopt the type of explicitly-typed siblings.
        // E.g., [1u32, 2] → the bare `2` glues to u32, so result is u32[] not i64[].
        if (!expectedType) {
            elementTypes = this.applyLiteralGlue(node, elementTypes);
        }

        // A bad spread is reported at the spread itself; propagate its error without
        // reporting it again at the array literal. Elements that all have an error type are
        // reported where those errors are (2.3.3); otherwise such an element takes no part in
        // the common type. An empty literal among other elements is judged with them (3.4.4).
        const spreadError = elementTypes.find((t, i) => isErrorType(t) && ast.isArraySpreadExpression(node.values[i]));
        if (spreadError) {
            return spreadError;
        }
        const judged = elementTypes.filter((_, i) => !(ast.isExpressionElement(node.values[i]) && this.isEmptyArrayValue(node.values[i].expr)));
        if (judged.length > 0 && judged.every(t => isErrorType(t) && t.message !== '__recursion_placeholder__')) {
            return judged[0];
        }

        const elementExprs = (node.values ?? []).map(v => ast.isArraySpreadExpression(v) ? undefined : v.expr);
        const withEmpty = this.emptyLiteralJoin(elementExprs, elementTypes);
        // elements that are all empty literals with no type: each names its own error
        if (withEmpty && isAlreadyReportedError(withEmpty)) return withEmpty;
        const commonType = withEmpty ?? this.typeUtils.getCommonType(elementTypes, elementExprs.map(e => this.commonTypeLiteral(e)));

        if (isErrorType(commonType)) {
            // an element whose type is still being inferred: the literal has no type yet, and the cycle is named where it starts
            const waiting = elementTypes.find(t => isErrorType(t) && t.message === '__recursion_placeholder__');
            if (waiting) return waiting;
            return this.noCommonTypeAt(node, commonType, ErrorCode.TC_LITERAL_NO_COMMON_ELEMENT_TYPE);
        }

        return this.typeUtils.markFreshLiteral(this.typeFactory.createArrayType(commonType, node));
    }

    /**
     * Applies "literal glue" to array elements: bare numeric literals (no explicit suffix)
     * adopt the type of explicitly-typed siblings in the same array literal.
     *
     * E.g., `[1u32, 2]` → the bare `2` glues to `u32`, producing `u32[]` instead of `i64[]`.
     *
     * Rules:
     * - Only applies when there's no external contextual type annotation
     * - Finds an "anchor" type from elements with explicit type suffixes
     * - All anchors must agree on the same type
     * - Bare integer literals glue to integer anchors, bare float literals glue to float anchors
     * - Non-literal elements and suffixed literals are left unchanged
     */
    private applyLiteralGlue(node: ast.ArrayConstructionExpression, elementTypes: TypeDescription[]): TypeDescription[] {
        if (!node.values || node.values.length <= 1) {
            return elementTypes;
        }

        // Collect anchor types from explicitly-suffixed literals
        let anchorType: TypeDescription | undefined;
        let hasConflictingAnchors = false;

        for (const v of node.values) {
            if (ast.isArraySpreadExpression(v)) continue;

            const expr = v.expr;
            if (ast.isIntegerLiteral(expr)) {
                const suffixMatch = expr.value.match(/[iu]$/);
                if (suffixMatch) {
                    const suffixType = this.typeFactory.createIntegerTypeFromString(suffixMatch[0] === 'u' ? 'uint' : 'int', expr);
                    if (suffixType) {
                        if (anchorType && !this.typeUtils.areTypesEqual(anchorType, suffixType).success) {
                            hasConflictingAnchors = true;
                            break;
                        }
                        anchorType = suffixType;
                    }
                }
            } else if (ast.isFloatLiteral(expr)) {
                // FloatLiteral (has 'f' suffix) → f32 is anchor
                const f32Type = this.typeFactory.createF32Type(expr);
                if (anchorType && !this.typeUtils.areTypesEqual(anchorType, f32Type).success) {
                    hasConflictingAnchors = true;
                    break;
                }
                anchorType = f32Type;
            }
        }

        // If no anchor or conflicting anchors, fall back to default LUB
        if (!anchorType || hasConflictingAnchors) {
            return elementTypes;
        }

        // Re-infer bare literals using the anchor type as context
        return node.values.map((v, i) => {
            if (ast.isArraySpreadExpression(v)) return elementTypes[i];

            const expr = v.expr;

            // Check if this is a bare integer literal (no suffix)
            if (ast.isIntegerLiteral(expr)) {
                const hasSuffix = /[iu]$/.test(expr.value);
                if (!hasSuffix && this.isIntegerType(anchorType!)) {
                    // Bare integer → glue to anchor type
                    return anchorType!;
                }
            }

            // Check if this is a bare float literal (DoubleLiteral, no 'f' suffix)
            if (ast.isFloatingPointLiteral(expr) && !ast.isFloatLiteral(expr)) {
                if (this.isFloatType(anchorType!)) {
                    // Bare float → glue to anchor type
                    return anchorType!;
                }
            }

            // Not a bare literal or anchor type mismatch → keep original
            return elementTypes[i];
        });
    }

    private inferNamedStructConstruction(node: ast.NamedStructConstructionExpression): TypeDescription {
        // Fields keep the position of their first appearance. A field written after a
        // spread that copied it replaces the copy and keeps the copied field's type
        // (a mismatching override is reported separately); a field written twice
        // without a spread is reported as a duplicate and the later one wins.
        const byName = new Map<string, StructFieldType>();
        const copied = new Set<string>();
        for (const f of node.fields ?? []) {
            if (ast.isStructFieldKeyValuePair(f)) {
                // an item without a name fills no field (literal.unnamed-field)
                if (!f.name) continue;
                const inferredType = this.inferExpression(f.expr);
                const valueType = f.expr
                    ? this.contextualValueResult([f.expr], [inferredType], this.getExpectedType(f.expr)) ?? inferredType
                    : inferredType;
                const previous = byName.get(f.name);
                const fieldType = previous && copied.has(f.name) ? this.spreadOverrideType(node, f.name, previous.type, inferredType) : valueType;
                byName.set(f.name, this.typeFactory.createStructField(f.name, fieldType, f));
                copied.delete(f.name);
                continue;
            }
            if (ast.isStructSpreadExpression(f)) {
                // Struct or join of structs; anything else is reported by validation. A field
                // copied out of a read-only struct is read-only too (2.9.11, 3.7).
                const sourceType = this.inferExpression(f.expression);
                const structType = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(sourceType)));
                for (const field of structType?.fields ?? []) {
                    const fieldType = this.typeUtils.readThrough(sourceType, field.type);
                    byName.set(field.name, fieldType === field.type ? field : this.typeFactory.createStructField(field.name, fieldType, field.node));
                    copied.add(field.name);
                }
            }
        }
        const fields = [...byName.values()];

        return this.typeUtils.markFreshLiteral(this.typeFactory.createStructType(fields, false, node));
    }

    /**
     * The type of a field written after a spread that copied it: the copied field's type.
     * A value that changes it is literal.spread-override-type alone (2.9.11): under a target
     * type the field then has the target's type, so it is not judged a second time.
     */
    private spreadOverrideType(node: ast.NamedStructConstructionExpression, name: string, copied: TypeDescription, value: TypeDescription): TypeDescription {
        if (isErrorType(value) || this.typeUtils.isAssignable(value, copied).success) return copied;
        let target = this.getExpectedType(node);
        if (target) target = this.typeUtils.resolveDeepIfReference(target);
        if (target && isNullableType(target)) target = this.typeUtils.resolveDeepIfReference(target.baseType);
        const field = target ? this.typeUtils.asStructType(target)?.fields.find(f => f.name === name) : undefined;
        return field?.type ?? copied;
    }

    /** `{}` is not a value (literal.empty-struct, 2.9.11); the validator reports it. */
    private inferAnonymousStructConstruction(node: ast.AnonymousStructConstructionExpression): TypeDescription {
        return this.typeFactory.createErrorType('`{}` is not a value', REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    private inferNewExpression(node: ast.NewExpression): TypeDescription {
        if (node.instanceType) {
            // Array pre-allocation: new T[](n) where T[] is an array type literal
            // e.g. new uint[](100), new byte[](n)
            // `new T[](length, fill)` (2.9.16): a uint length and a fill that fits T; the
            // validator reports the argument count and the fill.
            if (ast.isArrayType(node.instanceType)) {
                const elemType = this.getType(node.instanceType.arrayOf);
                return this.typeFactory.createArrayType(elemType, node);
            }

            // Attempt generic inference when the class is generic but no explicit generic args provided
            if (ast.isReferenceType(node.instanceType)) {
                const ref = node.instanceType.field?.ref;
                if (ref && ast.isTypeDeclaration(ref)) {
                    const astGenericParams = ref.genericParameters ?? [];
                    const providedGenericArgs = node.instanceType.genericArgs ?? [];

                    if (astGenericParams.length > 0 && providedGenericArgs.length === 0) {
                        // Get the unsubstituted class type to find init methods
                        const unsubstitutedType = this.getType(ref.definition);
                        if (isClassType(unsubstitutedType)) {
                            const initMethods = unsubstitutedType.methods.filter(m => m.names.includes('init'));
                            const args = node.args || [];
                            const argCount = args.length;

                            // Filter init methods by arity
                            const matchingArityMethods = initMethods.filter(m => {
                                const minArity = getMinArity(m.parameters);
                                return argCount >= minArity && argCount <= m.parameters.length;
                            });

                            if (matchingArityMethods.length > 0) {
                                const argumentTypes = args.map(arg => this.inferExpression(arg));
                                const genericParamNames = astGenericParams.map(p => p.name);

                                // Get GenericTypeDescriptions for constraint validation
                                const genericParamTypes = astGenericParams.map(p => this.getType(p)) as GenericTypeDescription[];

                                for (const initMethod of matchingArityMethods) {
                                    const parameterTypes = initMethod.parameters.map(p => p.type);

                                    let substitutions = this.inferGenericsFromArguments(
                                        genericParamNames,
                                        parameterTypes,
                                        argumentTypes
                                    );

                                    // Resolve remaining generics from operator constraints
                                    if (ref.operatorConstraints?.length) {
                                        this.resolveGenericsFromOperatorConstraints(
                                            ref.operatorConstraints,
                                            substitutions,
                                            genericParamNames,
                                            node
                                        );
                                    }

                                    // What the arguments leave open comes from the expected type (2.3.4, 3.4.3).
                                    const isOpen = (name: string) => { const t = substitutions.get(name); return !t || isNeverType(t); };
                                    if (genericParamNames.some(isOpen)) {
                                        let expected = this.getExpectedType(node);
                                        if (expected && isNullableType(expected)) expected = expected.baseType;
                                        if (expected && isReferenceType(expected) && expected.declaration === ref &&
                                            expected.genericArgs.length === genericParamNames.length) {
                                            genericParamNames.forEach((name, i) => { if (isOpen(name)) substitutions.set(name, expected.genericArgs[i]); });
                                        }
                                    }
                                    const open = genericParamNames.filter(isOpen);
                                    if (open.length > 0) {
                                        const openMsg = `Cannot infer type argument '${open[0]}' of '${ref.name}': neither the constructor arguments nor the context determine it; give the type arguments explicitly`;
                                        this.recordTypeError(node, openMsg, ErrorCode.TC_GENERIC_CANNOT_INFER);
                                        return this.typeFactory.createErrorType(openMsg, undefined, node);
                                    }

                                    // Validate inferred types against generic parameter constraints
                                    for (let i = 0; i < genericParamTypes.length; i++) {
                                        const param = genericParamTypes[i];
                                        const inferredType = substitutions.get(param.name);
                                        if (inferredType && !isNeverType(inferredType)) {
                                            const constraint = param.constraint
                                                ? this.typeUtils.substituteGenerics(param.constraint, substitutions)
                                                : param.constraint;
                                            const constraintCheck = this.typeUtils.validateGenericConstraint(inferredType, constraint);
                                            if (!constraintCheck.success) {
                                                const boundMsg = constraintCheck.message || `Inferred type does not satisfy generic constraint`;
                                                this.recordTypeError(node, boundMsg, ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED);
                                                return this.typeFactory.createErrorType(boundMsg, undefined, node);
                                            }
                                        }
                                    }

                                    // Create a ReferenceType with the inferred generic args
                                    const inferredGenericArgs = genericParamNames.map(
                                        name => substitutions.get(name) ?? this.typeFactory.createNeverType()
                                    );
                                    return this.typeFactory.createReferenceType(ref, inferredGenericArgs, node);
                                }
                            }
                        }
                    }
                }
            }

            return this.getType(node.instanceType);
        }

        const missingMsg = "'new' names the class it creates: new C(…)";
        this.recordTypeError(node, missingMsg, ErrorCode.TC_NEW_MISSING_TYPE);
        return this.typeFactory.createErrorType(missingMsg, undefined, node);
    }

    /**
     * The function type a lambda is expected to have (3.4.2): the expected type itself, under
     * a nullable, or the function type an alias names (2.3.2).
     */
    private expectedFunctionType(lambda: ast.LambdaExpression): FunctionTypeDescription | undefined {
        let expected = this.getExpectedType(lambda);
        for (let depth = 0; depth < 4 && expected; depth++) {
            if (isNullableType(expected)) expected = expected.baseType;
            else if (isReferenceType(expected)) expected = this.typeUtils.resolveDeepIfReference(expected);
            else break;
        }
        return expected && isFunctionType(expected) ? expected : undefined;
    }

    private inferLambdaExpression(node: ast.LambdaExpression): TypeDescription {
        // Get expected lambda type for parameter inference
        const expectedFnType = this.expectedFunctionType(node);

        const params = node.header.args?.map((arg, index) => {
            let paramType: TypeDescription;

            if (arg.type) {
                // Explicit type annotation
                paramType = this.getType(arg.type);
            } else if (expectedFnType && index < expectedFnType.parameters.length) {
                // Infer from expected function type (with partial generic inference)
                paramType = expectedFnType.parameters[index].type;
            } else {
                // No type available
                paramType = this.typeFactory.createErrorType(
                    `Parameter '${arg.name ?? '<unnamed>'}' requires type annotation or must be in a context where type can be inferred`,
                    this.isArgumentOfUnresolvedOverload(node) ? REPORTED_BY_VALIDATOR_CAUSE : { code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER },
                    arg
                );
            }

            return this.typeFactory.createFunctionParameterType(
                arg.name ?? '',
                paramType,
                arg.isMut
            );
        }) ?? [];

        const isCoroutine = node.fnType === 'cfn';

        let returnType: TypeDescription;
        if (node.header.returnType) {
            // Explicit return/yield type provided
            returnType = this.getType(node.header.returnType);
        } else {
            // Infer type from body
            if (isCoroutine) {
                // For coroutine lambdas: infer from yield expressions
                returnType = this.inferYieldTypeFromBody(node.body, node.expr);
            } else {
                // For regular function lambdas: infer from return statements
                returnType = this.inferReturnTypeFromBody(node.body, node.expr);
            }
            const contextual = !isCoroutine && expectedFnType ? this.contextualLambdaResult(node, expectedFnType.returnType) : undefined;
            if (contextual) returnType = contextual;
        }

        // Check return completeness for block-body lambdas
        if (!isCoroutine && node.body && !node.expr) {
            this.checkReturnCompleteness(node, returnType, node.body);
        }

        return this.typeFactory.createFunctionType(params, returnType, node.fnType, [], node);
    }

    /** The result type a lambda's context gives it: a concrete function type's result. */
    lambdaContextResult(lambda: ast.LambdaExpression): TypeDescription | undefined {
        if (lambda.header?.returnType || lambda.fnType === 'cfn') return undefined;
        let expected = this.getExpectedType(lambda);
        if (expected && isNullableType(expected)) expected = expected.baseType;
        if (!expected || !isFunctionType(expected)) return undefined;
        const result = expected.returnType;
        return isErrorType(result) || containsGenericType(result) ? undefined : result;
    }

    /**
     * The result type the context gives a lambda without one, when every value it returns
     * fits that type: an unsuffixed literal adapts to it as to any expected type.
     */
    private contextualLambdaResult(node: ast.LambdaExpression, expected: TypeDescription): TypeDescription | undefined {
        if (isErrorType(expected) || containsGenericType(expected)) return undefined;
        const values = node.expr ? [node.expr] : node.body ? this.collectReturnStatements(node.body).map(r => r.expr) : [];
        if (values.length === 0) return undefined;
        // A block body's returns are each checked against it where they are written
        if (!node.expr) return expected;
        const fits = (value: ast.Expression | undefined) => value
            ? this.isValueAssignable(value, expected).success || this.commonTypeLiteral(value)?.adaptsTo(expected) === true
            : this.typeUtils.resolveIfReference(expected).kind === TypeKind.Void;
        return values.every(fits) ? expected : undefined;
    }

    /**
     * Infer the type of a conditional expression (if-then-else).
     * 
     * In a compiled language, all branches must return the SAME type (or compatible types).
     * Uses `getCommonType` to find the common type of all branches.
     * 
     * Example:
     * ```
     * if n < 2 => n else fib(n-1) + fib(n-2)  // all u32
     * ```
     */
    private inferConditionalExpression(node: ast.ConditionalExpression): TypeDescription {
        const branches = [...(node.thens ?? []), ...(node.elseExpr ? [node.elseExpr] : [])];
        if (branches.length === 0) {
            return this.typeFactory.createVoidType(node);
        }
        const types = branches.map(b => this.inferExpression(b));
        const result = this.branchesResult(branches, types, this.branchesTarget(node));
        if (isErrorType(result) && !isAlreadyReportedError(result)) {
            return this.isEmptyArrayValue(node) ? result : this.noCommonTypeAt(node, result, ErrorCode.TC_EXPR_NO_COMMON_TYPE);
        }
        return result;
    }

    /**
     * The type of the branches of an `if`, `match` or `select` expression (2.9.20): their common
     * type (3.4.4), or, when the context expects a type, that type once each branch is checked
     * against it, also where the branches have no common type of their own.
     */
    private branchesResult(branches: readonly (ast.Expression | undefined)[], types: readonly TypeDescription[],
        expected: TypeDescription | undefined): TypeDescription {
        const contextual = this.contextualValueResult(branches, types, expected);
        if (contextual) return contextual;
        // a value whose type is an error makes the whole one, as in the compiler's join: a target
        // still types it, and nothing more is reported (2.5.1)
        const failed = types.find((t, i) => isErrorType(t) && t.message !== '__recursion_placeholder__' &&
            !(branches[i] && this.isEmptyArrayValue(branches[i]!)));
        if (failed && isErrorType(failed)) {
            return this.isBranchesTarget(expected) ? expected : this.typeFactory.createErrorType(failed.message, REPORTED_BY_VALIDATOR_CAUSE);
        }
        const common = this.commonTypeOfValues(branches, types);
        if (!isErrorType(common)) return common;
        if (this.valuesFit(branches, types, expected)) return expected;
        // values with no common type are each checked against a target (`checkBranchesAgainstTarget`)
        return this.isBranchesTarget(expected) && !types.some(t => isErrorType(t) && t.message === '__recursion_placeholder__') ? expected : common;
    }

    /** Whether a context type checks each value of an `if`, `match` or `select`: a known type, with no type parameter still to infer. */
    isBranchesTarget(expected: TypeDescription | undefined): expected is TypeDescription {
        return !!expected && !isErrorType(expected) && expected.kind !== TypeKind.Any && expected.kind !== TypeKind.Unset && !containsGenericType(expected);
    }

    /**
     * The type the context of an `if`, `match` or `select` expression gives it, against which
     * its values are checked when they have no common type of their own (2.9.20). The right
     * operand of `??` only adapts literals: there the common type stays the rule.
     */
    branchesTarget(node: ast.ConditionalExpression | ast.MatchExpression | ast.SelectExpression): TypeDescription | undefined {
        const parent = node.$container;
        if (ast.isBinaryExpression(parent) && parent.op === '??' && parent.right === node) return undefined;
        return this.getExpectedType(node);
    }

    /** The values of an `if`, `match` or `select` expression (2.9.20). */
    branchValues(node: ast.ConditionalExpression | ast.MatchExpression | ast.SelectExpression): ast.Expression[] {
        if (ast.isConditionalExpression(node)) return [...(node.thens ?? []), ...(node.elseExpr ? [node.elseExpr] : [])];
        if (ast.isMatchExpression(node)) return this.matchArms(node);
        return this.selectBranches(node);
    }

    /** Whether every value fits the expected type, checked as a value of that context. */
    private valuesFit(expressions: readonly (ast.Expression | undefined)[], types: readonly TypeDescription[],
        expected: TypeDescription | undefined): expected is TypeDescription {
        if (!expected || isErrorType(expected) || expected.kind === TypeKind.Any || expected.kind === TypeKind.Unset ||
            types.some(t => isErrorType(t) || t.kind === TypeKind.Any || t.kind === TypeKind.Unset)) return false;
        return expressions.every((expr, index) => expr ? this.isValueAssignable(expr, expected, types[index]).success
            : this.typeUtils.isAssignable(types[index], expected).success);
    }

    /** Original binding evidence may justify an expected result, not arbitrary view widening. */
    private contextualValueResult(expressions: readonly (ast.Expression | undefined)[], types: readonly TypeDescription[],
        expected: TypeDescription | undefined): TypeDescription | undefined {
        // Keep ordinary common-type inference unless a value specifically needs
        // its original binding type. This does not add target-directed view joins.
        if (!expected || !types.some(t => !this.typeUtils.isAssignable(t, expected).success)) return undefined;
        return this.valuesFit(expressions, types, expected) ? expected : undefined;
    }

    /**
     * A combination with no common type is reported once, at the construct that combines
     * the values; the error type it yields originates there, so the enclosing declaration
     * does not report it again.
     */
    private noCommonTypeAt(node: AstNode, failure: TypeDescription, code: string): TypeDescription {
        const message = (failure as { message?: string }).message || 'Type error';
        this.recordTypeError(node, message, code);
        return this.typeFactory.createErrorType(message, undefined, node);
    }

    /**
     * The common type (3.4.4) of the values several paths produce, with the operands that
     * are unsuffixed literals or `[]` free to take the others' type. Recursion placeholders
     * do not take part while real types exist.
     */
    commonTypeOfValues(exprs: readonly (ast.Expression | undefined)[], types: readonly TypeDescription[]): TypeDescription {
        const isPlaceholder = (t: TypeDescription) => isErrorType(t) && t.message === '__recursion_placeholder__';
        let indices = types.map((_, i) => i);
        if (indices.some(i => !isPlaceholder(types[i]))) indices = indices.filter(i => !isPlaceholder(types[i]));
        if (indices.length === 0) return this.typeFactory.createVoidType();
        const withEmpty = this.emptyLiteralJoin(indices.map(i => exprs[i]), indices.map(i => types[i]));
        if (withEmpty) return withEmpty;
        return this.typeUtils.getCommonType(
            indices.map(i => types[i]),
            indices.map(i => this.commonTypeLiteral(exprs[i])));
    }

    /**
     * An operand that may take the type of the operands beside it: an unsuffixed numeric
     * literal (within its range), `[]`, or an array literal of such literals.
     */
    private commonTypeLiteral(expr: ast.Expression | undefined): CommonTypeLiteral | undefined {
        if (!expr) return undefined;
        if (this.unsuffixedNumericLiteral(expr)) {
            return { adaptsTo: target => this.literalNumericKind(expr, target) !== undefined };
        }
        if (ast.isArrayConstructionExpression(expr)) {
            const values = expr.values ?? [];
            if (values.length === 0) {
                return { adaptsTo: target => this.arrayElementTarget(target) !== undefined };
            }
            const inner = values.map(v => ast.isExpressionElement(v) ? this.commonTypeLiteral(v.expr) : undefined);
            if (inner.every(i => i !== undefined)) {
                return {
                    adaptsTo: target => {
                        const element = this.arrayElementTarget(target);
                        return element !== undefined && inner.every(i => i!.adaptsTo(element));
                    }
                };
            }
        }
        return undefined;
    }

    /**
     * Infer the type of a match expression.
     * 
     * In a compiled language, all arms must return the SAME type (or compatible types).
     * Uses `getCommonType` to find the common type of all arms.
     * 
     * Example:
     * ```
     * match n {
     *     0 => 0u32,        // u32
     *     1 => 1u32,        // u32
     *     _ => fib(n-1),    // u32 (from base cases)
     * }  // → u32
     * ```
     */
    private inferMatchExpression(node: ast.MatchExpression): TypeDescription {
        // Get types from all match arms
        const arms = [...(node.cases?.map(c => c.body) ?? []), ...(node.defaultExpr ? [node.defaultExpr] : [])];
        const armTypes = arms.map(arm => this.inferExpression(arm));

        if (armTypes.length === 0) {
            return this.typeFactory.createVoidType(node);
        }

        // Find the common type (not a union!)
        const result = this.branchesResult(arms, armTypes, this.branchesTarget(node));
        if (isErrorType(result) && !isAlreadyReportedError(result)) {
            return this.isEmptyArrayValue(node) ? result : this.noCommonTypeAt(node, result, ErrorCode.TC_EXPR_NO_COMMON_TYPE);
        }
        return result;
    }

    /**
     * Check that all code paths in a function/method/lambda body return a value.
     * Only checks for non-void, non-error return types.
     */
    private checkReturnCompleteness(node: AstNode, returnType: TypeDescription, body: ast.BlockStatement): void {
        if (isErrorType(returnType)) return;

        // Resolve the return type to check if it's void
        const resolved = this.typeUtils.resolveDeepIfReference(returnType);
        if (resolved.kind === TypeKind.Void) return;
        if (isNeverType(resolved)) return;

        // TypeGuardType is non-void (it's bool at runtime)
        // So type guard functions must also return on all paths

        const ctx: ReturnPathContext = { typeProvider: this, typeUtils: this.typeUtils };
        if (!allPathsReturn(body, ctx)) {
            this.recordTypeError(node, 'Not all code paths return a value', 'TCE292');
        }
    }

    private inferLetInExpression(node: ast.LetInExpression): TypeDescription {
        return node.expr ? this.inferExpression(node.expr) : this.typeFactory.createVoidType(node);
    }

    private inferDoExpression(node: ast.DoExpression): TypeDescription {
        // Do expressions infer their type from return statements within the block
        // Similar to function return type inference, but only for this do block
        if (node.body) {
            // A return no path reaches gives the block no value (3.4.4 rule 1)
            const returnStatements = this.collectReturnStatementsFromDo(node.body).filter(r => {
                const block = ast.isBlockStatement(r.$container) ? r.$container : undefined;
                return !block || !block.statements.slice(0, block.statements.indexOf(r)).some(s => statementDefinitelyTerminates(s));
            });

            if (returnStatements.length === 0) {
                if (ast.isChannelBuilderExpression(node.$container) && !allPathsReturn(node.body, { typeProvider: this, typeUtils: this.typeUtils })) {
                    this.recordTypeError(node, 'Not all code paths of the builder supply a message with return', ErrorCode.TC_MISSING_RETURN);
                }
                return blockDefinitelyTerminates(node.body, this)
                    ? this.typeFactory.createNeverType(node)
                    : this.typeFactory.createVoidType(node);
            }

            // Get types of all return expressions
            const doReturnExprs = returnStatements.map(stmt => stmt.expr);
            const allReturnTypes = doReturnExprs
                .map(expr => expr ? this.getType(expr) : this.typeFactory.createVoidType());

            if (allReturnTypes.length === 0) {
                return this.typeFactory.createVoidType(node);
            }

            // Check that all paths return (since we have some returns, all paths should)
            const doCtx: ReturnPathContext = { typeProvider: this, typeUtils: this.typeUtils };
            if (!allPathsReturn(node.body, doCtx)) {
                if (ast.isChannelBuilderExpression(node.$container)) {
                    this.recordTypeError(node, 'Not all code paths of the builder supply a message with return', ErrorCode.TC_MISSING_RETURN);
                } else {
                    this.recordTypeError(node, 'Not all code paths in do-expression return a value', 'TCE293');
                }
            }

            // With an expected type each return is checked against it where it is written
            // (2.9.22); without one the returns combine into a common type.
            // A builder's block checks its message as a whole (2.9.29); a `??` fallback combines
            // with the left side by the common-type rules (2.9.2), its literals adapting to it.
            const expected = ast.isChannelBuilderExpression(node.$container) || this.isCoalesceFallback(node) ? undefined : this.getExpectedType(node);
            if (expected && !isErrorType(expected) && expected.kind !== TypeKind.Any && expected.kind !== TypeKind.Unset) {
                return expected;
            }
            // A builder whose returns each fit the message type gives that type, as when a
            // target checks each arm instead of a common type (the compiler's join with `want`)
            const message = ast.isChannelBuilderExpression(node.$container) ? this.builderMessageType(node.$container) : undefined;
            if (message && !isErrorType(message) &&
                doReturnExprs.every((e, i) => !!e && this.isValueAssignable(e, message, allReturnTypes[i]).success)) {
                return message;
            }
            const doResult = this.commonTypeOfValues(doReturnExprs, allReturnTypes);
            if (isErrorType(doResult)) {
                return this.isEmptyArrayValue(node) ? doResult : this.noCommonTypeAt(node, doResult, ErrorCode.TC_EXPR_NO_COMMON_TYPE);
            }
            return doResult;
        }

        return this.typeFactory.createVoidType(node);
    }

    private inferTypeCastExpression(node: ast.TypeCastExpression): TypeDescription {
        if (!node.destType) {
            return this.typeFactory.createErrorType('Cast has no target type (parse error)', PARSE_RECOVERY_CAUSE, node);
        }
        // Only the same variant declaration can supply omitted constructor args.
        let type = this.typeUtils.contextualizeConstructorType(this.getType(node.left), this.getType(node.destType));

        type = this.typeUtils.preserveConstInView(this.getType(node.left), type, node.castType === 'as?');

        // The target as written stays: a generic variant keeps its name and arguments for patterns
        if (node.castType === "as?" && !isNullableType(this.typeUtils.resolveIfReference(type))) {
            return this.typeFactory.createNullableType(type);
        }

        return type
    }

    private inferThisExpression(node: ast.ThisExpression): TypeDescription {
        // Find enclosing class
        const classNode = enclosing(node, ast.isClassType);
        if (classNode) {
            return this.getType(classNode);
        }

        // Find enclosing implementation type
        const implNode = enclosing(node, ast.isImplementationType);
        if (implNode) {
            return this.getType(implNode);
        }

        // Find enclosing struct prototype declaration.
        // Return a reference to the prototype's target TypeDeclaration so that `this`
        // preserves the alias identity — `this` inside `prototype Z` has type `Z`,
        // not the underlying struct. This ensures prototype method lookup uses Z's
        // prototype (not the struct's or Vec2's prototype).
        const protoNode = enclosing(node, ast.isStructPrototypeDeclaration);
        if (protoNode) {
            const targetDecl = protoNode.target?.ref;
            if (targetDecl && ast.isTypeDeclaration(targetDecl)) {
                // Build generic args from the target struct's type parameters.
                // For `type Pair<T> = struct { ... }; prototype Pair { ... }`,
                // `this` has type `Pair<T>` (not `Pair<>`) so that field types
                // involving T resolve correctly within the prototype body.
                const genericArgs = (targetDecl.genericParameters ?? []).map(
                    gp => this.inferGenericType(gp) as TypeDescription
                );
                return this.typeFactory.createReferenceType(targetDecl, genericArgs, node);
            }
        }

        // Find enclosing builtin prototype definition (e.g., `prototype for string { ... }`).
        // `this` inside a bodied BuiltinSymbolFn refers to the builtin type.
        const builtinDef = enclosing(node, ast.isBuiltinDefinition);
        if (builtinDef) {
            switch (builtinDef.name) {
                case 'string': return this.typeFactory.createStringType(node);
                case 'array': return this.typeFactory.createArrayType(
                    this.typeFactory.createGenericType('T', undefined, undefined, node), node);
                default: return this.typeFactory.createStringType(node);
            }
        }

        // reported once, at `this`; what is read through it reports nothing more
        this.recordTypeError(node, "'this' exists only in a method of a class, an implementation or a prototype", ErrorCode.TC_THIS_OUTSIDE_CLASS);
        return this.typeFactory.createErrorType("'this' exists only in a method of a class, an implementation or a prototype", REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    private inferSelfType(node: ast.SelfType): TypeDescription {
        // Stop at the nearest binder: an inline interface nested in a class
        // owns its Self independently of the enclosing class.
        const owner = AstUtils.getContainerOfType(node,
            n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isInterfaceType(n));
        if (owner && (ast.isClassType(owner) || ast.isImplementationType(owner) || ast.isInterfaceType(owner))) {
            // A supertype may itself contain this Self (Base<Self>). Defer its
            // capabilities until the Self descriptor is cached; never substitute
            // an empty contract as a recursion shortcut.
            return this.typeFactory.createSelfType(() => owner.superTypes.map(st => this.getType(st)), node);
        }

        // In a struct prototype Self is the prototype's struct type, with its type arguments (3.1.19).
        const target = enclosing(node, ast.isStructPrototypeDeclaration)?.target?.ref;
        if (target && ast.isTypeDeclaration(target)) {
            const genericArgs = (target.genericParameters ?? []).map(gp => this.inferGenericType(gp) as TypeDescription);
            return this.typeFactory.createReferenceType(target, genericArgs, node);
        }

        const selfErrMsg = "Type 'Self' can only be used inside a class, interface, implementation block or struct prototype";
        this.recordTypeError(node, selfErrMsg);
        // outside a prototype the validator reports it (`checkSelfTypeContext`, type.self-outside)
        const reported = !enclosing(node, ast.isStructPrototypeDeclaration);
        return this.typeFactory.createErrorType(selfErrMsg, reported ? REPORTED_BY_VALIDATOR_CAUSE : undefined, node);
    }

    /**
     * A yield expression's result is the next resume inputs (2.5.10): nothing for a coroutine
     * without parameters, the one input's type, or the inputs as a tuple to destructure.
     */
    private inferYieldExpression(node: ast.YieldExpression): TypeDescription {
        const owner = enclosing(node.$container, isFunctionOrMethod);
        const fnType = owner && !ast.isCoroutineExpression(owner) ? this.typeUtils.resolveIfReference(this.getType(owner)) : undefined;
        if (!fnType || !isFunctionType(fnType) || fnType.fnType !== 'cfn' || fnType.parameters.length === 0) {
            return this.typeFactory.createVoidType(node);
        }
        if (fnType.parameters.length === 1) return fnType.parameters[0].type;
        return this.typeFactory.createTupleType(fnType.parameters.map(p => p.type), node);
    }

    private inferCoroutineExpression(node: ast.CoroutineExpression): TypeDescription {
        // `coro stepped` keeps the defaults of the function it names: `st()` may leave them out (2.5.10)
        const declared = ast.isQualifiedReference(node.fn) && ast.isFunctionDeclaration(node.fn.reference?.ref) && !node.fn.genericArgs?.length
            ? node.fn.reference.ref : undefined;
        const target = declared ? this.getType(declared) : this.inferExpression(node.fn);
        if (isErrorType(target)) return target;
        let fnType = this.typeUtils.resolveIfReference(target);
        if (isGenericType(fnType) && fnType.constraint) fnType = this.typeUtils.resolveIfReference(fnType.constraint);
        if (isFunctionType(fnType) && fnType.fnType === 'cfn') {
            return this.typeFactory.createCoroutineType(fnType.parameters, fnType.returnType, node);
        }
        const msg = `'coro' takes a coroutine function (cfn), not ${target.toString()}`;
        this.recordTypeError(node, msg, ErrorCode.TC_COROUTINE_TARGET_NOT_CFN);
        return this.typeFactory.createErrorType(msg, undefined, node);
    }

    // ========================================================================
    // Concurrency Expression Inference
    // ========================================================================

    private inferSpawnExpression(node: ast.SpawnExpression): TypeDescription {
        const fnType = this.inferExpression(node.fn);
        if (isErrorType(fnType)) return fnType;

        // `spawn` takes a call (2.9.26): any other operand is invalid source, and the
        // expression is still a process of the operand's type, as in the compiler
        if (!ast.isFunctionCall(node.fn)) {
            this.recordTypeError(node, "'spawn' requires a function call", ErrorCode.TC_INVALID_SOURCE);
            return this.typeFactory.createProcessType(fnType, node, node.isShared);
        }

        // Validation: spawned function/closure must not have mut parameters; a type
        // parameter bounded by a function type is called as that function (2.6.2).
        let calleeType = this.typeUtils.resolveIfReference(this.inferExpression(node.fn.expr));
        if (isGenericType(calleeType) && calleeType.constraint) calleeType = this.typeUtils.resolveIfReference(calleeType.constraint);
        if (isFunctionType(calleeType)) {
            const mutParam = calleeType.parameters.find(p => p.isMut);
            if (mutParam) {
                const msg = `Cannot spawn a function with 'mut' parameter '${mutParam.name}'. Spawned processes cannot share mutable references.`;
                this.recordTypeError(node, msg, 'TCE280');
                return this.typeFactory.createErrorType(msg, undefined, node);
            }
        }

        // The spawned expression's inferred type IS the return type of the called function
        // That becomes T in process<T>
        return this.typeFactory.createProcessType(fnType, node, node.isShared);
    }

    private inferChannelConstructionExpression(node: ast.ChannelConstructionExpression): TypeDescription {
        const elementType = this.getType(node.channelType);
        if (isErrorType(elementType)) return elementType;

        this.checkCapacity(node.capacity);
        return this.typeFactory.createChannelType(elementType, node);
    }

    private inferInboxConstructionExpression(node: ast.InboxConstructionExpression): TypeDescription {
        const elementType = this.getType(node.elementType);
        if (isErrorType(elementType)) return elementType;
        this.checkCapacity(node.capacity);
        return this.typeFactory.createTupleType([
            this.typeFactory.createSenderType(elementType, node),
            this.typeFactory.createReceiverType(elementType, node, true)
        ], node);
    }

    /** The payload type `T` of the `shared<T>` a `when` targets, or undefined when it is no shared handle. */
    whenPayloadType(node: ast.WhenExpression): TypeDescription | undefined {
        if (!node.handle) return undefined;
        const handle = this.typeUtils.resolveIfReference(this.inferExpression(node.handle));
        return isProcessType(handle) && handle.isShared ? handle.valueType : undefined;
    }

    /**
     * `process.exit(code: uint)` ends the process, `process.awaitAll(hs)` waits for every handle
     * (3.1.23); `process` has no other member called this way.
     */
    private inferProcessStaticCall(node: ast.ProcessStaticCall): TypeDescription {
        if (node.member === 'awaitAll') return this.inferAwaitAll(node);
        if (node.member !== 'exit') {
            const intrinsic = this.ownerIntrinsic(node);
            if (intrinsic) return intrinsic;
            const msg = `'process' has no member '${node.member}'`;
            this.recordTypeError(node, msg, ErrorCode.TC_MEMBER_NOT_FOUND);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        const arg = node.args?.[0];
        const argType = arg ? this.typeUtils.resolveIfReference(this.inferExpression(arg)) : undefined;
        if ((node.args?.length ?? 0) !== 1 || !argType || (!isErrorType(argType) && argType.kind !== TypeKind.Uint &&
            !(ast.isIntegerLiteral(arg) && !isErrorType(argType)))) {
            if (!argType || !isErrorType(argType)) {
                this.recordTypeError(arg ?? node, `'process.exit' takes one uint exit code`, ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            }
        }
        return this.typeFactory.createNeverType(node);
    }

    /**
     * `process.awaitAll(handles: process<T>[]) -> (T[], ProcessStatus[])` (3.1.23): the results and
     * the statuses, in the order of the handles. `T` is no process, channel, sender, receiver or
     * inbox type: such a handle has no value for a process that did not end with Ok.
     */
    private inferAwaitAll(node: ast.ProcessStaticCall): TypeDescription {
        const args = node.args ?? [];
        if (args.length !== 1) {
            const msg = `'process.awaitAll' takes one argument, an array of process handles, but got ${args.length}`;
            this.recordTypeError(node, msg, ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        const handles = this.typeUtils.resolveIfReference(this.inferExpression(args[0]));
        if (isErrorType(handles)) return handles;
        const handle = isArrayType(handles) ? this.typeUtils.resolveIfReference(handles.elementType) : undefined;
        if (!handle || !isProcessType(handle) || handle.isShared) {
            const msg = `'process.awaitAll' takes an array of process handles, not '${handles.toString()}'`;
            this.recordTypeError(node, msg, ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        const value = this.typeUtils.resolveIfReference(handle.valueType);
        if (isProcessType(value) || isChannelType(value) || isSenderType(value) || isReceiverType(value)) {
            this.recordTypeError(args[0], `'process.awaitAll' takes no process whose result is a process or channel handle: ` +
                `one that did not end with Ok would leave no handle in its slot - give the result a nullable type`, ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
        }
        const prototype = this.getProcessPrototype();
        const awaited = isPrototypeType(prototype) ? prototype.methods.find(m => m.name === 'await')?.functionType.returnType : undefined;
        const resolvedAwait = awaited && this.typeUtils.resolveIfReference(awaited);
        const status = resolvedAwait && isTupleType(resolvedAwait) ? resolvedAwait.elementTypes[1] : this.typeFactory.createAnyType();
        return this.typeFactory.createTupleType([this.typeFactory.createArrayType(handle.valueType), this.typeFactory.createArrayType(status)], node);
    }

    /**
     * The owner's intrinsics, which belong to `std.concurrent.shared` (3.10.4):
     * `process.sharedSpawn(rx, th)` starts the owner and gives its `process<T>`,
     * `process.closeOnDrop(h, tx)` closes the mailbox with the last handle. Elsewhere
     * `process` has no such member.
     */
    private ownerIntrinsic(node: ast.ProcessStaticCall): TypeDescription | undefined {
        const manager = this.services.shared.workspace.WorkspaceManager;
        if (!(manager instanceof TCWorkspaceManager) || !manager.isStdlibModule(AstUtils.getDocument(node), ['concurrent', 'shared'])) return undefined;
        if (node.member === 'sharedSpawn') {
            const argTypes = (node.args ?? []).map(arg => this.typeUtils.resolveIfReference(this.inferExpression(arg)));
            const initializer = argTypes[1];
            const result = initializer && isFunctionType(initializer)
                ? initializer.returnType
                : this.typeFactory.createErrorType(`'process.sharedSpawn' takes a receive end and an initializer`, undefined, node);
            return this.typeFactory.createProcessType(result, node);
        }
        if (node.member === 'closeOnDrop') {
            (node.args ?? []).forEach(arg => this.inferExpression(arg));
            return this.typeFactory.createVoidType(node);
        }
        return undefined;
    }

    /**
     * Why a value of this type is not a foreach source (2.10.7), or undefined when it is one,
     * or may be one in some instance (a type parameter).
     */
    foreachSourceProblem(sourceType: TypeDescription): string | undefined {
        const collectionType = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(sourceType));
        if (isErrorType(collectionType) || isGenericType(collectionType)) return undefined;
        if (isNullableType(collectionType)) return 'a foreach source must be known to be non-null; check it first';
        if (isStringType(collectionType) || isStringLiteralType(collectionType) || isStringEnumType(collectionType)) return undefined;
        if (isCoroutineType(collectionType)) return 'a coroutine instance is iterated by calling it, as in \'foreach v in co(args)\'';
        if (isArrayType(collectionType)) return undefined;
        if (this.extractIterableInterface(collectionType)) return undefined;
        return 'a foreach takes an array, a string, an integer range, a coroutine call, ' +
            'or an object whose getIterator() gives hasNext() -> bool and next() -> (K, V)';
    }

    /** `string.validate(bytes)` (3.1.13): the bytes as a string when they are valid UTF-8, else null. */
    private inferStringStaticCall(node: ast.StringStaticCall): TypeDescription {
        if (node.member !== 'validate') {
            const msg = `'string' has no member '${node.member}'`;
            this.recordTypeError(node, msg, ErrorCode.TC_MEMBER_NOT_FOUND);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        const arg = node.args?.[0];
        const argType = arg ? this.typeUtils.resolveIfReference(this.inferExpression(arg)) : undefined;
        const element = argType && isArrayType(argType) ? this.typeUtils.resolveIfReference(argType.elementType) : undefined;
        if ((node.args?.length ?? 0) !== 1 || !element || element.kind !== TypeKind.Byte) {
            if (!argType || !isErrorType(argType)) {
                this.recordTypeError(arg ?? node, `'string.validate' takes one byte[]`, ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH);
            }
        }
        return this.typeFactory.createNullableType(this.typeFactory.createStringType(node), node);
    }

    private inferWhenBinder(node: ast.WhenBinder): TypeDescription {
        const payload = this.whenPayloadType(node.$container);
        // the `when` reports a handle that is not a shared handle; its binding stays silent
        return payload ?? this.typeFactory.createErrorType(`'when' takes a shared handle`, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    private inferWhenExpression(node: ast.WhenExpression): TypeDescription {
        if (node.handle && !this.whenPayloadType(node)) {
            const handle = this.inferExpression(node.handle);
            if (!isErrorType(handle)) {
                this.recordTypeError(node.handle, `'when' takes a shared handle, not '${handle.toString()}'`, ErrorCode.TC_WHEN_NOT_A_HANDLE);
            }
        }
        return node.expr ? this.inferExpression(node.expr) : this.typeFactory.createVoidType(node);
    }

    /** The message type of `with ch.send`: the element type of a channel or sender `ch`. */
    builderMessageType(node: ast.ChannelBuilderExpression): TypeDescription | undefined {
        const target = node.target;
        if (!ast.isMemberAccess(target) || target.element?.$refText !== 'send' || target.isNullable) return undefined;
        const endpoint = this.typeUtils.resolveIfReference(this.inferExpression(target.expr));
        return isChannelType(endpoint) || isSenderType(endpoint) ? endpoint.elementType : undefined;
    }

    /**
     * True when `node` is the target of a message builder that is not the `send` of a
     * channel or of a sender (3.10.3). That target has one error, the builder's.
     */
    isInvalidBuilderTarget(node: AstNode): boolean {
        const builder = node.$container;
        return ast.isChannelBuilderExpression(builder) && builder.target === node && !this.builderMessageType(builder);
    }

    private inferChannelBuilderExpression(node: ast.ChannelBuilderExpression): TypeDescription {
        if (this.builderMessageType(node)) {
            const sendType = this.typeUtils.resolveIfReference(this.inferExpression(node.target));
            if (isFunctionType(sendType)) return sendType.returnType;
        }
        const msg = `'with' takes the send of a channel or a sender: 'with ch.send { … }'`;
        const receiver = ast.isMemberAccess(node.target) ? node.target.expr : node.target;
        if (receiver && !isErrorType(this.inferExpression(receiver))) {
            this.recordTypeError(node.target, msg, ErrorCode.TC_BUILDER_INVALID_TARGET);
        }
        return this.typeFactory.createErrorType(msg, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    /** A channel or inbox capacity is a uint (3.1.24, 3.10.5); a literal adapts to it. */
    private checkCapacity(capacity: ast.Expression | undefined): void {
        if (!capacity) return;
        const capacityType = this.typeUtils.resolveIfReference(this.inferExpression(capacity));
        if (isErrorType(capacityType) || capacityType.kind === TypeKind.Uint) return;
        if (isIntegerType(capacityType) && this.isLiteralCapacity(capacity)) return;
        this.recordTypeError(capacity, `A capacity is a uint, not '${capacityType.toString()}'`, ErrorCode.TC_CHANNEL_CAPACITY_NOT_INTEGER);
    }

    private isLiteralCapacity(expr: ast.Expression): boolean {
        if (ast.isIntegerLiteral(expr)) return true;
        if (ast.isUnaryExpression(expr)) return !!expr.expr && this.isLiteralCapacity(expr.expr);
        if (ast.isBinaryExpression(expr)) return this.isLiteralCapacity(expr.left) && this.isLiteralCapacity(expr.right);
        if (ast.isConditionalExpression(expr)) return [...expr.thens, ...(expr.elseExpr ? [expr.elseExpr] : [])].every(e => this.isLiteralCapacity(e));
        return false;
    }

    private inferStringConstructionExpression(node: ast.StringConstructionExpression): TypeDescription {
        const argType = this.inferExpression(node.expr);
        if (isErrorType(argType)) return argType;

        const resolved = this.typeUtils.resolveIfReference(argType);

        // string → identity
        if (isStringType(resolved) || isStringLiteralType(resolved)) {
            return this.typeFactory.createStringType(node);
        }

        // numeric, bool → conversion
        if (isNumericType(resolved) || resolved.kind === TypeKind.Bool) {
            return this.typeFactory.createStringType(node);
        }

        // byte[] → UTF-8 decode
        if (isArrayType(resolved)) {
            const elemType = this.typeUtils.resolveIfReference(resolved.elementType);
            if (isIntegerType(elemType) && elemType.kind === TypeKind.Byte) {
                return this.typeFactory.createStringType(node);
            }
        }

        const msg = `string() cannot convert type '${resolved.toString()}'. Accepts primitives, bool, string, and byte[].`;
        this.recordTypeError(node, msg, 'TCE303');
        return this.typeFactory.createErrorType(msg, undefined, node);
    }

    /** `process` has no `self`: a process has no handle to itself (3.1.23). */
    private inferProcessSelfExpression(node: ast.ProcessSelfExpression): TypeDescription {
        const msg = `'process' has no member 'self': a process has no handle to itself; 'process.pid()' gives its pid`;
        this.recordTypeError(node, msg, ErrorCode.TC_MEMBER_NOT_FOUND);
        return this.typeFactory.createErrorType(msg, REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    private inferProcessYieldExpression(node: ast.ProcessYieldExpression): TypeDescription {
        // process.yield() returns void — cooperative yield
        return this.typeFactory.createVoidType(node);
    }

    private inferProcessLinkExpression(node: ast.ProcessLinkExpression): TypeDescription {
        // process.link(target) — links self <-> target, returns u32 status
        const targetType = this.inferExpression(node.target);
        const resolved = this.typeUtils.resolveDeepIfReference(targetType);
        if (!isProcessType(resolved)) {
            const msg = `process.link() expects a process argument, got '${resolved.toString()}'`;
            this.recordTypeError(node, msg);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        return this.typeFactory.createUintType(node);
    }

    private inferProcessUnlinkExpression(node: ast.ProcessUnlinkExpression): TypeDescription {
        // process.unlink(target) — unlinks self <-> target, returns void
        const targetType = this.inferExpression(node.target);
        const resolved = this.typeUtils.resolveDeepIfReference(targetType);
        if (!isProcessType(resolved)) {
            const msg = `process.unlink() expects a process argument, got '${resolved.toString()}'`;
            this.recordTypeError(node, msg);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        return this.typeFactory.createVoidType(node);
    }

    private inferProcessMonitorExpression(node: ast.ProcessMonitorExpression): TypeDescription {
        // process.monitor(target) — self monitors target, returns void
        const targetType = this.inferExpression(node.target);
        const resolved = this.typeUtils.resolveDeepIfReference(targetType);
        if (!isProcessType(resolved)) {
            const msg = `process.monitor() expects a process argument, got '${resolved.toString()}'`;
            this.recordTypeError(node, msg);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        return this.typeFactory.createVoidType(node);
    }

    private inferProcessTrapExitExpression(node: ast.ProcessTrapExitExpression): TypeDescription {
        // process.trapExit(flag) — sets trap_exit on self (0=off, 1=on), returns void
        const flagType = this.inferExpression(node.flag);
        const resolved = this.typeUtils.resolveDeepIfReference(flagType);
        if (!isIntegerType(resolved)) {
            const msg = `process.trapExit() expects an integer argument, got '${resolved.toString()}'`;
            this.recordTypeError(node, msg);
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        return this.typeFactory.createVoidType(node);
    }

    private inferProcessRecvSignalExpression(node: ast.ProcessRecvSignalExpression): TypeDescription {
        // process.recvSignal() — receives signal on self, returns (uint, uint, uint)
        return this.typeFactory.createTupleType([
            this.typeFactory.createUintType(node),
            this.typeFactory.createUintType(node),
            this.typeFactory.createUintType(node),
        ], node);
    }

    private inferSelectExpression(node: ast.SelectExpression): TypeDescription {
        // Collect types from all case body expressions
        const caseTypes: TypeDescription[] = [];
        const caseExprs: ast.Expression[] = [];

        for (const selectCase of node.cases) {
            if (ast.isSelectRecvCase(selectCase)) {
                const channelType = this.inferExpression(selectCase.channel);
                if (!isErrorType(channelType)) {
                    if (!isChannelType(channelType) && !isReceiverType(channelType)) {
                        const msg = `select recv (<<) requires a channel or receiver type, got '${channelType.toString()}'`;
                        this.recordTypeError(selectCase.channel, msg, 'TCE275');
                    }
                }
                if (selectCase.body) {
                    caseExprs.push(selectCase.body);
                    caseTypes.push(this.inferExpression(selectCase.body));
                }
            } else if (ast.isSelectSendCase(selectCase)) {
                if (selectCase.value) {
                    this.inferExpression(selectCase.value);
                }
                if (selectCase.body) {
                    caseExprs.push(selectCase.body);
                    caseTypes.push(this.inferExpression(selectCase.body));
                }
            }
        }

        for (const d of node.defaults) {
            caseExprs.push(d);
            caseTypes.push(this.inferExpression(d));
        }

        if (caseTypes.length === 0) {
            return this.typeFactory.createVoidType(node);
        }

        // Find the common type across all branches
        const result = this.branchesResult(caseExprs, caseTypes, this.branchesTarget(node));
        if (isErrorType(result) && !isAlreadyReportedError(result)) {
            return this.isEmptyArrayValue(node) ? result : this.noCommonTypeAt(node, result, ErrorCode.TC_EXPR_NO_COMMON_TYPE);
        }
        return result;
    }

    // ========================================================================
    // Concurrency Prototype Helpers
    // ========================================================================

    private getProcessPrototype(): TypeDescription {
        return this.getBuiltinPrototype('process', ProcessPrototypeBuiltin);
    }

    private getChannelPrototype(): TypeDescription {
        return this.getBuiltinPrototype('channel', ChannelPrototypeBuiltin);
    }

    private getSenderPrototype(): TypeDescription {
        return this.getBuiltinPrototype('sender', SenderPrototypeBuiltin);
    }

    private getReceiverPrototype(): TypeDescription {
        return this.getBuiltinPrototype('receiver', ReceiverPrototypeBuiltin);
    }

    /**
     * Shared helper for loading a builtin prototype from a document.
     * Searches all definitions for a BuiltinDefinition (not just the first),
     * since prototype files may contain type declarations before the prototype block.
     */
    private getBuiltinPrototype(name: 'array' | 'coro' | 'string' | 'process' | 'channel' | 'sender' | 'receiver' | 'shared', uri: string): TypeDescription {
        if (this.builtinPrototypes.has(name)) {
            return this.builtinPrototypes.get(name)!;
        }
        const document = this.services.shared.workspace.LangiumDocuments.getDocument(URI.parse(uri));
        if (document) {
            const parseResult = document.parseResult.value;
            if (ast.isModule(parseResult)) {
                for (const def of parseResult.definitions) {
                    if (ast.isBuiltinDefinition(def)) {
                        this.builtinPrototypes.set(name, this.getType(def));
                        return this.builtinPrototypes.get(name)!;
                    }
                }
            }
        }
        return this.typeFactory.createPrototypeType(name, [], []);
    }

    private inferDenullExpression(node: ast.DenullExpression): TypeDescription {
        const exprType = this.inferExpression(node.expr);
        if (isErrorType(exprType)) return exprType;

        // Inside an optional chain `!` denulls the member's own value; the chain can still
        // give null (2.9.13.1), so its result stays nullable.
        if (isNullableType(exprType)) {
            return this.hasOptionalChaining(node.expr) ? exprType : exprType.baseType;
        }

        return exprType;
    }

    private inferTupleExpression(node: ast.TupleExpression): TypeDescription {
        if (node.expressions.length === 1) {
            return this.inferExpression(node.expressions[0]);
        }

        const types = node.expressions.map(e => this.inferExpression(e));
        return this.typeFactory.createTupleType(types, node);
    }

    private readonly destructuringInProgress = new Set<ast.DestructuringElement>();

    private inferDestructuringElement(node: ast.DestructuringElement): TypeDescription {
        if (this.destructuringInProgress.has(node)) {
            // as for a `let` of one name: inside a block, a cycle holds a read the use checks report
            return this.cut(() => {
                this.recursionCuts++;
                const inBlock = AstUtils.getContainerOfType(node, ast.isBlockStatement) !== undefined;
                return this.typeFactory.createErrorType('A destructured name depends on its own initializer', inBlock ? REPORTED_BY_VALIDATOR_CAUSE : undefined, node);
            });
        }
        this.destructuringInProgress.add(node);
        try {
            // a name of a `let const` destructuring is read as the const view of its part (3.7)
            const type = this.inferDestructuringElementType(node);
            return node.$container.isConst ? this.constView(type, node) : type;
        } finally {
            this.destructuringInProgress.delete(node);
        }
    }

    private inferDestructuringElementType(node: ast.DestructuringElement): TypeDescription {
        /**
         * let (a, b) = (1, 2) 
         * let (a, _, c) = f() where f() -> (u32, u32, u32)
         */
        // Check if underscore -> return never; `f: _` still reads its field, to check that it exists
        if (node.name === undefined && node.originalName === undefined) {
            return this.typeFactory.createNeverType();
        }

        const index = node.$containerIndex;
        const initializer = node.$container.initializer;
        // Unreachable, but create an error, you never know these days
        if (index == undefined || !ast.isVariableDeclaration(node.$container) || !initializer) {
            return this.typeFactory.createErrorType('Invalid destructuring element', undefined, node);
        }

        /**
         * Wraps a node with a nullable type if the node is nullable
         */
        const wrapNode = (node: ast.DestructuringElement, t: TypeDescription): TypeDescription => {
            return node.isNullable ? this.typeFactory.createNullableType(t, node) : t;
        };
        if (ast.isTupleExpression(initializer) && ast.isVariableDeclTupleDestructuring(node.$container)) {
            const part = initializer.expressions[index];
            return part ? wrapNode(node, this.inferExpression(part))
                : this.typeFactory.createErrorType('The tuple has no value for this name', undefined, node);
        }

        // Infer the type of the initializer, walking the full Reference
        // chain so destructuring through a multi-level named type alias
        // (e.g. `type C = B; type B = A; type A = struct {...}; let pt: C
        // = ...; let {x,y} = pt`) sees the underlying array/tuple/struct
        // shape. A shallow peel only handled the single-alias case; the
        // deep variant is cycle-safe (Set-based visited tracking) and
        // depth-limited (64) per type-utils.ts:174. Layer 2 codegen
        // (tc-compiler.ts) was moved to deep first in 523579a + fab96ab;
        // this is the Layer 1 lockstep commit completing the pair.
        // An array or struct destructuring may annotate the value it takes apart (2.4.1).
        // A part of a read-only value is read-only too (the compiler's `read_through`, 3.7).
        const container = node.$container;
        const annotation = !ast.isVariableDeclTupleDestructuring(container) ? container.annotation : undefined;
        const source = annotation ? this.getType(annotation) : this.inferExpression(initializer);
        const initializerType = this.typeUtils.resolveDeepIfReference(this.typeUtils.patternSubject(this.typeUtils.accessType(source)));
        const wrapPart = (node: ast.DestructuringElement, t: TypeDescription) => wrapNode(node, this.typeUtils.readThrough(source, t));
        /**
         * There are are couple of cases, we need to handle:
         * 1. Initializer is an array
         * 2. Initializer is a tuple
         * 3. Initializer is a struct
         */

        if (isArrayType(initializerType)) {
            if (node.isSpread) {
                return wrapPart(node, this.typeFactory.createArrayType(initializerType.elementType, node));
            }
            else {
                return wrapPart(node, initializerType.elementType);
            }
        }
        else if (isTupleType(initializerType)) {
            const elementType = initializerType.elementTypes[index];
            return elementType
                ? wrapPart(node, elementType)
                : this.typeFactory.createErrorType(`The tuple has no element ${index + 1}`, REPORTED_BY_VALIDATOR_CAUSE, node);
        }
        else {
            // Handle structs and join types that resolve to structs
            const structType = this.services.typing.TypeUtils.asStructType(initializerType);
            if (structType) {
                /**
                 * We need to base struct + we need to remove the previously destructured fields
                 */
                // check if we have a destructuring

                if (node.isSpread) {
                    const structFields = structType.fields;
                    // Grab all previous elements, not including the current one
                    const fieldsToRemove = (node.$container.elements ?? []).slice(0, index).map(e => e.originalName ?? e.name);
                    const newStructType = this.typeFactory.createStructType(structFields.filter(f => !fieldsToRemove.includes(f.name)), false, node);
                    return wrapPart(node, newStructType);
                }
                else {
                    // find the field by name
                    const field = structType.fields.find(f => f.name === (node.originalName ?? node.name));
                    if (field) {
                        return wrapPart(node, field.type);
                    }
                    else {
                        const msg = `Field '${node.originalName ?? node.name}' not found`;
                        this.recordTypeError(node, msg, ErrorCode.TC_MEMBER_NOT_FOUND);
                        return this.typeFactory.createErrorType(msg, REPORTED_BY_VALIDATOR_CAUSE, node);
                    }
                }
            }
        }

        return this.typeFactory.createErrorType('Invalid destructuring element', undefined, node);
    }

    private inferVariantConstructorField(node: ast.VariantConstructorField): TypeDescription {
        return this.getType(node.type);
    }

    private inferStructFieldKeyValuePair(node: ast.StructFieldKeyValuePair): TypeDescription {
        return this.getType(node.expr);
    }

    private inferStructField(node: ast.StructField): TypeDescription {
        return this.getType(node.type);
    }

    private inferFFIMethodHeader(node: ast.FFIMethodHeader): TypeDescription {
        return this.typeFactory.createFunctionType(
            node.header.args?.map(arg => this.typeFactory.createFunctionParameterType(
                arg.name ?? '',
                this.getType(arg.type),
                arg.isMut
            )) ?? [],
            node.header.returnType ? this.getType(node.header.returnType) : this.typeFactory.createVoidType(node),
            'fn',
            [],
            node
        );
    }

    /**
     * Infers the type of a foreach iterator variable (index or value).
     *
     * For arrays (T[]):
     *   - indexVar: u64
     *   - valueVar: T
     *
     * For Iterable<U, V>:
     *   - indexVar: U
     *   - valueVar: V
     */
    private inferSelectRecvVar(node: ast.SelectRecvVar): TypeDescription {
        const selectRecvCase = AstUtils.getContainerOfType(node, ast.isSelectRecvCase);
        if (!selectRecvCase) {
            return this.typeFactory.createErrorType('SelectRecvVar outside select recv case', undefined, node);
        }
        const channelType = this.inferExpression(selectRecvCase.channel);
        if (isErrorType(channelType)) return channelType;
        if (isChannelType(channelType) || isReceiverType(channelType)) {
            return channelType.elementType;
        }
        // the select reports the source (select.recv-not-receiver); its binding stays silent
        return this.typeFactory.createErrorType('select recv requires a channel or receiver type', REPORTED_BY_VALIDATOR_CAUSE, node);
    }

    /** Iteration bindings whose type is being inferred, to stop a source that leads back to its own binding. */
    private readonly iteratorVarsInProgress = new Set<ast.IteratorVar>();

    private inferIteratorVar(node: ast.IteratorVar): TypeDescription {
        if (this.iteratorVarsInProgress.has(node)) {
            return this.cut(() => this.typeFactory.createErrorType('Iteration binding depends on its own source', undefined, node));
        }
        this.iteratorVarsInProgress.add(node);
        try {
            return this.inferIteratorVarType(node);
        } finally {
            this.iteratorVarsInProgress.delete(node);
        }
    }

    private inferIteratorVarType(node: ast.IteratorVar): TypeDescription {
        // Get the containing foreach statement
        const foreachStmt = AstUtils.getContainerOfType(node, ast.isForeachStatement);
        if (!foreachStmt) {
            return this.typeFactory.createErrorType('IteratorVar outside foreach statement', undefined, node);
        }

        // Infer the collection type
        if (ast.isForRangeIterator(foreachStmt)) {
            // It is a for .. in A, B
            if (foreachStmt.iterType) {
                return this.getType(foreachStmt.iterType)
            }

            if (!foreachStmt.start || !foreachStmt.end) {
                return this.typeFactory.createErrorType('Unable to infer iterator variable type when no bounds are defined')
            }

            const typed = [foreachStmt.start, foreachStmt.end].find(b => this.unsuffixedNumericLiteral(b) === undefined);
            return this.inferExpression(typed ?? foreachStmt.start);
        }

        if (ast.isForEachTupleIterator(foreachStmt)) {
            const resultType = this.typeUtils.resolveIfReference(this.inferExpression(foreachStmt.collection));
            if (isErrorType(resultType)) return resultType;
            const index = foreachStmt.vars.indexOf(node);
            if (isTupleType(resultType) && index < resultType.elementTypes.length) return resultType.elementTypes[index];
            const msg = `foreach (…) takes apart a tuple result; '${resultType.toString()}' has no element ${index + 1}`;
            return this.typeFactory.createErrorType(msg, undefined, node);
        }
        if (!ast.isForEachIterator(foreachStmt)) {
            return this.typeFactory.createErrorType('Unknown foreach statement');
        }
        const sourceType = this.inferExpression(foreachStmt.collection);
        const collectionType = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(sourceType));
        if (isErrorType(collectionType)) return collectionType;

        // Determine if this is the index or value variable
        const isIndexVar = foreachStmt.indexVar === node;
        const notIterable = (why: string) => this.typeFactory.createErrorType(`Type '${collectionType.toString()}' is not iterable: ${why}`,
            { code: ErrorCode.TC_FOREACH_NOT_ITERABLE }, node);

        // `foreach v in co(args)` resumes a coroutine instance with a non-void result; each value
        // it gives is visited, null ones too, and `foreach i, v` counts them from 0.
        const call = foreachStmt.collection;
        const callee = ast.isFunctionCall(call) ? this.typeUtils.resolveIfReference(this.inferExpression(call.expr)) : undefined;
        if (callee && isCoroutineType(callee)) {
            if (this.typeUtils.resolveIfReference(callee.yieldType).kind === TypeKind.Void) return notIterable('the coroutine has a void result');
            return isIndexVar ? this.typeFactory.createUintType(node) : sourceType;
        }
        // A foreach source is known to be non-null (2.10.7.3).
        if (isNullableType(collectionType)) {
            return notIterable('a foreach source must be known to be non-null; check it first');
        }
        // A string visits its code points, each a one-code-point string; the index is a uint.
        if (isStringType(collectionType) || isStringLiteralType(collectionType) || isStringEnumType(collectionType)) {
            return isIndexVar ? this.typeFactory.createUintType(node) : this.typeFactory.createStringType(node);
        }
        if (isCoroutineType(collectionType)) {
            return notIterable('a coroutine instance is iterated by calling it, as in \'foreach v in co(args)\'');
        }
        // Generic code is checked for each instance (2.6.5).
        if (isGenericType(collectionType) && !collectionType.constraint) {
            return this.typeFactory.createErrorType('The foreach source is a type parameter', REPORTED_BY_VALIDATOR_CAUSE, node);
        }

        // Handle arrays: index is u64, value is element type
        if (isArrayType(collectionType)) {
            if (isIndexVar) {
                return this.typeFactory.createUintType(node);
            } else {
                return this.typeUtils.isConstQualified(sourceType)
                    ? this.typeFactory.createConstType(collectionType.elementType, node) : collectionType.elementType;
            }
        }

        // Handle Iterable<U, V> - extract generics U and V
        const iterableInfo = this.extractIterableInterface(collectionType);
        if (iterableInfo) {
            // iterableInfo contains { indexType: U, valueType: V }
            if (isIndexVar) {
                return iterableInfo.indexType; // U
            } else {
                return iterableInfo.valueType; // V
            }
        }

        return notIterable('a foreach takes an array, a string, an integer range, a coroutine call, ' +
            'or an object whose getIterator() gives hasNext() -> bool and next() -> (K, V)');
    }

    /**
     * Infers the type of a variable pattern in match expressions.
     *
     * Pattern variables have their types inferred from the context:
     * - Array patterns: variables get element type, trail gets array type
     * - Struct patterns: variables get field types, trail gets remaining fields
     * - Variant constructor patterns: variables get parameter types
     *
     * Examples:
     * ```
     * match arr: u32[] {
     *     [first, second] => ...           // first: u32, second: u32
     *     [first, ...rest] => ...          // first: u32, rest: u32[]
     * }
     *
     * match person: {name: string, age: u32} {
     *     {name: n, age: a} => ...         // n: string, a: u32
     * }
     *
     * match result: Result<u32, string> {
     *     Result.Ok(value) => ...          // value: u32
     *     Result.Error(msg) => ...         // msg: string
     * }
     * ```
     */
    private inferVariablePattern(node: ast.VariablePattern): TypeDescription {
        const declaration = this.typePatternTarget(node);
        if (declaration) return this.getType(declaration);

        /**
         * If we are here, it means the node is not cached, hence not inferred.
         * At this point we can go up in the hierarchy, but that is aweful, we go down as we have gravity.
         *
         * Hence we infer all of pattern variable all at once! using `this.inferMatchCasePattern`
         * And cache their results.
         */

        // Climb to find the root MatchCasePattern (the one directly under MatchCaseExpression/Statement)
        let rootPattern: AstNode = node;

        // Keep climbing while our container is NOT a MatchCaseExpression/Statement
        while (rootPattern.$container &&
            !ast.isMatchCaseExpression(rootPattern.$container) &&
            !ast.isMatchCaseStatement(rootPattern.$container)) {
            rootPattern = rootPattern.$container;
        }

        // Infer all variables in this pattern tree (starting from root)
        if (ast.isMatchCasePattern(rootPattern)) {
            this.inferMatchCasePattern(rootPattern);
        }

        // Return the cached type for this variable
        const documentUri = documentOf(node).uri;
        return this.typeCache.get(documentUri, node, () => this.typeFactory.createErrorType(`Failed to infer type for pattern variable '${node.name}'`));
    }

    /**
     * Infers the type of a shorthand struct-pattern field binding (`{x}`), whose
     * binding site is the StructPatternField itself (no nested VariablePattern).
     * Mirrors inferVariablePattern: climb to the root pattern, infer the whole
     * pattern (which caches this field's type), then return it.
     */
    private inferStructPatternFieldBinding(node: ast.StructPatternField): TypeDescription {
        let rootPattern: AstNode = node;
        while (rootPattern.$container &&
            !ast.isMatchCaseExpression(rootPattern.$container) &&
            !ast.isMatchCaseStatement(rootPattern.$container)) {
            rootPattern = rootPattern.$container;
        }
        if (ast.isMatchCasePattern(rootPattern)) {
            this.inferMatchCasePattern(rootPattern);
        }
        const documentUri = documentOf(node).uri;
        return this.typeCache.get(documentUri, node,
            () => this.typeFactory.createErrorType(`Failed to infer type for shorthand field '${node.name}'`));
    }

    /**
     * Infers types for all variables in a match case pattern.
     * Uses downward traversal: starts from the root pattern with the matched expression type,
     * then recursively descends and caches types for all variable bindings.
     *
     * This is called once per pattern and caches all variable types in one pass.
     */
    private inferMatchCasePattern(node: ast.MatchCasePattern): void {
        // Find the parent match case (expression or statement)
        let parentNode = node.$container;
        while (parentNode && !(ast.isMatchCaseExpression(parentNode) || ast.isMatchCaseStatement(parentNode))) {
            parentNode = parentNode.$container;
        }

        if (!parentNode) {
            return; // Invalid structure
        }

        // Get the match target expression
        let baseExpression: ast.Expression | undefined = undefined;
        if (ast.isMatchStatement(parentNode.$container) || ast.isMatchExpression(parentNode.$container)) {
            baseExpression = parentNode.$container.target;
        } else {
            return; // Invalid structure
        }

        // Get the target type - this is what we're matching against
        const targetType = this.getType(baseExpression);

        // Always start from the root pattern (the one directly under the match case),
        // not from a potentially nested sub-pattern. The root pattern gets the match
        // target type, and inferPatternTypes descends to give sub-patterns their
        // correct narrowed types (e.g., array element type for patterns inside an array).
        let root: AstNode = node;
        while (root.$container && root.$container !== parentNode) root = root.$container;
        const rootPattern = ast.isMatchCasePattern(root) ? root : parentNode.pattern;

        // Descend into the pattern tree and infer all variable types
        this.inferPatternTypes(rootPattern, targetType, 0);
    }

    /**
     * Recursively infers and caches types for all variables in a pattern.
     * This is the core downward traversal that handles all pattern types.
     *
     * @param pattern The pattern to analyze
     * @param contextType The type being matched against at this level
     * @param depth Recursion depth for logging
     */
    private inferPatternTypes(pattern: ast.MatchCasePattern, contextType: TypeDescription, depth: number = 0): void {
        const documentUri = documentOf(pattern).uri;

        if (ast.isVariablePattern(pattern)) {
            if (!this.isTypePattern(pattern)) {
                this.typeCache.set(documentUri, pattern, contextType);
            }
        }
        else if (ast.isArrayPattern(pattern)) {
            this.inferArrayPattern(pattern, contextType, depth);
        }
        else if (ast.isStructPattern(pattern)) {
            this.inferStructPattern(pattern, contextType, depth);
        }
        else if (ast.isTypePattern(pattern)) {
            this.inferTypePattern(pattern, contextType, depth);
        }
        else if (ast.isWildCardPattern(pattern)) {
            // Wildcard pattern - no variables to infer
        }
        else if (ast.isLiteralPattern(pattern)) {
            // Literal pattern - no variables to infer
        }
    }

    /** Bindings in a misplaced rest or after one take an error type; pattern.bad-rest reports the place. */
    private inferMisplacedRests(pattern: ast.ArrayPattern | ast.StructPattern, depth: number): void {
        const misplaced = this.typeFactory.createErrorType('A misplaced rest binds nothing', REPORTED_BY_VALIDATOR_CAUSE, pattern);
        for (const p of [...pattern.badRests, ...(ast.isArrayPattern(pattern) ? pattern.strayItems : [])]) {
            this.inferPatternTypes(p, misplaced, depth + 1);
        }
        if (ast.isStructPattern(pattern)) {
            for (const field of pattern.strayFields) {
                if (field.pattern) this.inferPatternTypes(field.pattern, misplaced, depth + 1);
                else this.typeCache.set(documentOf(pattern).uri, field, misplaced);
            }
        }
    }

    /**
     * Infers types for array pattern: [first, second, ...rest]
     * - Element patterns get the array's element type
     * - Trail variable (rest) gets the full array type
     */
    private inferArrayPattern(pattern: ast.ArrayPattern, contextType: TypeDescription, depth: number = 0): void {
        const documentUri = documentOf(pattern).uri;
        this.inferMisplacedRests(pattern, depth);

        // Resolve reference types to get actual type; a part of a read-only value is read-only
        // too (the compiler's `bind_pattern`, 3.7)
        const resolvedType = this.typeUtils.resolveIfReference(this.typeUtils.accessType(contextType));

        if (!isArrayType(resolvedType)) {
            // Store validation error for the pattern itself
            this.setPatternValidationError(pattern, `Pattern expects array type, but got '${contextType.toString()}'`);

            // Still infer types for sub-patterns to avoid cascading errors
            // Use a placeholder error type that won't create additional validation errors
            const errorType = this.typeFactory.createErrorType(
                `Pattern expects array type, but got '${contextType.toString()}'`,
                undefined,
                pattern
            );
            for (const subPattern of pattern.pattners ?? []) {
                this.inferPatternTypes(subPattern, errorType, depth + 1);
            }
            if (pattern.trailVariable) {
                this.typeCache.set(documentUri, pattern.trailVariable, errorType);
            }
            return;
        }

        const elementType = this.typeUtils.readThrough(contextType, resolvedType.elementType);

        // Infer types for each element pattern
        for (let i = 0; i < (pattern.pattners?.length ?? 0); i++) {
            this.inferPatternTypes(pattern.pattners![i], elementType, depth + 1);
        }

        // Trail variable (...rest) gets the array type (remaining elements)
        if (pattern.trailVariable) {
            this.typeCache.set(documentUri, pattern.trailVariable, this.typeUtils.readThrough(contextType, resolvedType));
        }
    }

    /**
     * Infers types for struct pattern: {name: n, age: a, ...rest}
     * - Field patterns get their corresponding field types
     * - Trail variable (rest) gets a struct with remaining fields
     */
    private inferStructPattern(pattern: ast.StructPattern, contextType: TypeDescription, depth: number = 0): void {
        const documentUri = documentOf(pattern).uri;
        this.inferMisplacedRests(pattern, depth);

        // Resolve reference types to get actual type; a part of a read-only value is read-only
        // too (the compiler's `bind_pattern`, 3.7)
        const resolvedType = this.typeUtils.resolveIfReference(this.typeUtils.patternSubject(this.typeUtils.accessType(contextType)));

        const structType = this.typeUtils.asStructType(resolvedType);
        if (!structType) {
            // Store validation error for the pattern itself
            this.setPatternValidationError(pattern, `Pattern expects struct type, but got '${contextType.toString()}'`);

            // Still infer types for sub-patterns to avoid cascading errors
            const errorType = this.typeFactory.createErrorType(
                `Pattern expects struct type, but got '${contextType.toString()}'`,
                undefined,
                pattern
            );
            for (const field of pattern.fields ?? []) {
                if (field.pattern) {
                    this.inferPatternTypes(field.pattern, errorType, depth + 1);
                } else {
                    // Shorthand `{x}` field — bind the field name itself.
                    this.typeCache.set(documentUri, field, errorType);
                }
            }
            if (pattern.trailVariable) {
                this.typeCache.set(documentUri, pattern.trailVariable, errorType);
            }
            return;
        }

        // Infer types for each field pattern; a field the struct does not have is member.unknown (2.9.13)
        for (const fieldPattern of pattern.fields ?? []) {
            const fieldName = fieldPattern.name;
            const structField = structType.fields.find(f => f.name === fieldName);
            if (!structField) {
                this.setPatternValidationError(pattern, `Field '${fieldName}' not found in struct type`, ErrorCode.TC_MEMBER_NOT_FOUND);
            }
            const fieldType = structField
                ? this.typeUtils.readThrough(contextType, structField.type)
                : this.typeFactory.createErrorType(
                    `Field '${fieldName}' not found in struct type`, REPORTED_BY_VALIDATOR_CAUSE, fieldPattern);

            if (fieldPattern.pattern) {
                this.inferPatternTypes(fieldPattern.pattern, fieldType, depth + 1);
            } else {
                // Shorthand `{x}`: the field name binds a variable of the field
                // type. Cache it on the StructPatternField node (the binding site).
                this.typeCache.set(documentUri, fieldPattern, fieldType);
            }
        }

        // Trail variable (...rest) gets a struct with remaining fields
        if (pattern.trailVariable) {
            const extractedFieldNames = (pattern.fields ?? []).map(f => f.name);
            const remainingFields = structType.fields.filter(f => !extractedFieldNames.includes(f.name));
            const remainingStructType = this.typeFactory.createStructType(remainingFields, false, pattern);
            this.typeCache.set(documentUri, pattern.trailVariable, this.typeUtils.readThrough(contextType, remainingStructType));
        }
    }

    /**
     * Infers types for type pattern: Result.Ok(value) or Option<u32>.Some(value)
     * This is the most complex case due to generic inference.
     *
     * Key challenge: Extract generic substitutions from the match target type.
     * Example:
     *   match result: Result<u32, string> {
     *       Result.Ok(value) => ...  // value: u32
     *       Result.Err(msg) => ...   // msg: string
     *   }
     */
    private inferTypePattern(pattern: ast.TypePattern, contextType: TypeDescription, depth: number = 0): void {
        // Get the type annotation from the pattern (e.g., Result.Ok)
        // TypePattern grammar: TypeInstancePattern ('(' params... ')')?
        // TypePattern has inline TypeInstancePattern which has a 'type' field
        // We need to safely access it. Check using a helper.
        const hasTypeProperty = (obj: unknown): obj is { type: ast.DataType } => {
            return typeof obj === 'object' && obj !== null && 'type' in obj;
        };

        if (!hasTypeProperty(pattern)) {
            // No type specified - error
            const errorType = this.typeFactory.createErrorType(
                `Type pattern missing type annotation`,
                undefined,
                pattern
            );

            for (const param of pattern.params ?? []) {
                this.inferPatternTypes(param, errorType);
            }

            return;
        }

        const patternType = this.getType(pattern.type);

        // Handle different forms of variant constructor types
        let constructorType: VariantConstructorTypeDescription | undefined;

        if (isVariantConstructorType(patternType)) {
            constructorType = patternType;
        }
        else if (isReferenceType(patternType)) {
            const resolved = this.resolveReference(patternType);
            if (isVariantConstructorType(resolved)) {
                constructorType = resolved;
            }
        }
        else if (isMetaVariantConstructorType(patternType)) {
            constructorType = patternType.baseVariantConstructor;
        }

        if (constructorType) {
            this.inferVariantConstructorPattern(pattern, constructorType, contextType, depth);
        } else {
            // Not a variant constructor - can't destructure parameters; a pattern whose own name failed
            // is reported once, where it failed (2.11)
            const errorType = this.typeFactory.createErrorType(
                `Cannot destructure non-variant type '${patternType.toString()}'`,
                isErrorType(patternType) ? REPORTED_BY_VALIDATOR_CAUSE : undefined,
                pattern
            );
            for (const param of pattern.params ?? []) {
                this.inferPatternTypes(param, errorType, depth + 1);
            }
        }
    }

    /**
     * Handles variant constructor pattern with generic inference.
     *
     * This is the critical part: we need to extract generic substitutions from
     * the context type (the match target) and apply them to constructor parameters.
     *
     * Example:
     *   match result: Result<u32, string> {
     *       Result.Ok(value) => ...
     *       // value should be u32, not T
     *   }
     *
     * Steps:
     * 1. Extract generic args from context type (u32, string)
     * 2. Get constructor parameters (value: T)
     * 3. Substitute T → u32
     * 4. Cache value: u32
     */
    private inferVariantConstructorPattern(
        pattern: ast.TypePattern,
        constructorType: VariantConstructorTypeDescription,
        contextType: TypeDescription,
        depth: number = 0
    ): void {
        // Extract generic substitutions from the context
        const genericSubstitutions = this.extractGenericSubstitutionsFromContext(
            constructorType,
            this.typeUtils.patternSubject(this.typeUtils.accessType(contextType))
        );

        // Find the constructor definition
        const constructor = constructorType.baseVariant.constructors.find(
            c => c.name === constructorType.constructorName
        );

        if (!constructor) {
            // Constructor not found in variant
            const errorType = this.typeFactory.createErrorType(
                `Constructor '${constructorType.constructorName}' not found in variant`,
                undefined,
                pattern
            );
            for (const param of pattern.params ?? []) {
                this.inferPatternTypes(param, errorType, depth + 1);
            }
            return;
        }

        // Match pattern parameters with constructor parameters
        const params = pattern.params ?? [];
        for (let i = 0; i < params.length; i++) {
            if (i < constructor.parameters.length) {
                let paramType = constructor.parameters[i].type;

                // Apply generic substitutions (T → concrete type)
                if (genericSubstitutions.size > 0) {
                    paramType = this.typeUtils.substituteGenerics(paramType, genericSubstitutions);
                }

                // a part of a read-only value is read-only too (3.7)
                this.inferPatternTypes(params[i], this.typeUtils.readThrough(contextType, paramType), depth + 1);
            } else {
                // Too many parameters in pattern: pattern.constructor-arity reports it at the pattern
                this.inferPatternTypes(params[i],
                    this.typeFactory.createErrorType(
                        `Too many parameters in pattern (expected ${constructor.parameters.length})`,
                        reportedByValidatorAs(ErrorCode.TC_PATTERN_CONSTRUCTOR_ARITY),
                        params[i]
                    ),
                    depth + 1
                );
            }
        }
    }

    /**
     * Extracts generic substitutions from the match context type.
     *
     * Handles cases:
     * 1. Context is ReferenceType with generic args: Result<u32, string>
     * 2. Context is VariantConstructorType: Result.Ok<u32, string>
     *
     * Returns a map of generic parameter names to their concrete types.
     */
    private extractGenericSubstitutionsFromContext(
        constructorType: VariantConstructorTypeDescription,
        contextType: TypeDescription
    ): Map<string, TypeDescription> {
        const substitutions = new Map<string, TypeDescription>();
        const variantDecl = constructorType.variantDeclaration;

        if (!variantDecl || !variantDecl.genericParameters) {
            return substitutions;
        }

        const genericParamNames = variantDecl.genericParameters.map(p => p.name);

        // Case 1: Context is a ReferenceType to the same variant with concrete generics
        // Example: contextType = Result<u32, string>
        if (isReferenceType(contextType) && contextType.declaration === variantDecl) {
            genericParamNames.forEach((name, i) => {
                if (i < contextType.genericArgs.length) {
                    substitutions.set(name, contextType.genericArgs[i]);
                }
            });
        }
        // Case 2: Context is a VariantConstructorType with generics
        // Example: contextType = Result.Ok<u32, string>
        else if (isVariantConstructorType(contextType)) {
            if (contextType.variantDeclaration === variantDecl) {
                genericParamNames.forEach((name, i) => {
                    if (i < contextType.genericArgs.length) {
                        substitutions.set(name, contextType.genericArgs[i]);
                    }
                });
            }
        }
        // Case 3: Context is a resolved variant type (shouldn't happen but handle it)
        else if (isVariantType(contextType)) {
            // No generic args available in plain variant type - use never as fallback
            genericParamNames.forEach(name => {
                substitutions.set(name, this.typeFactory.createNeverType());
            });
        }

        return substitutions;
    }


    /**
     * Extracts Iterable<U, V> interface from a type using structural typing.
     * Returns {indexType: U, valueType: V} if the type has a getIterator() method
     * that returns Iterator<U, V>.
     */
    extractIterableInterface(type: TypeDescription): { indexType: TypeDescription; valueType: TypeDescription } | undefined {

        let resolvedType = this.typeUtils.resolveIfReference(type);

        // For classes: check if they have getIterator() method (direct + impl methods)
        if (isClassType(resolvedType)) {
            const implMethods = this.typeUtils.collectImplMethods(resolvedType);
            const allMethods = [...resolvedType.methods, ...implMethods];
            const getIteratorMethod = allMethods.find(m => m.names.includes('getIterator') && m.parameters.length === 0);
            if (getIteratorMethod) {
                return this.extractIteratorTypes(getIteratorMethod.returnType);
            }
            // An object that is its own iterator
            return this.extractIteratorTypes(resolvedType);
        }

        // For interfaces: check methods (including inherited)
        const interfaceType = this.typeUtils.asInterfaceType(resolvedType);
        if (interfaceType) {
            // An interface with no getIterator() whose values are their own iterators (2.10.7.3)
            return this.extractIterableFromInterface(interfaceType) ?? this.extractIteratorTypes(resolvedType);
        }

        return undefined;
    }

    /**
     * Recursively searches for getIterator() method in interface hierarchy.
     */
    private extractIterableFromInterface(interfaceType: InterfaceTypeDescription): { indexType: TypeDescription; valueType: TypeDescription } | undefined {

        // Find getIterator() in this interface
        const getIteratorMethod = interfaceType.methods.find(m => m.names.includes('getIterator'));
        if (getIteratorMethod) {
            return this.extractIteratorTypes(getIteratorMethod.returnType);
        }

        // Check supertypes recursively
        for (const superType of interfaceType.superTypes) {
            const resolvedSuper = this.typeUtils.resolveIfReference(superType);
            const superInterface = this.typeUtils.asInterfaceType(resolvedSuper);
            if (superInterface) {
                const result = this.extractIterableFromInterface(superInterface);
                if (result) return result;
            }
        }

        return undefined;
    }

    /**
     * Extracts index and value types from Iterator<U, V> return type.
     * Supports both nominal (Iterator<U, V>) and structural (has next() -> (U, V)) approaches.
     */
    private extractIteratorTypes(iteratorType: TypeDescription): { indexType: TypeDescription; valueType: TypeDescription } | undefined {

        // The iterator provides hasNext() -> bool and next() -> (K, V) (2.10.7.3).
        const resolvedType = this.typeUtils.resolveIfReference(iteratorType);
        let methods: readonly MethodType[] | undefined;
        if (isClassType(resolvedType)) {
            methods = [...resolvedType.methods, ...this.typeUtils.collectImplMethods(resolvedType)];
        } else {
            const interfaceType = this.typeUtils.asInterfaceType(resolvedType);
            if (interfaceType) methods = this.typeUtils.collectAllInterfaceMethods(interfaceType);
        }
        if (!methods) return undefined;
        const hasNext = methods.find(m => m.names.includes('hasNext') && m.parameters.length === 0);
        const next = methods.find(m => m.names.includes('next') && m.parameters.length === 0);
        if (!hasNext || this.typeUtils.resolveIfReference(hasNext.returnType).kind !== TypeKind.Bool) return undefined;
        if (!next || !isTupleType(next.returnType) || next.returnType.elementTypes.length !== 2) return undefined;
        return { indexType: next.returnType.elementTypes[0], valueType: next.returnType.elementTypes[1] };
    }


    // ========================================================================
    // Built-in Prototypes
    // ========================================================================

    private getArrayPrototype(): TypeDescription {
        if (this.builtinPrototypes.has('array')) {
            return this.builtinPrototypes.get('array')!;
        }

        // Find array prototype definition in builtins
        const document = this.services.shared.workspace.LangiumDocuments.getDocument(URI.parse(ArrayPrototypeBuiltin));
        if (document) {
            // There should be only one definition in the document
            const parseResult = document.parseResult.value;
            if (!ast.isModule(parseResult)) {
                return this.typeFactory.createPrototypeType('array', [], []);
            }
            const firstDef = parseResult.definitions[0];
            if (!ast.isBuiltinDefinition(firstDef)) {
                return this.typeFactory.createPrototypeType('array', [], []);
            }
            const prototype = firstDef;
            this.builtinPrototypes.set('array', this.getType(prototype));
            return this.builtinPrototypes.get('array')!;
        }

        // Return empty prototype if not found
        return this.typeFactory.createPrototypeType('array', [], []);
    }

    private getStringPrototype(): TypeDescription {
        if (this.builtinPrototypes.has('string')) {
            return this.builtinPrototypes.get('string')!;
        }

        // Find array prototype definition in builtins
        const document = this.services.shared.workspace.LangiumDocuments.getDocument(URI.parse(StringPrototypeBuiltin));
        if (document) {
            const parseResult = document.parseResult.value;
            if (!ast.isModule(parseResult)) {
                return this.typeFactory.createPrototypeType('string', [], []);
            }
            const firstDef = parseResult.definitions[0];
            if (!ast.isBuiltinDefinition(firstDef)) {
                return this.typeFactory.createPrototypeType('string', [], []);
            }
            const prototype = firstDef;
            this.builtinPrototypes.set('string', this.getType(prototype));
            return this.builtinPrototypes.get('string')!;
        }

        // Return empty prototype if not found
        return this.typeFactory.createPrototypeType('array', [], []);
    }

    private getCoroutinePrototype(): TypeDescription {
        if (this.builtinPrototypes.has('coro')) {
            return this.builtinPrototypes.get('coro')!;
        }

        const document = this.services.shared.workspace.LangiumDocuments.getDocument(URI.parse(CoroutinePrototypeBuiltin));
        if (document) {
            const parseResult = document.parseResult.value;
            if (!ast.isModule(parseResult)) {
                return this.typeFactory.createPrototypeType('coro', [], []);
            }
            const firstDef = parseResult.definitions[0];
            if (!ast.isBuiltinDefinition(firstDef)) {
                return this.typeFactory.createPrototypeType('coro', [], []);
            }
            const prototype = firstDef;
            this.builtinPrototypes.set('coro', this.getType(prototype));
            return this.builtinPrototypes.get('coro')!;
        }

        // Return empty prototype if not found
        return this.typeFactory.createPrototypeType('coro', [], []);
    }

    /** Whether an expression is an argument of a call whose overload resolution failed. */
    private isArgumentOfUnresolvedOverload(node: ast.Expression): boolean {
        if (this.overloadResolutionDepth > 0) return false;
        if (this.operandContext(node) === 'none') return true;
        const call = node.$container;
        if (!ast.isFunctionCall(call) || !call.args?.includes(node)) return false;
        const reference = ast.isQualifiedReference(call.expr) ? call.expr.reference
            : ast.isMemberAccess(call.expr) ? call.expr.element : undefined;
        return reference !== undefined && reference.ref === undefined && isOverloadLinkingError(reference.error);
    }

    /**
     * The parameters a call binds when its callee declares a grouped rest parameter (2.5.2.1):
     * the fixed parameters before the group, the group's components once per complete group
     * of the middle arguments, and the fixed parameters after it. 'argument-count' when the
     * arguments do not fill the fixed parameters and whole groups; undefined for any other callee.
     */
    restCallParameters(node: ast.FunctionCall, fixed: readonly FunctionParameterType[]): FunctionParameterType[] | 'argument-count' | undefined {
        const target = ast.isQualifiedReference(node.expr) ? node.expr.reference?.ref
            : ast.isMemberAccess(node.expr) ? node.expr.element?.ref : undefined;
        const header = ast.isFunctionDeclaration(target) || ast.isMethodHeader(target) ? target.header
            : ast.isClassMethod(target) || ast.isImplementationMethodDecl(target) ? target.method?.header : undefined;
        return header ? this.spelledRest(header, fixed, node.args?.length ?? 0) : undefined;
    }

    /**
     * The parameters an operator method takes for `count` operands: its rest group spelled out
     * as for a call (2.5.2.1), its own parameters when it has none; undefined when no number
     * of groups, or no defaults, give `count`.
     */
    operatorParametersFor(method: MethodType, count: number): readonly FunctionParameterType[] | undefined {
        const header = method.node?.header;
        const spelled = header ? this.spelledRest(header, method.parameters, count) : undefined;
        if (spelled === 'argument-count') return undefined;
        if (spelled) return spelled;
        return count >= getMinArity(method.parameters) && count <= method.parameters.length ? method.parameters : undefined;
    }

    /** The fixed parameters with the rest group of `header` repeated to take `count` arguments. */
    private spelledRest(header: ast.FunctionHeader, fixed: readonly FunctionParameterType[], count: number): FunctionParameterType[] | 'argument-count' | undefined {
        const group = header.restGroups?.[0];
        if (!group || group.params.length === 0 || fixed.length !== header.args.length) return undefined;
        const at = group.$cstNode?.offset ?? 0;
        const prefix = header.args.filter(arg => (arg.$cstNode?.offset ?? 0) < at).length;
        const middle = count - fixed.length;
        const width = group.params.length;
        if (middle < 0 || middle % width !== 0) return 'argument-count';
        const components = group.params.map(p => this.typeFactory.createFunctionParameterType(p.name ?? '',
            p.type ? this.getType(p.type) : this.typeFactory.createErrorType(`Rest component '${p.name}' has no type`, undefined, p), p.isMut, false));
        const groups = Array.from({ length: middle / width }, () => components).flat();
        return [...fixed.slice(0, prefix), ...groups, ...fixed.slice(prefix)];
    }

    /** A function type with the parameters this call binds: a rest declaration's groups spelled out (2.5.2.1). */
    callSignature(node: ast.FunctionCall, fnType: FunctionTypeDescription): FunctionTypeDescription {
        const parameters = this.restCallParameters(node, fnType.parameters);
        if (!Array.isArray(parameters)) return fnType;
        return this.typeFactory.createFunctionType(parameters, fnType.returnType, fnType.fnType, fnType.genericParameters, fnType.node);
    }

    /**
     * The operator method call an expression makes (2.9.3, 2.9.24, 3.4.2): `left op right`
     * and `left op= right` call `op` of the left operand with the right one, `x[i…]` calls
     * `[]` with the indices, `x[i…] = v` calls `[]=` with the indices and the value, and a
     * call of a value that is not a function calls its `()` with the arguments. Undefined
     * for an expression that calls no operator method of a receiver's own.
     */
    private operatorCallOf(node: AstNode): { receiver: TypeDescription; op: string; operands: ast.Expression[] } | undefined {
        if (ast.isBinaryExpression(node)) {
            if (['=', '??', '&&', '||'].includes(node.op) || !node.left || !node.right) return undefined;
            return { receiver: this.inferExpression(node.left), op: isAssignmentOperator(node.op) ? node.op.slice(0, -1) : node.op, operands: [node.right] };
        }
        if (ast.isIndexAccess(node) && (node.indexes?.length ?? 0) > 0) {
            return { receiver: this.inferExpression(node.expr), op: '[]', operands: node.indexes };
        }
        if (ast.isIndexSet(node) && node.value) {
            return { receiver: this.inferExpression(node.expr), op: '[]=', operands: [...(node.indexes ?? []), node.value] };
        }
        if (ast.isFunctionCall(node) && node.expr) {
            // a const value is called by the `()` of its type (3.7)
            let callee = this.typeUtils.accessType(this.inferExpression(node.expr));
            const resolved = this.typeUtils.resolveIfReference(callee);
            if (isNullableType(resolved) && (node.isNullable || this.hasOptionalChaining(node.expr))) callee = resolved.baseType;
            const target = this.typeUtils.resolveIfReference(callee);
            if (isGenericType(target) && target.constraint && !isUnionType(this.typeUtils.resolveIfReference(target.constraint))) callee = target.constraint;
            const host = this.typeUtils.resolveDeepIfReference(callee);
            if (!isClassType(host) && !isStructType(host) && !this.typeUtils.asInterfaceType(host)) return undefined;
            return { receiver: callee, op: '()', operands: node.args };
        }
        return undefined;
    }

    /**
     * The operator method an expression calls, selected as a call of an overloaded method is
     * (3.4.2, 3.9): the operands are its arguments, each checked in each candidate's own
     * parameter context, and declaration order chooses nothing. `parameters` are the
     * selected method's parameter types for this receiver and `result` its result; for no
     * selection, `outcome` says why. Undefined when the expression calls no operator method,
     * or calls it through a type parameter's union bound.
     */
    operatorSelection(node: AstNode): { outcome: OverloadResolution; methods: MethodType[]; parameters?: TypeDescription[]; result?: TypeDescription } | undefined {
        const call = this.operatorCallOf(node);
        if (!call || isErrorType(call.receiver)) return undefined;
        const set = this.operatorMethodSet(call.receiver, call.op);
        if (!set || 'union' in set) return undefined;
        const candidates = set.methods.map(m => ({
            parameters: m.parameters.map(p => this.typeFactory.createFunctionParameterType(p.name, set.parameterType(p.type), p.isMut, p.hasDefault)),
            genericParameters: m.genericParameters ?? []
        }));
        const outcome = this.resolveOverload(call.operands, candidates);
        if (outcome.kind !== 'resolved') return { outcome, methods: set.methods };
        const method = set.methods[outcome.index];
        const parameters = candidates[outcome.index].parameters.map(p => p.type);
        return { outcome, methods: set.methods, parameters, result: set.result(method, () => call.operands.map(o => this.inferExpression(o))) };
    }

    /**
     * Why an operator method call has no method, when that is an overloaded call's error
     * (3.9): no unique best candidate (call.ambiguous), a literal operand the candidates type
     * differently (literal.ambiguous), or an operand that takes its type from the parameter
     * and that no candidate accepts (call.no-matching-overload). Other mismatches are the
     * operator's own (2.9.3).
     */
    operatorFailure(node: AstNode): { message: string; code: ErrorCode } | undefined {
        const selection = this.operatorSelection(node);
        if (!selection) return undefined;
        const call = this.operatorCallOf(node)!;
        const signatures = (indexes: readonly number[]) => indexes.map(i => `${call.op}(${selection.methods[i].parameters.map(p => p.type.toString()).join(', ')})`).join(', ');
        const outcome = selection.outcome;
        if (outcome.kind === 'ambiguous') {
            return { message: `ambiguous operator '${call.op}': ${signatures(outcome.candidates)} accept these operands equally well; give an operand a suffix, an annotation or a cast to choose one`,
                code: ErrorCode.TC_CALL_AMBIGUOUS };
        }
        if (outcome.kind === 'literal-ambiguous') {
            return { message: `ambiguous literal - the operand could be ${outcome.options.join(' or ')}; give it a suffix or a cast to choose an operator method`,
                code: ErrorCode.TC_LITERAL_AMBIGUOUS };
        }
        if (outcome.kind === 'no-match' && call.operands.some(o => ast.isLambdaExpression(o) || this.overloadedFunctionValue(o) !== undefined)) {
            return { message: `no operator method '${call.op}' accepts these operands; the candidates are ${signatures(outcome.candidates)}`,
                code: ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD };
        }
        return undefined;
    }

    /**
     * The parameter type an operand of an operator method call is checked against (3.4.2):
     * the selected method's; 'none' when no method is selected. Undefined when the operand
     * is not one of an operator method call.
     */
    private operandContext(operand: AstNode): TypeDescription | 'none' | undefined {
        const parent = operand.$container;
        if (!parent || !ast.isExpression(operand)) return undefined;
        const call = (ast.isBinaryExpression(parent) && parent.right === operand) || (ast.isIndexAccess(parent) && parent.indexes.includes(operand)) ||
            (ast.isIndexSet(parent) && (parent.indexes.includes(operand) || parent.value === operand)) ||
            (ast.isFunctionCall(parent) && parent.args.includes(operand)) ? parent : undefined;
        if (!call) return undefined;
        const selection = this.operatorSelection(call);
        if (!selection) return undefined;
        if (selection.outcome.kind !== 'resolved') return 'none';
        return selection.parameters![this.operatorCallOf(call)!.operands.indexOf(operand)];
    }

    /** The operator methods of a class, an interface, a join of interfaces or a struct with a prototype. */
    operatorMethodsOf(type: TypeDescription, op: string): MethodType[] {
        const resolved = this.typeUtils.resolveIfReference(type);
        if (isClassType(resolved)) {
            const all: MethodType[] = [...resolved.methods];
            for (const implRef of resolved.implementations) {
                const impl = this.typeUtils.resolveIfReference(implRef);
                if (isImplementationType(impl)) all.push(...impl.methods);
            }
            return all.filter(m => m.names.includes(op));
        }
        if (isJoinType(resolved)) return resolved.types.flatMap(t => this.operatorMethodsOf(t, op));
        const iface = this.typeUtils.asInterfaceType(resolved);
        if (iface) return this.typeUtils.collectAllInterfaceMethods(iface).filter(m => m.names.includes(op));
        if (isReferenceType(type) && ast.isTypeDeclaration(type.declaration) &&
            isStructType(this.typeUtils.resolveDeepIfReference(type))) {
            return (this.getStructPrototypeMethods(type.declaration)?.methods ?? []).filter(m => m.names.includes(op));
        }
        return [];
    }

    /**
     * The init a `new` expression selects among the arity-compatible `candidates`, with
     * the class's type arguments substituted: the only candidate, or the one overload
     * resolution (3.9) selects. Undefined when none or several are selected.
     */
    selectInitForNew(node: ast.NewExpression, candidates: readonly MethodType[]): OverloadCandidate | undefined {
        if (candidates.length === 1) return candidates[0];
        if (candidates.length === 0) return undefined;
        const outcome = this.resolveOverload(node.args ?? [], candidates);
        return outcome.kind === 'resolved' ? candidates[outcome.index] : undefined;
    }

    /**
     * Overload resolution (3.9). The candidates are the overload set the caller gathered
     * (the innermost declaration level, the receiver's method set, or a class's inits).
     *
     * 1. Candidates whose parameter count, defaults included, admits the arguments.
     * 2. Each argument is checked in each candidate's own parameter context: unsuffixed
     *    numeric literals, empty and literal arrays, struct literals, lambdas and
     *    overloaded function names take their type from that parameter.
     * 3. An unsuffixed numeric literal that two fitting candidates would give different
     *    numeric types is ambiguous (2.9.9.1); its default type selects nothing.
     * 4. Candidates every argument matches exactly (identity, or a literal in its natural
     *    type) win over the rest; otherwise the candidates every argument fits. Two
     *    survivors of the deciding tier are ambiguous: declaration order, import order
     *    and the expected result type never choose.
     */
    resolveOverload(args: readonly ast.Expression[], functions: readonly OverloadCandidate[]): OverloadResolution {
        this.overloadResolutionDepth++;
        const call = args[0]?.$container;
        if (call) this.resolvingCalls.set(call, (this.resolvingCalls.get(call) ?? 0) + 1);
        try {
            const argCount = args.length;
            const arity = functions.flatMap((fn, i) =>
                argCount >= getMinArity(fn.parameters) && argCount <= fn.parameters.length ? [i] : []);
            if (arity.length === 0) return { kind: 'argument-count' };
            if (arity.length === 1 && functions.length === 1) return { kind: 'resolved', index: arity[0] };

            // Natural types of the arguments whose type does not depend on the candidate.
            const natural = args.map(arg => this.isContextualArgument(arg) ? undefined : this.inferExpression(arg));
            // An argument that already has an error fits every candidate; when that leaves no
            // single choice, the call is not resolved and the argument's own error stands.
            const erroneous = natural.some(t => t !== undefined && isErrorType(t));
            const unionGeneric = natural.some(t => t !== undefined && this.findUnionConstrainedGeneric(t) !== undefined);
            // An argument of a type parameter picks its overload in each instance (2.6.5).
            const instanceGeneric = natural.some(t => t !== undefined && containsGenericType(t));

            const fits: { index: number; exact: boolean; params: TypeDescription[] }[] = [];
            for (const index of arity) {
                const params = this.instantiateCandidate(functions[index], args, natural);
                if (!params) continue;
                let exact = true;
                let fitsAll = true;
                for (let i = 0; i < argCount; i++) {
                    // A `mut` parameter is not satisfied by a value the caller may not mutate.
                    const sourceType = natural[i];
                    if (functions[index].parameters[i]?.isMut &&
                        ((sourceType && this.typeUtils.hasConstAlternative(sourceType)) || this.constSources.nonFlatConstSource(args[i])) &&
                        !(sourceType ? this.typeUtils.canReceiveReadOnly(sourceType, params[i], !!this.constSources.nonFlatConstSource(args[i]))
                            : this.typeUtils.isConstQualified(params[i]))) {
                        fitsAll = false;
                        break;
                    }
                    // an unmarked parameter takes a const-qualified actual as its const form (3.7)
                    const fit = this.argumentFit(args[i], natural[i], params[i]) ??
                        (!functions[index].parameters[i]?.isMut && natural[i] && this.typeUtils.hasConstAlternative(natural[i]!)
                            ? this.argumentFit(args[i], natural[i], this.typeFactory.createConstType(params[i]))
                            : !functions[index].parameters[i]?.isMut && natural[i] && this.typeUtils.holdsReadOnly(natural[i]!)
                            ? this.argumentFit(args[i], natural[i], this.typeFactory.createConstType(params[i])) : undefined);
                    if (!fit) { fitsAll = false; break; }
                    if (fit === 'compatible') exact = false;
                }
                if (fitsAll) fits.push({ index, exact, params });
            }
            if (fits.length === 0) {
                if (unionGeneric || instanceGeneric) return { kind: 'union-generic', candidates: arity };
                return erroneous ? { kind: 'unknown-argument' } : { kind: 'no-match', candidates: arity };
            }

            // A literal the fitting candidates would type differently has no unique context.
            for (let i = 0; i < argCount; i++) {
                const adaptations = new Set<string>();
                for (const fit of fits) {
                    const adapted = this.literalAdaptation(args[i], fit.params[i]);
                    if (adapted) adaptations.add(adapted);
                }
                if (adaptations.size > 1) {
                    return { kind: 'literal-ambiguous', argIndex: i, options: [...adaptations].sort(byNumericRank) };
                }
            }

            const exact = fits.filter(f => f.exact);
            const tier = exact.length > 0 ? exact : fits;
            if (tier.length === 1) return { kind: 'resolved', index: tier[0].index };
            if (unionGeneric) return { kind: 'union-generic', candidates: tier.map(f => f.index) };
            if (erroneous) return { kind: 'unknown-argument' };
            return { kind: 'ambiguous', candidates: tier.map(f => f.index) };
        } finally {
            this.overloadResolutionDepth--;
            if (this.overloadResolutionDepth === 0) this.resolutionTypes.clear();
            if (call) {
                const left = (this.resolvingCalls.get(call) ?? 1) - 1;
                if (left > 0) this.resolvingCalls.set(call, left); else this.resolvingCalls.delete(call);
            }
        }
    }

    /**
     * Whether an argument's type depends on the parameter it is passed to: an unsuffixed
     * numeric literal, an array or struct literal, a lambda, or the name of an overloaded
     * function. Such an argument is checked against each candidate separately.
     */
    private isContextualArgument(arg: ast.Expression): boolean {
        if (this.unsuffixedNumericLiteral(arg)) return true;
        if (ast.isArrayConstructionExpression(arg)) return true;
        if (ast.isNamedStructConstructionExpression(arg)) return true;
        if (ast.isLambdaExpression(arg)) return true;
        return this.overloadedFunctionValue(arg) !== undefined;
    }

    /** The type an unsuffixed numeric literal has without context: int, or f64 in float form. */
    private naturalLiteralType(arg: ast.Expression): TypeDescription {
        return ast.isIntegerLiteral(this.unsuffixedNumericLiteral(arg)) ? this.typeFactory.createIntType(arg) : this.typeFactory.createF64Type(arg);
    }

    /** The literal under an argument without a suffix (`1`, `1.5`, `-1`), if it is one. */
    unsuffixedNumericLiteral(arg: ast.Expression): ast.IntegerLiteral | ast.FloatingPointLiteral | undefined {
        const lit = ast.isUnaryExpression(arg) && arg.op === '-' ? arg.expr : arg;
        if (ast.isIntegerLiteral(lit)) return /[ui]$/.test(lit.value) ? undefined : lit;
        if (ast.isDoubleLiteral(lit)) return lit;
        return undefined;
    }

    /**
     * The numeric type an unsuffixed literal argument takes from a parameter type, if it
     * can take one: any literal adapts to a float type, only an integer-form one to an
     * integer type, and only a non-negative one to an unsigned type.
     */
    literalNumericKind(arg: ast.Expression, paramType: TypeDescription): TypeKind | undefined {
        const lit = this.unsuffixedNumericLiteral(arg);
        if (!lit) return undefined;
        let type = this.typeUtils.resolveIfReference(paramType);
        if (isNullableType(type)) type = this.typeUtils.resolveIfReference(type.baseType);
        const negative = lit !== arg;
        if (type.kind === TypeKind.F32 || type.kind === TypeKind.F64) return type.kind;
        if (!ast.isIntegerLiteral(lit)) return undefined;
        if (type.kind === TypeKind.Int) return this.literalInRange(arg, type.kind) ? type.kind : undefined;
        if (!negative && (type.kind === TypeKind.Uint || type.kind === TypeKind.Byte)) {
            return this.literalInRange(arg, type.kind) ? type.kind : undefined;
        }
        return undefined;
    }

    /**
     * Whether an integer literal argument (`300`, `-1`) holds a value of an integer type
     * (2.9.9.2). A literal whose value is out of a parameter's range does not satisfy it.
     */
    private literalInRange(arg: ast.Expression, kind: TypeKind): boolean {
        const lit = ast.isUnaryExpression(arg) && arg.op === '-' ? arg.expr : arg;
        const range = RANGES[kind];
        if (!range || !ast.isIntegerLiteral(lit)) return true;
        const magnitude = integerLiteralValue(lit.value);
        if (magnitude === undefined) return true;
        const value = lit !== arg ? -magnitude : magnitude;
        return value >= range.min && value <= range.max;
    }

    /**
     * How an argument's unsuffixed numeric literals are typed by a parameter: the
     * literal's numeric type, or for an array or struct literal holding such literals,
     * the element or field types they take. Undefined when the argument holds no such
     * literal.
     */
    private literalAdaptation(arg: ast.Expression, paramType: TypeDescription): string | undefined {
        const kind = this.literalNumericKind(arg, paramType);
        if (kind) return kind;
        if (ast.isArrayConstructionExpression(arg)) {
            const element = this.arrayElementTarget(paramType);
            if (!element) return undefined;
            const values = arg.values ?? [];
            const inner = values.map(v => ast.isExpressionElement(v) ? this.literalAdaptation(v.expr, element) : undefined);
            const first = inner.find(a => a !== undefined);
            return first === undefined ? undefined : `${first}[]`;
        }
        if (ast.isNamedStructConstructionExpression(arg)) {
            let target = this.typeUtils.resolveIfReference(paramType);
            if (isNullableType(target)) target = this.typeUtils.resolveIfReference(target.baseType);
            const struct = this.typeUtils.asStructType(target);
            if (!struct) return undefined;
            const adapted = (arg.fields ?? []).flatMap(field => {
                if (!ast.isStructFieldKeyValuePair(field)) return [];
                const targetField = struct.fields.find(f => f.name === field.name);
                const inner = targetField ? this.literalAdaptation(field.expr, targetField.type) : undefined;
                return inner ? [`${field.name}: ${inner}`] : [];
            });
            return adapted.length > 0 ? `{ ${adapted.join(', ')} }` : undefined;
        }
        return undefined;
    }

    /** The element type an array literal takes from a parameter of array type (or nullable array type). */
    private arrayElementTarget(paramType: TypeDescription): TypeDescription | undefined {
        let target = this.typeUtils.resolveIfReference(paramType);
        if (isNullableType(target)) target = this.typeUtils.resolveIfReference(target.baseType);
        return isArrayType(target) ? target.elementType : undefined;
    }

    /**
     * A candidate's parameter types for this call. A generic candidate is instantiated
     * from the arguments whose types do not depend on context and its bounds checked;
     * a candidate whose instance breaks a bound is not suitable.
     */
    private instantiateCandidate(
        fn: OverloadCandidate,
        args: readonly ast.Expression[],
        natural: readonly (TypeDescription | undefined)[]
    ): TypeDescription[] | undefined {
        const params = fn.parameters.map(p => p.type);
        const generics = fn.genericParameters ?? [];
        if (generics.length === 0) return params;
        const known = params.slice(0, args.length).flatMap((p, i) => natural[i] ? [{ p, a: natural[i]! }] : []);
        const inferred = this.inferGenericsFromArguments(generics.map(g => g.name), known.map(k => k.p), known.map(k => k.a));
        const substitutions = new Map<string, TypeDescription>();
        for (const [name, type] of inferred) {
            if (isErrorType(type)) return undefined;
            if (!isNeverType(type)) substitutions.set(name, type);
        }
        for (const g of generics) {
            const type = substitutions.get(g.name);
            if (!type || !g.constraint) continue;
            const bound = this.typeUtils.substituteGenerics(g.constraint, substitutions);
            if (!this.typeUtils.validateGenericConstraint(type, bound).success) return undefined;
        }
        return substitutions.size > 0 ? params.map(p => this.typeUtils.substituteGenerics(p, substitutions)) : params;
    }

    /**
     * A narrowed direct binding read still denotes a value of its declared type.
     * This is value evidence, never equality between the narrowed and original
     * types. In particular it cannot reinterpret an existing array's element slots.
     */
    isValueAssignable(expression: ast.Expression, expected: TypeDescription,
        actual: TypeDescription = this.getType(expression)) {
        // Match validation's existing structural comparison of resolved aliases.
        // In particular, cross-variant constructors compare their payload shapes.
        const target = this.typeUtils.resolveIfReference(expected);
        const ordinary = this.typeUtils.isAssignable(this.typeUtils.resolveIfReference(actual), target);
        if (ordinary.success) return ordinary;
        const original = this.bindingValueType(expression, actual);
        if (!original) return ordinary;
        const originalFit = this.typeUtils.isAssignable(this.typeUtils.resolveIfReference(original), target);
        return originalFit.success ? originalFit : ordinary;
    }

    /** Value evidence shared with destination permission checks; never a type identity. */
    bindingValueType(expression: ast.Expression, actual: TypeDescription = this.getType(expression)): TypeDescription | undefined {
        if (!ast.isQualifiedReference(expression)) return undefined;
        const binding = expression.reference?.ref;
        if (!binding || !(ast.isVariableDeclaration(binding) || ast.isFunctionParameter(binding) ||
            ast.isVariablePattern(binding) || ast.isIteratorVar(binding) || ast.isSelectRecvVar(binding))) return undefined;
        const declared = this.getType(binding);
        if (isErrorType(declared) || declared.kind === TypeKind.Unset || declared.kind === TypeKind.Any) return undefined;
        return this.typeUtils.preserveConstInView(actual, declared, false);
    }

    /**
     * How an argument fits a parameter: 'exact' when it has exactly the parameter type
     * without adaptation, 'compatible' when it fits only by contextual adaptation or a
     * conversion-free fit (3.3), undefined when it does not fit.
     */
    private argumentFit(arg: ast.Expression, naturalType: TypeDescription | undefined, paramType: TypeDescription): 'exact' | 'compatible' | undefined {
        if (naturalType) return this.typeFit(naturalType, paramType) ??
            (this.isValueAssignable(arg, paramType, naturalType).success ? 'compatible' : undefined);

        if (this.unsuffixedNumericLiteral(arg)) {
            const literalType = this.inferExpression(arg);
            let numeric = this.typeUtils.resolveIfReference(paramType);
            if (isNullableType(numeric)) numeric = this.typeUtils.resolveIfReference(numeric.baseType);
            if (!this.literalInRange(arg, numeric.kind)) return undefined;
            const kind = this.literalNumericKind(arg, paramType);
            if (kind && kind !== literalType.kind) return 'compatible';
            return this.typeFit(literalType, paramType);
        }

        if (ast.isArrayConstructionExpression(arg)) {
            const element = this.arrayElementTarget(paramType);
            const values = arg.values ?? [];
            if (!element) {
                // Only a typed array value fits a parameter that is not an array.
                return values.length === 0 ? undefined : this.typeFit(this.inferExpression(arg), paramType);
            }
            if (values.some(v => ast.isArraySpreadExpression(v))) return this.typeFit(this.inferExpression(arg), paramType);
            if (values.length === 0) return 'compatible';
            let exact = this.typeUtils.areTypesEqual(this.typeFactory.createArrayType(element), paramType).success;
            for (const item of values) {
                if (!ast.isExpressionElement(item)) continue;
                const value = item.expr;
                const valueNatural = this.isContextualArgument(value) ? undefined : this.inferExpression(value);
                if (valueNatural && isErrorType(valueNatural)) return 'compatible';
                const fit = this.argumentFit(value, valueNatural, element);
                if (!fit) return undefined;
                if (fit === 'compatible') exact = false;
            }
            return exact ? 'exact' : 'compatible';
        }

        if (ast.isNamedStructConstructionExpression(arg)) {
            return this.structLiteralFit(arg, paramType);
        }

        if (ast.isLambdaExpression(arg)) {
            return this.lambdaFit(arg, paramType);
        }

        const overloads = this.overloadedFunctionValue(arg);
        if (overloads) {
            let target = this.typeUtils.resolveIfReference(paramType);
            if (isNullableType(target)) target = this.typeUtils.resolveIfReference(target.baseType);
            if (!isFunctionType(target)) return undefined;
            const chosen = this.selectFunctionValueOverload(overloads, target);
            return chosen === undefined ? undefined : this.typeFit(overloads[chosen], paramType);
        }

        return this.typeFit(this.inferExpression(arg), paramType);
    }

    private typeFit(argType: TypeDescription, paramType: TypeDescription): 'exact' | 'compatible' | undefined {
        if (this.typeUtils.areTypesEqual(argType, paramType).success) return 'exact';
        if (this.typeUtils.isAssignable(argType, paramType).success) return 'compatible';
        return undefined;
    }

    /**
     * A struct literal checked against a parameter: each field value is checked in the
     * context of the parameter's field of that name, so `{x: 1}` fits `{x: uint}`.
     */
    private structLiteralFit(arg: ast.NamedStructConstructionExpression, paramType: TypeDescription): 'exact' | 'compatible' | undefined {
        let target = this.typeUtils.resolveIfReference(paramType);
        if (isNullableType(target)) target = this.typeUtils.resolveIfReference(target.baseType);
        const struct = this.typeUtils.asStructType(target);
        const pairs = (arg.fields ?? []).filter(ast.isStructFieldKeyValuePair);
        if (!struct || pairs.length !== (arg.fields ?? []).length) {
            return this.typeFit(this.inferExpression(arg), paramType);
        }
        let adapted = false;
        const fields: StructFieldType[] = [];
        for (const pair of pairs) {
            const targetField = struct.fields.find(f => f.name === pair.name);
            const valueNatural = this.isContextualArgument(pair.expr) ? undefined : this.inferExpression(pair.expr);
            if (!targetField) {
                fields.push(this.typeFactory.createStructField(pair.name, valueNatural ?? this.inferExpression(pair.expr), pair));
                continue;
            }
            if (valueNatural && isErrorType(valueNatural)) return 'compatible';
            const fit = this.argumentFit(pair.expr, valueNatural, targetField.type);
            if (!fit) return undefined;
            if (fit === 'compatible') adapted = true;
            fields.push(this.typeFactory.createStructField(pair.name, fit === 'exact' ? (valueNatural ?? targetField.type) : targetField.type, pair));
        }
        const literalType = this.typeFactory.createStructType(fields, true, arg);
        const fit = this.typeFit(literalType, paramType);
        return fit && adapted ? 'compatible' : fit;
    }

    /**
     * A lambda checked against a parameter: the parameter must be a function type of the
     * same kind and arity; annotated lambda parameters must accept the parameter's
     * argument types and an annotated result must fit its result. Unannotated parameters
     * take their types from the candidate, which makes the fit contextual.
     */
    private lambdaFit(arg: ast.LambdaExpression, paramType: TypeDescription): 'exact' | 'compatible' | undefined {
        let target = this.typeUtils.resolveIfReference(paramType);
        let exact = true;
        if (isNullableType(target)) {
            target = this.typeUtils.resolveIfReference(target.baseType);
            exact = false;
        }
        if (!isFunctionType(target) || target.fnType !== arg.fnType) return undefined;
        const lambdaParams = arg.header.args ?? [];
        if (lambdaParams.length !== target.parameters.length) return undefined;
        for (let i = 0; i < lambdaParams.length; i++) {
            const annotation = lambdaParams[i].type;
            if (!annotation) { exact = false; continue; }
            const declared = this.getType(annotation);
            const expected = target.parameters[i].type;
            if (this.typeUtils.areTypesEqual(declared, expected).success) continue;
            if (!this.typeUtils.isAssignable(expected, declared).success) return undefined;
            exact = false;
        }
        if (arg.header.returnType) {
            const declared = this.getType(arg.header.returnType);
            const fit = this.typeFit(declared, target.returnType);
            if (!fit) return undefined;
            if (fit === 'compatible') exact = false;
        } else {
            exact = false;
        }
        // The body, typed in this candidate's context, has no error and its result fits.
        if (!exact) {
            const inferred = this.lambdaTypeInContext(arg, target);
            if (inferred === 'misfit') return undefined;
            if (inferred && !arg.header.returnType && !this.typeUtils.isAssignable(inferred, target).success) return undefined;
        }
        return exact ? 'exact' : 'compatible';
    }

    /** Whether a node is inside the lambda currently typed against one candidate. */
    private inScratch(node: AstNode): boolean {
        if (!this.scratch) return false;
        for (let n: AstNode | undefined = node; n; n = n.$container) {
            if (n === this.scratch.root) return true;
        }
        return false;
    }

    /**
     * The type a lambda has when it is passed where `expected` is expected, computed apart
     * from the shared caches so that nothing of one candidate's context is kept: the names
     * in its body link for this candidate only (`trialLink`). 'misfit' when the body has an
     * error in this context. Only an expression body without assignments is typed this
     * way; otherwise the body does not take part (undefined).
     */
    private lambdaTypeInContext(arg: ast.LambdaExpression, expected: FunctionTypeDescription): TypeDescription | 'misfit' | undefined {
        if (this.scratch || !arg.expr || !this.isContextFreeLinkingBody(arg.expr)) return undefined;
        this.scratch = { root: arg, expected, types: new Map(), links: new Map(), errors: 0 };
        try {
            const type = this.inferLambdaExpression(arg);
            if (!isFunctionType(type)) return undefined;
            const body = this.getType(arg.expr);
            for (const result of [body, type.returnType]) {
                if (isErrorType(result)) return result.message.includes('placeholder') ? undefined : 'misfit';
            }
            return this.scratch.errors > 0 ? 'misfit' : type;
        } finally {
            this.scratch = undefined;
        }
    }

    /** Whether a lambda's expression body writes nothing: no assignment is typed apart from its context. */
    private isContextFreeLinkingBody(body: ast.Expression): boolean {
        return !AstUtils.streamAst(body).some(node => ast.isBinaryExpression(node) && isAssignmentOperator(node.op));
    }

    /**
     * The link of a name inside the lambda typed against one candidate: found for that
     * candidate alone and kept with it, never in the reference itself. Undefined outside
     * such a lambda, where the reference links as usual.
     */
    trialLink(reference: Reference, container: AstNode, link: () => TrialLink): TrialLink | undefined {
        if (!this.scratch || !this.inScratch(container)) return undefined;
        const known = this.scratch.links.get(reference);
        if (known) return known;
        this.scratch.links.set(reference, {});
        const found = link();
        this.scratch.links.set(reference, found);
        return found;
    }

    /**
     * The overloads named by an argument that is the name of an overloaded function, bare
     * or through a namespace path, gathered from the innermost scope level that declares
     * the name, without linking the name: which overload it denotes depends on the
     * parameter it is passed to.
     */
    overloadedFunctionValue(arg: ast.Expression): FunctionTypeDescription[] | undefined {
        if ((ast.isQualifiedReference(arg) || ast.isMemberAccess(arg)) && (arg.genericArgs?.length ?? 0) > 0) return undefined;
        const info: ReferenceInfo | undefined = ast.isQualifiedReference(arg) && arg.reference
            ? { reference: arg.reference, container: arg, property: 'reference' }
            : ast.isMemberAccess(arg) && arg.element && arg.expr && this.isNamespacePath(arg.expr)
                ? { reference: arg.element, container: arg, property: 'element' }
                : undefined;
        if (!info) return undefined;
        const elements = innermostLevelElements(this.services.references.ScopeProvider.getScope(info), info.reference.$refText);
        const overloads: FunctionTypeDescription[] = [];
        const seen = new Set<string>();
        for (const element of elements) {
            if (seen.has(element.path)) continue;
            seen.add(element.path);
            const decl = element.node;
            if (!decl || !(ast.isFunctionDeclaration(decl) || ast.isBuiltinSymbolFn(decl))) return undefined;
            const type = this.getType(decl);
            if (!isFunctionType(type)) return undefined;
            overloads.push(type);
        }
        return overloads.length >= 2 ? overloads : undefined;
    }

    /** Whether an expression is a path of plain names that names a namespace. */
    private isNamespacePath(expr: ast.Expression): boolean {
        for (let part: ast.Expression = expr; !ast.isQualifiedReference(part); part = part.expr) {
            if (!ast.isMemberAccess(part) || !part.expr) return false;
        }
        return isNamespaceType(this.inferExpression(expr));
    }

    /**
     * The overload an overloaded function name denotes as a value: the one whose
     * parameter types the expected function type has exactly (2.5.4, 3.9). Undefined when
     * none or several do.
     */
    selectFunctionValueOverload(overloads: readonly FunctionTypeDescription[], expected: FunctionTypeDescription): number | undefined {
        const matching = overloads.flatMap((fn, i) =>
            fn.parameters.length === expected.parameters.length &&
            fn.parameters.every((p, k) => this.typeUtils.areTypesEqual(p.type, expected.parameters[k].type).success) ? [i] : []);
        return matching.length === 1 ? matching[0] : undefined;
    }

    /**
     * The expected type of an overloaded function name used as a value. The name is
     * linked only once its context is settled, so the context may be read even while an
     * enclosing call's overloads are being resolved.
     */
    expectedTypeOfFunctionValue(node: ast.Expression): TypeDescription | undefined {
        const depth = this.overloadResolutionDepth;
        this.overloadResolutionDepth = 0;
        try {
            return this.getExpectedType(node);
        } finally {
            this.overloadResolutionDepth = depth;
        }
    }

    /**
     * G
     * Generic Utilities
     * G
     */


    private readonly instantiatingCalls = new Set<ast.FunctionCall>();

    /**
     * The instance a call of a generic function without explicit type arguments creates
     * (3.4.3, 2.5.5). Evidence is collected from every argument before anything is chosen;
     * argument evidence decides a type parameter, and only a parameter no argument
     * determines takes its type from the expected result type. A parameter neither
     * determines, or whose direct candidates have no common type, is generic.cannot-infer;
     * conflicting invariant candidates and arguments without the parameter's shape are
     * type mismatches of the arguments.
     * Every argument is then checked again against the instance by the call validator.
     */
    instantiateGenericCall(node: ast.FunctionCall, fnType: FunctionTypeDescription): GenericCallInstance {
        const cacheable = !this.inScratch(node);
        const documentUri = documentOf(node).uri;
        if (cacheable && this.genericCallInstances.has(documentUri, node)) {
            return this.genericCallInstances.get(documentUri, node)!;
        }
        if (this.instantiatingCalls.has(node)) {
            return { substitutions: new Map(), pending: true };
        }
        this.instantiatingCalls.add(node);
        try {
            const instance = this.computeGenericCallInstance(node, fnType);
            if (cacheable) this.genericCallInstances.set(documentUri, node, instance);
            return instance;
        } finally {
            this.instantiatingCalls.delete(node);
        }
    }

    private computeGenericCallInstance(node: ast.FunctionCall, fnType: FunctionTypeDescription): GenericCallInstance {
        const genericParams = fnType.genericParameters;
        const names = genericParams.map(p => p.name);
        const args = node.args ?? [];
        const parameterTypes = this.callSignature(node, fnType).parameters.map(p => p.type);
        // An unsuffixed literal argument is evidence with its natural type and may adapt to
        // the other candidates; its own type then comes from the instance.
        const argumentTypes = args.map(arg => this.unsuffixedNumericLiteral(arg)
            ? this.naturalLiteralType(arg)
            : this.inferExpression(arg));
        const evidence = this.collectGenericEvidence(names, parameterTypes, argumentTypes, args);
        const calleeName = ast.isQualifiedReference(node.expr) ? node.expr.reference?.$refText : undefined;
        const describe = (name: string) => `'${name}'${calleeName ? ` of '${calleeName}'` : ''}`;

        const substitutions = new Map<string, TypeDescription>();
        const undetermined: string[] = [];
        for (const name of names) {
            const decided = this.decideGenericArgument(evidence.get(name) ?? []);
            const direct = args.flatMap((arg, i) => {
                const parameter = parameterTypes[i];
                return parameter && isGenericType(parameter) && parameter.name === name ? [i] : [];
            });
            const withEmpty = this.emptyLiteralJoin(direct.map(i => args[i]), direct.map(i => argumentTypes[i]));
            if (withEmpty && isAlreadyReportedError(withEmpty) && decided === undefined) {
                substitutions.set(name, withEmpty);
                continue;
            }
            if (withEmpty && isErrorType(withEmpty) && !isAlreadyReportedError(withEmpty) && decided !== undefined && !isErrorType(decided)) {
                return { substitutions, error: {
                    message: `Cannot infer type argument ${describe(name)}: ${withEmpty.message}`,
                    code: ErrorCode.TC_GENERIC_CANNOT_INFER
                } };
            }
            if (decided === undefined) {
                undetermined.push(name);
                substitutions.set(name, this.typeFactory.createNeverType());
            } else if (isErrorType(decided)) {
                return { substitutions, error: {
                    message: `Cannot infer type argument ${describe(name)}: ${decided.message}`,
                    code: ErrorCode.TC_GENERIC_CANNOT_INFER
                } };
            } else {
                substitutions.set(name, decided);
            }
        }

        // A result type parameter named by an operator constraint is what the operator
        // produces for the argument types: fn<U, V, W || (U + V) -> W>. When the operator
        // does not exist, the call validator reports the unsatisfied constraint.
        const constraintResults = new Set<string>();
        const operatorConstraints = undetermined.length > 0 ? this.calleeOperatorConstraints(node) : [];
        for (const constraint of operatorConstraints) {
            const result = this.getType(constraint.resultType);
            if (isGenericType(result)) constraintResults.add(result.name);
        }
        // A result parameter named by an operator constraint is decided by the operator's result
        // for the argument types (2.6.4); the result context binds it only when the operator
        // gives none.
        const resultFromContext = () => {
            const open = undetermined.filter(name => constraintResults.has(name) && isNeverType(substitutions.get(name)!));
            if (open.length === 0) return;
            const expected = this.getExpectedType(node);
            if (!expected || isErrorType(expected) || containsGenericType(expected)) return;
            const fromContext = this.inferGenericsFromArguments(names, [fnType.returnType], [expected]);
            for (const name of open) {
                const type = fromContext.get(name);
                if (type && !isNeverType(type) && !isErrorType(type)) substitutions.set(name, type);
            }
        };
        if (operatorConstraints.length > 0) {
            this.resolveGenericsFromOperatorConstraints(operatorConstraints, substitutions, names, node);
        }
        resultFromContext();
        let open = undetermined.filter(name => isNeverType(substitutions.get(name)!) && !constraintResults.has(name));

        // Only a parameter the arguments leave open takes its type from the result context;
        // the context never overrides argument evidence.
        if (open.length > 0) {
            const expected = this.getExpectedType(node);
            if (expected && !isErrorType(expected)) {
                const fromContext = this.inferGenericsFromArguments(names, [fnType.returnType], [expected]);
                for (const name of open) {
                    const type = fromContext.get(name);
                    if (type && !isNeverType(type) && !isErrorType(type)) substitutions.set(name, type);
                }
                open = open.filter(name => isNeverType(substitutions.get(name)!));
            }
        }

        // An argument that has no type of its own is reported where it is; it is not also
        // a missing type argument. An argument without the shape of its parameter
        // (`first("s")` for `xs: T[]`) is a type mismatch the call check reports.
        const argumentFailed = argumentTypes.some(t => isErrorType(t));
        // A class or interface passed for an interface parameter has its shape; it may still
        // leave the parameter undetermined.
        // An object has an interface's shape when it has every method the interface names; one that
        // lacks them fits no instance, and that mismatch is the error, not the open type argument.
        const sameShape = (parameter: TypeDescription, argument: TypeDescription): boolean => {
            const param = this.typeUtils.resolveDeepIfReference(parameter);
            const arg = this.typeUtils.resolveDeepIfReference(argument);
            const iface = this.typeUtils.asInterfaceType(param);
            if (!iface) return false;
            const argIface = this.typeUtils.asInterfaceType(arg);
            if (!isClassType(arg) && !argIface) return false;
            const has = new Set((isClassType(arg) ? [...arg.methods, ...this.typeUtils.collectImplMethods(arg)] : this.typeUtils.collectAllInterfaceMethods(argIface!))
                .flatMap(m => m.names));
            return this.typeUtils.collectAllInterfaceMethods(iface).every(m => m.names.some(n => has.has(n)));
        };
        const shapeMismatch = (name: string) => args.some((arg, i) => arg !== undefined && i < parameterTypes.length &&
            this.typeContainsGenerics(parameterTypes[i], [name]) && !ast.isNullLiteralExpression(arg) &&
            !sameShape(parameterTypes[i], argumentTypes[i]));
        open = open.filter(name => !shapeMismatch(name));
        if (open.length > 0 && !argumentFailed) {
            return { substitutions, error: {
                message: `Cannot infer type argument ${describe(open[0])}: neither the arguments nor the context determine it; give the type arguments explicitly`,
                code: ErrorCode.TC_GENERIC_CANNOT_INFER
            } };
        }

        // The instance satisfies every bound.
        for (const param of genericParams) {
            const inferredType = substitutions.get(param.name);
            if (!inferredType || isNeverType(inferredType)) continue;
            const constraint = param.constraint
                ? this.typeUtils.substituteGenerics(param.constraint, substitutions)
                : param.constraint;
            const constraintCheck = this.typeUtils.validateGenericConstraint(inferredType, constraint);
            if (!constraintCheck.success) {
                return { substitutions, error: {
                    message: constraintCheck.message || `Inferred type does not satisfy generic constraint`,
                    code: ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED
                } };
            }
        }
        return { substitutions };
    }

    /** The operator constraints of the function, method or prototype method a call names. */
    private calleeOperatorConstraints(node: ast.FunctionCall): ast.OperatorConstraint[] {
        const ref = ast.isQualifiedReference(node.expr) ? node.expr.reference?.ref
            : ast.isMemberAccess(node.expr) ? node.expr.element?.ref : undefined;
        if (ast.isFunctionDeclaration(ref)) return ref.operatorConstraints ?? [];
        if (ast.isClassMethod(ref)) return ref.method?.operatorConstraints ?? [];
        if (ast.isMethodHeader(ref)) return ref.operatorConstraints ?? [];
        return [];
    }

    /**
     * Candidates for each type parameter from every argument (3.4.3). A candidate from a
     * direct value position may combine with the others by the common-type rules; one
     * from an invariant position (an array element, a field, a type argument, a payload,
     * a function parameter) must match the other invariant candidates exactly.
     */
    private collectGenericEvidence(
        genericParamNames: readonly string[],
        parameterTypes: readonly TypeDescription[],
        argumentTypes: readonly TypeDescription[],
        argNodes?: readonly (ast.Expression | undefined)[],
        fresh?: readonly boolean[]
    ): Map<string, GenericEvidence[]> {
        const evidence = new Map<string, GenericEvidence[]>();
        for (const name of genericParamNames) evidence.set(name, []);
        const numArgs = Math.min(parameterTypes.length, argumentTypes.length);
        for (let i = 0; i < numArgs; i++) {
            const literal = argNodes ? this.commonTypeLiteral(argNodes[i]) : undefined;
            if (fresh?.[i]) {
                const own = new Map<string, GenericEvidence[]>();
                this.extractGenericArgsFromTypeDescription(parameterTypes[i], argumentTypes[i], own, false, literal);
                for (const [name, entries] of own) {
                    const all = evidence.get(name) ?? [];
                    entries.forEach(e => all.push({ ...e, fresh: true }));
                    evidence.set(name, all);
                }
                continue;
            }
            this.extractGenericArgsFromTypeDescription(parameterTypes[i], argumentTypes[i], evidence, false, literal);
        }
        return evidence;
    }

    /**
     * The type argument the evidence for one type parameter determines: the matching
     * invariant candidate when there is one, otherwise the common type (3.4.4) of the
     * direct candidates. Undefined when there is no evidence; the first invariant
     * candidate when those conflict; an error type when direct candidates have no
     * common type.
     */
    private decideGenericArgument(evidence: readonly GenericEvidence[]): TypeDescription | undefined {
        const usable = evidence.filter(e => !isErrorType(e.type));
        if (usable.length === 0) return undefined;
        const invariant = usable.filter(e => e.invariant && !e.fresh).map(e => e.type);
        const populated = invariant.filter(t => !isNeverType(t));
        // Invariant witnesses that disagree do not leave the parameter open: the first one is
        // the instance, and the call check reports each argument that does not fit it.
        if (populated.length > 0) return populated[0];
        const direct = usable.filter(e => !e.invariant || e.fresh);
        if (direct.length === 0) return invariant.length > 0 ? this.typeFactory.createNeverType() : undefined;
        const common = this.typeUtils.getCommonType(direct.map(e => e.type), direct.map(e => e.literal));
        if (isErrorType(common)) {
            return this.typeFactory.createErrorType(
                `the arguments give ${direct.map(e => e.type.toString()).join(', ')}, which have no common type`);
        }
        return common;
    }

    /**
     * Infer generic type parameters from function call arguments.
     *
     * Given a function with generic parameters and a list of argument types,
     * this function attempts to infer the concrete types for all generics.
     *
     * @param genericParamNames Names of the generic parameters (e.g., ['T', 'U'])
     * @param parameterTypes Function parameter types (may contain generic references)
     * @param argumentTypes Concrete types of the call arguments
     * @returns Map of generic parameter names to inferred concrete types
     *
     * @example
     * ```
     * fn map<U, V>(xs: U[], f: fn(a: U) -> V) -> V[]
     *
     * // Call: map([1u32, 2u32], fn(a: u32) -> f32 { ... })
     * this.inferGenericsFromArguments(
     *   ['U', 'V'],
     *   [U[], fn(U) -> V],
     *   [u32[], fn(u32) -> f32]
     * )
     * // Returns: Map { 'U' => u32, 'V' => f32 }
     * ```
     */
    public inferGenericsFromArguments(
        genericParamNames: string[],
        parameterTypes: TypeDescription[], // Arguments in decl
        argumentTypes: TypeDescription[], // Arguments in call
        argNodes?: readonly (ast.Expression | undefined)[]
    ): Map<string, TypeDescription> {
        const evidence = this.collectGenericEvidence(genericParamNames, parameterTypes, argumentTypes, argNodes);
        // A parameter without evidence is `never` here; a call reports it (see instantiateGenericCall).
        const finalMap = new Map<string, TypeDescription>();
        for (const name of genericParamNames) {
            finalMap.set(name, this.decideGenericArgument(evidence.get(name) ?? []) ?? this.typeFactory.createNeverType());
        }
        return finalMap;
    }


    /**
     * Extract generic arguments from a data type, for example:
     * ```fn<T>(x: T) -> T fn(1u32) -> {T: [u32]}``` where T is a generic parameter name.
     * ```fn<T>(x: {key: string, value: T}) -> T fn({key: "x", value: "y"}) -> {T: [string]}``` 
     * @param parameterType: The parameter type from the declaration
     * @param argumentType: The argument type from the call
     * @param genericMap: The map to store the inferred generic parameters
     */
    private extractGenericArgsFromTypeDescription(
        parameterType: TypeDescription,
        argumentType: TypeDescription,
        genericMap: Map<string, GenericEvidence[]>,
        invariant: boolean = false,
        literal?: CommonTypeLiteral
    ) {
        if (isGenericType(parameterType)) {
            const existing = genericMap.get(parameterType.name);
            const entry: GenericEvidence = { type: argumentType, invariant, literal: invariant ? undefined : literal };
            if (existing) {
                existing.push(entry);
            } else {
                genericMap.set(parameterType.name, [entry]);
            }
        }

        // A read-only argument meets a parameter of no const type by its shape, as the compiler
        // unifies (its qualifier is no part of the shape); an element read out of a read-only
        // array is const, so `T[]` binds `T` to a const element (`const_element_bind`, 3.7).
        const argumentView = this.typeUtils.resolveIfReference(argumentType);
        const parameterView = this.typeUtils.resolveIfReference(parameterType);
        if (!isGenericType(parameterType) && isConstType(argumentView) && !isConstType(parameterView)) {
            const array = this.typeUtils.resolveIfReference(argumentView.baseType);
            if (isArrayType(parameterView) && isArrayType(array)) {
                this.extractGenericArgsFromTypeDescription(parameterView.elementType, this.typeFactory.createConstType(array.elementType), genericMap, true);
            } else {
                this.extractGenericArgsFromTypeDescription(parameterType, argumentView.baseType, genericMap, invariant, literal);
            }
            return;
        }

        // Handle ReferenceType BEFORE resolving - extract generics from generic arguments
        // Example: Result<T, string> vs Result<i32, never> → extract T = i32
        if (isReferenceType(parameterType) && isReferenceType(argumentType)) {
            // Both must reference the same declaration to be comparable
            if (parameterType.declaration === argumentType.declaration) {
                // Extract from each generic argument position
                const numArgs = Math.min(parameterType.genericArgs.length, argumentType.genericArgs.length);
                for (let i = 0; i < numArgs; i++) {
                    this.extractGenericArgsFromTypeDescription(parameterType.genericArgs[i], argumentType.genericArgs[i], genericMap, true);
                }
                return; // Don't resolve and continue - we've handled this case
            }
        }

        // Handle VariantConstructorType BEFORE resolving
        // Example: Result.Ok<T, string> vs Result.Ok<i32, never> → extract T = i32
        if (isVariantConstructorType(parameterType) && isVariantConstructorType(argumentType)) {
            // Both must be the same constructor to be comparable
            if (parameterType.constructorName === argumentType.constructorName) {
                // Extract from each generic argument position
                const numArgs = Math.min(parameterType.genericArgs.length, argumentType.genericArgs.length);
                for (let i = 0; i < numArgs; i++) {
                    this.extractGenericArgsFromTypeDescription(parameterType.genericArgs[i], argumentType.genericArgs[i], genericMap, true);
                }
                return; // Don't resolve and continue - we've handled this case
            }
        }

        // Handle MIXED case: ReferenceType (variant) vs VariantConstructorType
        // Example: Result<T, string> vs Result.Ok<i32, never> → extract T = i32, string vs never
        // This is the CRITICAL case for the bug fix!
        if (isReferenceType(parameterType) && isVariantConstructorType(argumentType)) {
            // Check if the ReferenceType points to the same variant declaration as the constructor
            const argVariantDecl = argumentType.variantDeclaration;
            if (argVariantDecl && parameterType.declaration === argVariantDecl) {
                // Extract from each generic argument position
                const numArgs = Math.min(parameterType.genericArgs.length, argumentType.genericArgs.length);
                for (let i = 0; i < numArgs; i++) {
                    this.extractGenericArgsFromTypeDescription(parameterType.genericArgs[i], argumentType.genericArgs[i], genericMap, true);
                }
                return; // Don't resolve and continue - we've handled this case
            }
        }

        const resolvedParameterType = this.typeUtils.resolveIfReference(parameterType);
        const resolvedArgumentType = this.typeUtils.resolveIfReference(argumentType);

        // Ignore error types
        if (isErrorType(resolvedParameterType) || isErrorType(resolvedArgumentType)) {
            return;
        }

        if (isConstType(resolvedParameterType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.baseType,
                isConstType(resolvedArgumentType) ? resolvedArgumentType.baseType : argumentType,
                genericMap, invariant, literal);
            return;
        }

        const paramStruct = this.services.typing.TypeUtils.asStructType(resolvedParameterType);
        const argStruct = this.services.typing.TypeUtils.asStructType(resolvedArgumentType);

        if (paramStruct && argStruct) {
            for (const field of paramStruct.fields) {
                const fieldInArgumentType = argStruct.fields.find(f => f.name === field.name);
                if (fieldInArgumentType) {
                    this.extractGenericArgsFromTypeDescription(field.type, fieldInArgumentType.type, genericMap, true);
                }
            }
        }

        if (isArrayType(resolvedParameterType) && isArrayType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementType, resolvedArgumentType.elementType, genericMap, true);
        }

        if (isTupleType(resolvedParameterType) && isTupleType(resolvedArgumentType)) {
            for (let i = 0; i < Math.min(resolvedParameterType.elementTypes.length, resolvedArgumentType.elementTypes.length); i++) {
                this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementTypes[i], resolvedArgumentType.elementTypes[i], genericMap, true);
            }
        }

        // An interface parameter takes its arguments from the methods of the class or interface
        // that satisfies it (3.4.3): `I<T> { fn get() -> T }` from `get() -> string`.
        const parameterInterface = this.typeUtils.asInterfaceType(resolvedParameterType);
        const argumentInterface = this.typeUtils.asInterfaceType(resolvedArgumentType);
        if (parameterInterface && (isClassType(resolvedArgumentType) || argumentInterface)) {
            const provided = isClassType(resolvedArgumentType)
                ? [...resolvedArgumentType.methods, ...this.typeUtils.collectImplMethods(resolvedArgumentType)]
                : this.typeUtils.collectAllInterfaceMethods(argumentInterface!);
            for (const required of this.typeUtils.collectAllInterfaceMethods(parameterInterface)) {
                if (required.genericParameters?.length) continue;
                const matches = provided.filter(m => !m.isStatic && !(m.genericParameters?.length) &&
                    m.names.some(n => required.names.includes(n)) && m.parameters.length === required.parameters.length);
                if (matches.length !== 1) continue;
                required.parameters.forEach((p, i) => this.extractGenericArgsFromTypeDescription(p.type, matches[0].parameters[i].type, genericMap, true));
                this.extractGenericArgsFromTypeDescription(required.returnType, matches[0].returnType, genericMap, true);
            }
        }

        if (isNullableType(resolvedParameterType) && isNullableType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.baseType, resolvedArgumentType.baseType, genericMap, invariant, literal);
        } else if (!invariant && isNullableType(resolvedParameterType) && !isGenericType(parameterType) &&
            resolvedArgumentType.kind !== TypeKind.Null && resolvedArgumentType.kind !== TypeKind.Never) {
            // A present value passed to `T?` is a value of T.
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.baseType, argumentType, genericMap, invariant, literal);
        }

        if (isFunctionType(resolvedParameterType) && isFunctionType(resolvedArgumentType)) {
            for (let i = 0; i < Math.min(resolvedParameterType.parameters.length, resolvedArgumentType.parameters.length); i++) {
                this.extractGenericArgsFromTypeDescription(resolvedParameterType.parameters[i].type, resolvedArgumentType.parameters[i].type, genericMap, true);
            }
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.returnType, resolvedArgumentType.returnType, genericMap, invariant);
        }

        // Channel-endpoint matches: recurse into elementType. Same-kind pair
        // (sender vs sender, etc.) is the most common; the mixed pair
        // (channel<T> param vs sender<int> arg, e.g. via getSender()) also
        // needs to extract T from the element types — without these, generic
        // params nested under sender/receiver/channel default to `never`.
        if (isSenderType(resolvedParameterType) && isSenderType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementType, resolvedArgumentType.elementType, genericMap, true);
        }
        if (isReceiverType(resolvedParameterType) && isReceiverType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementType, resolvedArgumentType.elementType, genericMap, true);
        }
        if (isChannelType(resolvedParameterType) && isChannelType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementType, resolvedArgumentType.elementType, genericMap, true);
        }
        if ((isSenderType(resolvedParameterType) || isReceiverType(resolvedParameterType)) && isChannelType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.elementType, resolvedArgumentType.elementType, genericMap, true);
        }
        if (isTypeGuardType(resolvedParameterType) && isTypeGuardType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.guardedType, resolvedArgumentType.guardedType, genericMap, invariant);
        }
        if (isProcessType(resolvedParameterType) && isProcessType(resolvedArgumentType)) {
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.valueType, resolvedArgumentType.valueType, genericMap, true);
        }
        if (isCoroutineType(resolvedParameterType) && isCoroutineType(resolvedArgumentType)) {
            for (let i = 0; i < Math.min(resolvedParameterType.parameters.length, resolvedArgumentType.parameters.length); i++) {
                this.extractGenericArgsFromTypeDescription(resolvedParameterType.parameters[i].type, resolvedArgumentType.parameters[i].type, genericMap, true);
            }
            this.extractGenericArgsFromTypeDescription(resolvedParameterType.yieldType, resolvedArgumentType.yieldType, genericMap, true);
        }

        // Handle VariantTypes after resolution
        // Example: variant { Ok(value: T), Err(message: string) } vs variant { Ok(value: i32), Err(message: never) }
        // This extracts T = i32 by matching constructor parameters
        if (isVariantType(resolvedParameterType) && isVariantType(resolvedArgumentType)) {
            // Match constructors by name and extract generics from their parameters
            for (const paramConstructor of resolvedParameterType.constructors) {
                const argConstructor = resolvedArgumentType.constructors.find(c => c.name === paramConstructor.name);

                if (argConstructor) {
                    // Extract from each parameter
                    const numParams = Math.min(paramConstructor.parameters.length, argConstructor.parameters.length);
                    for (let i = 0; i < numParams; i++) {
                        this.extractGenericArgsFromTypeDescription(
                            paramConstructor.parameters[i].type,
                            argConstructor.parameters[i].type,
                            genericMap,
                            true
                        );
                    }
                }
            }
        }
    }

    // ========================================================================
    // Generic Substitution Helpers
    // ========================================================================

    /**
     * Builds a generic substitution map from a reference type.
     *
     * **Purpose:**
     * Extracts the mapping from generic parameter names to their concrete type arguments.
     * This is a common operation when working with instantiated generic types.
     *
     * **Example:**
     * ```
     * type Array<T> = ...
     * let arr: Array<u32> = ...
     *
     * buildGenericSubstitutions(Array<u32>) → Map { "T" → u32 }
     * ```
     *
     * @param refType Reference type with potential generic arguments
     * @returns Map of parameter names to concrete types, or undefined if no generics
     */
    private buildGenericSubstitutions(refType: ReferenceTypeDescription): Map<string, TypeDescription> | undefined {
        if (refType.genericArgs.length > 0 && refType.declaration.genericParameters) {
            const substitutions = new Map<string, TypeDescription>();
            refType.declaration.genericParameters.forEach((param: ast.GenericType, i: number) => {
                if (i < refType.genericArgs.length) {
                    substitutions.set(param.name, refType.genericArgs[i]);
                }
            });
            return substitutions;
        }
        return undefined;
    }

    /**
     * Resolves a reference type and applies generic substitutions from its arguments.
     *
     * **Purpose:**
     * Combines two common operations: resolving a reference and substituting its generics.
     * Used when we need the fully instantiated type (e.g., `Serializable<string>` not `Serializable<T>`).
     *
     * **Example:**
     * ```
     * type Serializable<T> = interface { fn serialize() -> T }
     *
     * resolveAndSubstitute(Serializable<string>) →
     *   interface { fn serialize() -> string }  // T substituted with string
     * ```
     *
     * @param refType Reference type to resolve and substitute
     * @returns Resolved type with generics substituted
     */
    private resolveAndSubstituteReference(refType: ReferenceTypeDescription): TypeDescription {
        // resolveReference substitutes the type arguments once; a second pass would capture an
        // argument that names a parameter of the same name (`Holder<T[]>` inside `fn f<T>`)
        return this.resolveReference(refType);
    }

    /**
     * Check if an expression or any of its parent expressions use optional chaining.
     *
     * This recursively checks through the entire expression chain to detect if
     * optional chaining (?.) was used anywhere, matching TypeScript's behavior.
     *
     * Propagates through operations that:
     * - Access members/properties (member access, indexing)
     * - Transform values while maintaining the chain (function calls, type casts)
     * - Return objects via operator overloading (postfix/unary ops)
     *
     * Does NOT propagate through:
     * - Assignments (return assigned value, not container)
     * - Type checks (return boolean, not object)
     * - Parentheses, which read the chain's result as it is
     *
     * @example
     * ```
     * a?.b.c()         // ✅ Propagates (member access with ?.)
     * a?.b()[0].c      // ✅ Propagates (function call + index)
     * (a?.b as T).c    // ✅ Propagates (type cast)
     * (a?.b++).c       // ✅ Propagates (can return object)
     * a?.b!.c          // ✅ Propagates (denull of the member, inside the chain)
     * (a?.b!).c        // ❌ Stops (grouping ends the chain)
     * (a?.b is T).c    // ❌ Stops (returns boolean)
     * (a?.b[0] = x).c  // ❌ Stops (returns assigned value)
     * ```
     */
    private hasOptionalChaining(expr: ast.Expression): boolean {
        // ❌ STOP: Parentheses end a chain: `(a?.b).c` reads the chain's result as it is.
        if (isParenthesized(expr)) {
            return false;
        }

        // ✅ PROPAGATE: Member access with optional chaining operator
        if (ast.isMemberAccess(expr)) {
            if (expr.isNullable) {
                return true;
            }
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Function calls - a?.b().c, and an optional call starts one: f?(x).c
        if (ast.isFunctionCall(expr)) {
            if (expr.isNullable) {
                return true;
            }
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Index access - a?.b[0].c
        if (ast.isIndexAccess(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Reverse index access (Type-C specific) - a?.b[-1].c
        if (ast.isReverseIndexAccess(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Type casts - (a?.b as T).c
        // Transforms type but continues with same value chain
        if (ast.isTypeCastExpression(expr)) {
            return this.hasOptionalChaining(expr.left);
        }

        // ✅ PROPAGATE: an ungrouped `!` denulls the member, not the chain - a?.b!.c
        if (ast.isDenullExpression(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Postfix operators - (a?.b++).c
        // Can return object via operator overloading
        if (ast.isPostfixOp(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        // ✅ PROPAGATE: Unary operators - (!a?.b).c
        // Can return object via operator overloading
        if (ast.isUnaryExpression(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        // ❌ STOP: Index/Reverse index assignments - return assigned value, not container
        // (a?.b[0] = x) returns x, not a?.b
        // No recursion needed

        // ❌ STOP: Instance checks - return boolean, not object
        // (a?.b is T) returns bool, chain ends
        // No recursion needed

        // ❌ STOP: Denull operator - explicitly exits optional safety
        // a?.b! asserts non-null, subsequent accesses are non-optional
        // No recursion needed

        return false;
    }

    /**
     * Determines if an expression needs contextual typing to be properly inferred.
     *
     * These expressions should be skipped during the first pass of generic inference
     * to avoid circular dependencies.
     *
     * Examples:
     * - Lambda without type annotations: `fn(x) = x * 2`
     * - Empty array literal: `[]`
     * - Array with ambiguous elements that need context: `[1, 2, 3]` when element type is generic
     * - Anonymous struct literal: `{expr1, expr2}`
     */
    private expressionNeedsContextualTyping(expr: ast.Expression): boolean {
        // Lambda expressions without full type annotations
        if (ast.isLambdaExpression(expr)) {
            // Check if any parameter lacks a type annotation
            const hasUntypedParams = expr.header.args?.some(arg => !arg.type) ?? false;
            if (hasUntypedParams) {
                return true;
            }
        }

        // Empty array literals always need context
        if (ast.isArrayConstructionExpression(expr)) {
            if (!expr.values || expr.values.length === 0) {
                return true;
            }
        }

        // Anonymous struct literals always need context
        if (ast.isAnonymousStructConstructionExpression(expr)) {
            return true;
        }

        return false;
    }

    /**
     * Helper to infer an expression's type with a given expected type context.
     * Used during iterative generic inference.
     */
    private inferExpressionWithContext(expr: ast.Expression, expectedType: TypeDescription): TypeDescription {
        // For lambdas, we can infer the full type if we have the expected function type
        if (ast.isLambdaExpression(expr)) {
            if (isFunctionType(expectedType)) {
                // Use the expected type to infer lambda parameters and return type
                return this.inferExpression(expr);
            }
        }

        // For arrays, we can use expected element type
        if (ast.isArrayConstructionExpression(expr)) {
            if (isArrayType(expectedType)) {
                return this.inferExpression(expr);
            }
        }

        // For anonymous structs, use expected struct type
        if (ast.isAnonymousStructConstructionExpression(expr)) {
            const structType = this.typeUtils.asStructType(expectedType);
            if (structType) {
                return this.inferExpression(expr);
            }
        }

        // Default: try to infer normally
        return this.inferExpression(expr);
    }

    /**
     * Check if a type contains any of the specified generic type parameters.
     * Used to determine if we have enough information to infer a contextual expression.
     */
    private typeContainsGenerics(type: TypeDescription, genericNames: string[]): boolean {
        if (isGenericType(type)) {
            return genericNames.includes(type.name);
        }

        if (isArrayType(type)) {
            return this.typeContainsGenerics(type.elementType, genericNames);
        }

        if (isNullableType(type) || isConstType(type)) {
            return this.typeContainsGenerics(type.baseType, genericNames);
        }

        if (isFunctionType(type)) {
            // Check parameters and return type
            for (const param of type.parameters) {
                if (this.typeContainsGenerics(param.type, genericNames)) {
                    return true;
                }
            }
            return this.typeContainsGenerics(type.returnType, genericNames);
        }

        if (isTupleType(type)) {
            return type.elementTypes.some(t => this.typeContainsGenerics(t, genericNames));
        }

        const structType = this.typeUtils.asStructType(type);
        if (structType) {
            return structType.fields.some(f => this.typeContainsGenerics(f.type, genericNames));
        }

        if (isReferenceType(type) || isVariantConstructorType(type)) {
            // Check generic arguments
            return type.genericArgs.some(arg => this.typeContainsGenerics(arg, genericNames));
        }

        if (isChannelType(type) || isSenderType(type) || isReceiverType(type)) {
            return this.typeContainsGenerics(type.elementType, genericNames);
        }
        if (isProcessType(type)) {
            return this.typeContainsGenerics(type.valueType, genericNames);
        }

        // Other types don't contain generics
        return false;
    }

    /**
     * Collect all return statements from a do expression's block, but ONLY from this do level.
     * Does NOT collect returns from nested functions or nested do expressions!
     *
     * This is different from collectReturnStatements which is for functions.
     * Do expressions have their own return scope separate from nested constructs.
     */
    /** The values the `return`s of a `do` give. */
    doReturnValues(node: ast.DoExpression): ast.Expression[] {
        return node.body ? this.collectReturnStatementsFromDo(node.body).flatMap(r => r.expr ? [r.expr] : []) : [];
    }

    private collectReturnStatementsFromDo(block: ast.BlockStatement): ast.ReturnStatement[] {
        const returns: ast.ReturnStatement[] = [];

        const visit = (node: AstNode) => {
            // Stop if we hit a nested function - don't collect its returns!
            if (ast.isFunctionDeclaration(node) ||
                ast.isLambdaExpression(node) ||
                ast.isCoroutineExpression(node)) {
                return; // Don't traverse into nested functions
            }

            // Stop if we hit a nested do expression - it has its own return scope
            if (ast.isDoExpression(node)) {
                return; // Don't traverse into nested do expressions
            }

            if (ast.isReturnStatement(node)) {
                returns.push(node);
            }

            // Traverse children
            for (const child of AstUtils.streamContents(node)) {
                visit(child);
            }
        };

        // Visit all statements in the block
        for (const stmt of block.statements || []) {
            visit(stmt);
        }

        return returns;
    }

    /**
     * True when a member-access receiver is an implementation's view of its host: `this`
     * or a Self value inside an implementation body, or the implementation's own name.
     */
    isImplementationReceiver(receiver: TypeDescription): boolean {
        let type = receiver;
        if (isNullableType(type)) type = type.baseType;
        if (isSelfType(type)) type = this.selfContextType(type) ?? type;
        return isImplementationType(type);
    }

    /**
     * What a Self type denotes inside a body (3.1.19): within a class, that class; within
     * an implementation, the implementation's view of its host, as `this`. Interfaces have
     * no bodies, so a Self there stays abstract.
     */
    selfContextType(self: SelfTypeDescription): TypeDescription | undefined {
        const node = self.node;
        if (!node) return undefined;
        const owner = AstUtils.getContainerOfType(node,
            n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isInterfaceType(n));
        if (owner && (ast.isClassType(owner) || ast.isImplementationType(owner))) return this.getType(owner);
        return undefined;
    }

    /**
     * The methods an implementation's interface requirements promise: every requirement
     * declaration of each listed interface, own and inherited (3.1.18), unmerged so that
     * each declaration's names and node stay reachable.
     */
    implRequirementMethods(impl: ImplementationTypeDescription): MethodType[] {
        const methods: MethodType[] = [];
        for (const target of impl.targetTypes) {
            const resolved = isReferenceType(target) ? this.resolveReference(target) : target;
            const iface = this.typeUtils.asInterfaceType(resolved);
            if (iface) {
                methods.push(...this.typeUtils.collectInterfaceRequirementSources(iface).map(source => source.method));
            }
        }
        return methods;
    }

    /**
     * Check if an interface method is shadowed by an impl method.
     * A method is shadowed when an impl method has the same name and signature.
     *
     * @param interfaceMethod The method from an interface
     * @param implMethods The impl methods to check against
     * @returns true if the interface method is shadowed by an impl method
     */
    private isInterfaceMethodShadowedByImpl(
        interfaceMethod: MethodType,
        implMethods: readonly MethodType[]
    ): boolean {
        for (const implMethod of implMethods) {
            // Check if methods share any common name
            const hasCommonName = interfaceMethod.names.some(ifaceName =>
                implMethod.names.includes(ifaceName)
            );
            
            if (!hasCommonName) {
                continue;
            }
            
            // Check if signatures match (same parameter count and types)
            // Different parameter counts -> not equal
            if (interfaceMethod.parameters.length !== implMethod.parameters.length) {
                continue;
            }
            
            // Check each parameter type
            let allParamsMatch = true;
            for (let i = 0; i < interfaceMethod.parameters.length; i++) {
                const ifaceParamType = interfaceMethod.parameters[i].type;
                const implParamType = implMethod.parameters[i].type;
                
                // Use type equality check
                if (!this.typeUtils.areTypesEqual(ifaceParamType, implParamType).success) {
                    allParamsMatch = false;
                    break;
                }
            }
            
            if (allParamsMatch) {
                return true;  // This interface method is shadowed
            }
        }
        
        return false;  // Not shadowed
    }
}
