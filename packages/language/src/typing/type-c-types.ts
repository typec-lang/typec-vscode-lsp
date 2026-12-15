/**
 * Type System for Type-C Language
 * 
 * This module defines the type representation system for Type-C, supporting:
 * - Primitive types (integers, floats, bool, void, string, null)
 * - Composite types (arrays, nullables, unions, intersections, tuples)
 * - Structural types (structs, variants, enums)
 * - Object-oriented types (classes, interfaces, implementations)
 * - Functional types (functions, coroutines)
 * - Generic types with constraints
 * - Recursive types (e.g., class with clone method returning self)
 * 
 * The type system is designed for lazy evaluation with caching via Langium's infrastructure.
 */

import * as ast from "../generated/ast.js";
import { AstNode } from "langium";

/**
 * Base interface for all type descriptions in Type-C.
 * Types are immutable and can be compared by structural equality.
 */
export interface TypeDescription {
    /** The kind of type - used for quick type discrimination */
    readonly kind: TypeKind;
    /** Optional reference to the AST node that this type was derived from */
    readonly node?: AstNode;
    /** Human-readable representation of the type */
    toString(): string;

    errors?: string[] | undefined;
}

/**
 * Enumeration of all possible type kinds in Type-C.
 */
export enum TypeKind {
    // Primitive types
    Int = 'int',
    Uint = 'uint',
    Byte = 'byte',
    F32 = 'f32',
    F64 = 'f64',
    Bool = 'bool',
    Void = 'void',
    String = 'string',
    StringLiteral = 'string-literal',
    Null = 'null',
    
    // Composite types
    Const = 'const',
    Array = 'array',
    Nullable = 'nullable',
    Union = 'union',
    Join = 'join', // Intersection type
    Tuple = 'tuple',
    
    // Structural types
    Struct = 'struct',
    Variant = 'variant',
    MetaVariant = 'meta-variant',
    VariantConstructor = 'variant-constructor',
    MetaVariantConstructor = 'meta-variant-constructor',
    Enum = 'enum',
    MetaEnum = 'meta-enum',
    StringEnum = 'string-enum',
    
    // Object-oriented types
    Class = 'class',
    MetaClass = 'meta-class',
    Interface = 'interface',
    Implementation = 'impl',
    
    // Functional types
    Function = 'function',
    Coroutine = 'coroutine',
    ReturnType = 'return-type',
    TypeGuard = 'type-guard',
    
    // Special types
    Reference = 'reference',      // Named type reference
    Generic = 'generic',           // Generic type parameter
    Prototype = 'prototype',       // Built-in prototype methods
    Namespace = 'namespace',       // Namespace type
    FFI = 'ffi',                  // External FFI declaration
    Self = 'self',                // Self type (resolved to host class in impl/class context)
    
    // Concurrency types
    Process = 'process',          // Lightweight process handle
    Channel = 'channel',          // Bidirectional channel
    Sender = 'sender',            // Send-only channel endpoint
    Receiver = 'receiver',        // Receive-only channel endpoint

    // Opaque types
    Opaque = 'opaque',            // Opaque handle type (nominal, u64 at VM level)

    // Meta types
    Error = 'error',              // Type error sentinel
    Never = 'never',              // Bottom type (unreachable)
    Any = 'any',                  // Top type (for gradual typing)
    Unset = 'unset',              // Type not yet computed
}

// ============================================================================
// Primitive Types
// ============================================================================

/** Persistent deep read access; outer const never substitutes generic arguments. */
export interface ConstTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Const;
    readonly baseType: TypeDescription;
}

export function isConstType(type: TypeDescription): type is ConstTypeDescription {
    return type.kind === TypeKind.Const;
}

export interface IntegerTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Int | TypeKind.Uint | TypeKind.Byte;
    readonly signed: boolean;
}

export interface FloatTypeDescription extends TypeDescription {
    readonly kind: TypeKind.F32 | TypeKind.F64;
    readonly bits: 32 | 64;
}

export interface BoolTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Bool;
}

export interface VoidTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Void;
}

export interface StringTypeDescription extends TypeDescription {
    readonly kind: TypeKind.String;
}

export interface StringLiteralTypeDescription extends TypeDescription {
    readonly kind: TypeKind.StringLiteral;
    readonly value: string;
}

export interface NullTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Null;
}

export type PrimitiveTypeDescription =
    | IntegerTypeDescription
    | FloatTypeDescription
    | BoolTypeDescription
    | VoidTypeDescription
    | StringTypeDescription
    | StringLiteralTypeDescription
    | NullTypeDescription;

// ============================================================================
// Composite Types
// ============================================================================

export interface ArrayTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Array;
    readonly elementType: TypeDescription;
}

export interface NullableTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Nullable;
    readonly baseType: TypeDescription;
}

export interface UnionTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Union;
    readonly types: readonly TypeDescription[];
}

export interface JoinTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Join;
    readonly types: readonly TypeDescription[];
}

export interface TupleTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Tuple;
    readonly elementTypes: readonly TypeDescription[];
}

// ============================================================================
// Structural Types
// ============================================================================

export interface StructFieldType {
    readonly name: string;
    readonly type: TypeDescription;
    readonly node: AstNode;
}

export interface StructTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Struct;
    readonly fields: readonly StructFieldType[];
    readonly isAnonymous: boolean;
}

export interface VariantConstructorType {
    readonly name: string;
    readonly parameters: readonly StructFieldType[];
}

export interface MetaVariantTypeDescription extends TypeDescription {
    readonly kind: TypeKind.MetaVariant;
    readonly baseVariant: VariantTypeDescription;
    readonly genericArgs: readonly TypeDescription[];
}

export interface VariantTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Variant;
    readonly constructors: readonly VariantConstructorType[];
}

export interface MetaVariantConstructorTypeDescription extends TypeDescription {
    readonly kind: TypeKind.MetaVariantConstructor;
    readonly baseVariantConstructor: VariantConstructorTypeDescription;
    readonly genericArgs: readonly TypeDescription[];
}

/**
 * Represents a specific variant constructor with generic arguments.
 *
 * Example: Result.Ok<i32, never> is a subtype of Result<i32, E> for any E
 *
 * Key properties:
 * - baseVariant: The resolved variant type (always a VariantType, never a reference)
 * - variantDeclaration: The type declaration (for displaying the name, e.g., "Result")
 * - constructorName: The specific constructor (e.g., "Ok" or "Err")
 * - genericArgs: Concrete type arguments (may include `never` for uninferrable params)
 *
 * Type relationship:
 * - Result.Ok<i32, never> <: Result<i32, string>
 * - Result.Err<never, string> <: Result<i32, string>
 * - Result.Ok<i32, never> is NOT assignable to Result.Err<i32, never>
 *
 * Note: baseVariant must be resolved before creating a VariantConstructorTypeDescription.
 * References should be resolved using TypeProvider.resolveReference() first.
 * variantDeclaration may be undefined for anonymous variants.
 */
export interface VariantConstructorTypeDescription extends TypeDescription {
    readonly kind: TypeKind.VariantConstructor;
    /** The resolved variant type - always VariantTypeDescription, never ReferenceType */
    readonly baseVariant: VariantTypeDescription;
    /** The variant's type declaration (for display purposes, may be undefined for anonymous variants) */
    readonly variantDeclaration?: ast.TypeDeclaration;
    /** The specific constructor name (e.g., "Ok" or "Err") */
    readonly constructorName: string;
    /** Generic arguments for this constructor (may include never) */
    readonly genericArgs: readonly TypeDescription[];
    /** Parent constructor type  */
    readonly parentConstructor: ast.VariantConstructor;
}

export interface EnumCaseType {
    readonly name: string;
    readonly value?: number;
}

export interface EnumTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Enum;
    readonly cases: readonly EnumCaseType[];
    readonly encoding?: IntegerTypeDescription;
}

export interface MetaEnumTypeDescription extends TypeDescription {
    readonly kind: TypeKind.MetaEnum;
    readonly baseEnum: EnumTypeDescription;
}

export interface StringEnumTypeDescription extends TypeDescription {
    readonly kind: TypeKind.StringEnum;
    readonly values: readonly string[];
}

// ============================================================================
// Opaque Types
// ============================================================================

export interface OpaqueTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Opaque;
    readonly name: string;
    // True when declared as `opaque<ptr>` — handle is a GC-tracked UOBJ
    // pointer (allocated via tvffi_uobj_new with a registered finalizer)
    // and must be traced by the GC. Bare `opaque` is an FFI-managed scalar
    // handle (e.g. window/file descriptor) the plugin frees explicitly.
    readonly isPtr: boolean;
}

// ============================================================================
// Object-Oriented Types
// ============================================================================

/** Permissions on a synthesized method override those of its first contributing declaration. */
export function methodExports(method: MethodType): boolean {
    return method.flowsSelf ?? !!method.node?.flowsSelf;
}

export function methodFresh(method: MethodType): boolean {
    return method.returnsNew ?? !!method.node?.header?.returnsNew;
}

export function methodFlows(method: MethodType, i: number): boolean {
    return method.parameters[i]?.flows ?? !!method.node?.header?.args[i]?.flows;
}

/** Stars on scalar values have no effect, including after substitution or alias expansion. */
export function flowScalar(type: TypeDescription, resolve: (type: TypeDescription) => TypeDescription): boolean {
    const seen = new Set<TypeDescription>();
    while (!seen.has(type)) {
        seen.add(type);
        if (isNullableType(type) || isConstType(type)) type = type.baseType;
        else if (isReferenceType(type)) type = resolve(type);
        else return isPrimitiveType(type) || isEnumType(type) || isStringEnumType(type) ||
            isStringLiteralType(type) || isNeverType(type);
    }
    return false;
}

export interface MethodType {
    readonly flowsSelf?: boolean;
    readonly returnsNew?: boolean;
    /** Receiver binders along the inheritance path that supplied this signature. */
    readonly selfOwners?: readonly AstNode[];
    readonly names: readonly string[];
    readonly genericParameters: readonly GenericTypeDescription[];
    readonly parameters: readonly FunctionParameterType[];
    readonly returnType: TypeDescription;
    readonly isStatic: boolean;
    readonly isOverride: boolean;
    readonly isLocal: boolean;
    readonly isPure: boolean;
    node: ast.MethodHeader | undefined;
}

export interface AttributeType {
    readonly name: string;
    readonly type: TypeDescription;
    readonly isStatic: boolean;
    readonly isConst: boolean;
    readonly isLocal: boolean;
    /** The type comes from the declaration initializer (3.1.17) and is computed when it is read. */
    readonly inferred?: boolean;
    /** For an inferred attribute: its type for display, or none while its initializer is being typed. */
    readonly settled?: () => TypeDescription | undefined;
}

export interface InterfaceTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Interface;
    readonly methods: readonly MethodType[];
    readonly superTypes: readonly TypeDescription[];
    /** For the inferred interface of two types' shared methods (3.4.4 rule 6): their names, in name order. */
    readonly commonOf?: readonly [string, string];
}

export interface ClassTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Class;
    readonly attributes: readonly AttributeType[];
    readonly methods: readonly MethodType[];
    readonly superTypes: readonly TypeDescription[];
    readonly implementations: readonly TypeDescription[];
    readonly genericArgs: readonly TypeDescription[];
}

export interface MetaClassTypeDescription extends TypeDescription {
    readonly kind: TypeKind.MetaClass;
    readonly baseClass: ClassTypeDescription;
}

export interface ImplementationTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Implementation;
    readonly attributes: readonly AttributeType[];
    readonly methods: readonly MethodType[];
    readonly targetTypes: TypeDescription[]; // The type this impl is for
}

export interface SelfTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Self;
    readonly targetTypes: readonly TypeDescription[];
}

// ============================================================================
// Functional Types
// ============================================================================

/** The permission boundary for declarations, callbacks and method implementations. */
export function permissionHeader(node: AstNode | undefined) {
    if (ast.isClassMethod(node) || ast.isImplementationMethodDecl(node)) node = node.method;
    if (ast.isBuiltinSymbolFn(node)) return node;
    if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isMethodHeader(node) ||
        ast.isFFIMethodHeader(node) || ast.isFunctionType(node)) return node.header;
    return undefined;
}

export interface FunctionParameterType {
    readonly flows?: boolean;
    readonly name: string;
    readonly type: TypeDescription;
    readonly isMut: boolean;
    readonly hasDefault: boolean;
}

/** Get the minimum arity (number of required params) of a function/method */
export function getMinArity(params: readonly FunctionParameterType[]): number {
    return params.filter(p => !p.hasDefault).length;
}

/** Get the maximum arity (always params.length) */
export function getMaxArity(params: readonly FunctionParameterType[]): number {
    return params.length;
}

export interface FunctionTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Function;
    readonly returnsNew?: boolean;
    readonly fnType: 'fn' | 'cfn'; // regular or coroutine function
    readonly parameters: readonly FunctionParameterType[];
    readonly returnType: TypeDescription;
    readonly genericParameters: readonly GenericTypeDescription[];
}

/**
 * Represents a coroutine instance type: `coro(params) -> YieldType`
 *
 * A coroutine instance wraps a coroutine function (cfn) and can be called multiple times.
 * Each call accepts the function's parameters and yields the yield type.
 *
 * Note: Coroutine instances can ONLY be created from cfn functions, not regular fn.
 *
 * Example:
 * ```
 * cfn loop(x: u32[]) -> u32 {     // Function type: cfn(u32[]) -> u32
 *     yield x[0]
 *     yield x[1]
 * }
 *
 * let co = coro loop               // co type: coro(x: u32[]) -> u32
 * let x = co([1, 2, 3])            // Calls co, yields u32
 * let y = co([4, 5, 6])            // Calls again, yields u32
 * ```
 *
 * The coroutine instance:
 * - Is callable with the wrapped function's parameters
 * - Each call yields the yield type
 * - Can be called multiple times with same or different arguments
 * - Has builtin prototype methods (alive, state, reset, finish)
 */
export interface CoroutineTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Coroutine;
    /** Parameters required when calling the coroutine instance */
    readonly parameters: readonly FunctionParameterType[];
    /** The type that gets yielded when the coroutine is called */
    readonly yieldType: TypeDescription;
}

export interface ReturnTypeDescription extends TypeDescription {
    readonly kind: TypeKind.ReturnType;
    readonly returnType: TypeDescription;
}

export interface TypeGuardTypeDescription extends TypeDescription {
    readonly kind: TypeKind.TypeGuard;
    readonly parameterName: string;
    readonly parameterIndex: number;
    readonly guardedType: TypeDescription;
}

// ============================================================================
// Special Types
// ============================================================================

export interface ReferenceTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Reference;
    readonly declaration: ast.TypeDeclaration;
    readonly genericArgs: readonly TypeDescription[];
    /** 
     * Lazily resolved actual type. 
     * Use TypeProvider.resolveReference() to get the actual type.
     */
    actualType?: TypeDescription;
}

export interface GenericTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Generic;
    readonly name: string;
    readonly constraint?: TypeDescription;
    readonly declaration?: ast.GenericType;
}

export interface PrototypeMethodType {
    readonly name: string;
    readonly functionType: FunctionTypeDescription;
}

export interface PrototypeTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Prototype;
    readonly targetKind: 'array' | 'coro' | 'string' | 'process' | 'channel' | 'sender' | 'receiver' | 'shared';
    readonly methods: readonly PrototypeMethodType[];
    readonly properties: readonly StructFieldType[];
}

export interface NamespaceTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Namespace;
    readonly name: string;
    readonly declaration: ast.NamespaceDecl;
}

export interface FFITypeDescription extends TypeDescription {
    readonly kind: TypeKind.FFI;
    readonly name: string;
    readonly dynlib: string;
    readonly methods: readonly MethodType[];
    readonly isLocal: boolean;
}

// ============================================================================
// Concurrency Types
// ============================================================================

export interface ProcessTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Process;
    readonly valueType: TypeDescription;  // T in process<T>
    /** `shared<T>`: the handle of an owner process retaining a `T` (3.1.25.2). */
    readonly isShared?: boolean;
}

export interface ChannelTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Channel;
    readonly elementType: TypeDescription;  // T in channel<T>
}

export interface SenderTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Sender;
    readonly elementType: TypeDescription;
}

export interface ReceiverTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Receiver;
    readonly elementType: TypeDescription;
    /** `inbox<T>`: the unique receive end of an inbox (3.1.25.1), not a `receiver<T>` view. */
    readonly isInbox?: boolean;
}

// ============================================================================
// Meta Types
// ============================================================================

export interface ErrorTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Error;
    readonly message: string;
    readonly cause?: unknown;
}

export interface NeverTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Never;
}

export interface AnyTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Any;
}

export interface UnsetTypeDescription extends TypeDescription {
    readonly kind: TypeKind.Unset;
}

// ============================================================================
// Type Guards
// ============================================================================

export function isIntegerType(type: TypeDescription): type is IntegerTypeDescription {
    return type.kind === TypeKind.Int || type.kind === TypeKind.Uint || type.kind === TypeKind.Byte;
}

export function isFloatType(type: TypeDescription): type is FloatTypeDescription {
    return type.kind === TypeKind.F32 || type.kind === TypeKind.F64;
}

export function isNumericType(type: TypeDescription): type is IntegerTypeDescription | FloatTypeDescription {
    return isIntegerType(type) || isFloatType(type);
}

export function isPrimitiveType(type: TypeDescription): type is PrimitiveTypeDescription {
    return isIntegerType(type) || isFloatType(type) || 
           type.kind === TypeKind.Bool || type.kind === TypeKind.Void ||
           type.kind === TypeKind.String || type.kind === TypeKind.Null;
}

export function isArrayType(type: TypeDescription): type is ArrayTypeDescription {
    return type.kind === TypeKind.Array;
}

export function isNullableType(type: TypeDescription): type is NullableTypeDescription {
    return type.kind === TypeKind.Nullable;
}

export function isUnionType(type: TypeDescription): type is UnionTypeDescription {
    return type.kind === TypeKind.Union;
}

export function isJoinType(type: TypeDescription): type is JoinTypeDescription {
    return type.kind === TypeKind.Join;
}

export function isTupleType(type: TypeDescription): type is TupleTypeDescription {
    return type.kind === TypeKind.Tuple;
}

export function isStructType(type: TypeDescription): type is StructTypeDescription {
    return type.kind === TypeKind.Struct;
}

export function isVariantType(type: TypeDescription): type is VariantTypeDescription {
    return type.kind === TypeKind.Variant;
}

export function isMetaEnumType(type: TypeDescription): type is MetaEnumTypeDescription {
    return type.kind === TypeKind.MetaEnum;
}

export function isVariantConstructorType(type: TypeDescription): type is VariantConstructorTypeDescription {
    return type.kind === TypeKind.VariantConstructor;
}

export function isMetaVariantConstructorType(type: TypeDescription): type is MetaVariantConstructorTypeDescription {
    return type.kind === TypeKind.MetaVariantConstructor;
}

export function isEnumType(type: TypeDescription): type is EnumTypeDescription {
    return type.kind === TypeKind.Enum;
}

export function isMetaVariantType(type: TypeDescription): type is MetaVariantTypeDescription {
    return type.kind === TypeKind.MetaVariant;
}

export function isStringEnumType(type: TypeDescription): type is StringEnumTypeDescription {
    return type.kind === TypeKind.StringEnum;
}

export function isOpaqueType(type: TypeDescription): type is OpaqueTypeDescription {
    return type.kind === TypeKind.Opaque;
}

export function isInterfaceType(type: TypeDescription): type is InterfaceTypeDescription {
    return type.kind === TypeKind.Interface;
}

export function isClassType(type: TypeDescription): type is ClassTypeDescription {
    return type.kind === TypeKind.Class;
}

export function isMetaClassType(type: TypeDescription): type is MetaClassTypeDescription {
    return type.kind === TypeKind.MetaClass;
}

export function isImplementationType(type: TypeDescription): type is ImplementationTypeDescription {
    return type.kind === TypeKind.Implementation;
}

export function isSelfType(type: TypeDescription): type is SelfTypeDescription {
    return type.kind === TypeKind.Self;
}

export function isFunctionType(type: TypeDescription): type is FunctionTypeDescription {
    return type.kind === TypeKind.Function;
}

export function isCoroutineType(type: TypeDescription): type is CoroutineTypeDescription {
    return type.kind === TypeKind.Coroutine;
}

export function isReturnType(type: TypeDescription): type is ReturnTypeDescription {
    return type.kind === TypeKind.ReturnType;
}

export function isReferenceType(type: TypeDescription): type is ReferenceTypeDescription {
    return type.kind === TypeKind.Reference;
}

export function isGenericType(type: TypeDescription): type is GenericTypeDescription {
    return type.kind === TypeKind.Generic;
}

/**
 * Recursively check whether a type contains an unbound generic type parameter
 * anywhere in its structure (e.g. bare `T`, `Tree<T>`, `T[]`, `fn(T) -> T`,
 * `(int, U)`). Used by callers that need to defer to global generic inference
 * when the expected type still has unresolved placeholders — most notably the
 * variant-constructor-argument validator, which should skip per-argument type
 * checks when the parameter type still mentions an unbound generic.
 *
 * Recurses through Array/Nullable/Union/Join/Tuple/Reference/Function structure.
 */
export function containsGenericType(type: TypeDescription, visited: Set<TypeDescription> = new Set(), bound: ReadonlySet<ast.GenericType> = new Set()): boolean {
    if (visited.has(type)) return false;
    visited.add(type);

    if (isGenericType(type)) return !type.declaration || !bound.has(type.declaration);
    const visit = (nested: TypeDescription): boolean => containsGenericType(nested, visited, bound);
    if (isSelfType(type)) {
        let owner = type.node?.$container;
        while (owner && !ast.isClassType(owner) && !ast.isInterfaceType(owner) && !ast.isImplementationType(owner)) owner = owner.$container;
        const declaration = owner?.$container;
        if (owner && ast.isClassType(owner) && declaration && ast.isTypeDeclaration(declaration) &&
            declaration.genericParameters.some(p => !bound.has(p))) return true;
        return type.targetTypes.some(visit);
    }
    if (isArrayType(type)) return visit(type.elementType);
    if (isNullableType(type) || isConstType(type)) return visit(type.baseType);
    if (isUnionType(type) || isJoinType(type)) {
        return type.types.some(t => visit(t));
    }
    if (isTupleType(type)) {
        return type.elementTypes.some(t => visit(t));
    }
    if (isReferenceType(type)) {
        return type.genericArgs.some(t => visit(t));
    }
    if (isFunctionType(type)) {
        return type.parameters.some(p => visit(p.type))
            || visit(type.returnType);
    }
    if (isVariantConstructorType(type)) {
        return type.genericArgs.some(t => visit(t));
    }
    if (isChannelType(type) || isSenderType(type) || isReceiverType(type)) {
        return visit(type.elementType);
    }
    if (isProcessType(type)) {
        return visit(type.valueType);
    }
    if (isCoroutineType(type)) {
        return type.parameters.some(p => visit(p.type))
            || visit(type.yieldType);
    }
    if (isClassType(type) || isInterfaceType(type)) {
        if (isClassType(type) && (type.genericArgs.some(t => visit(t)) ||
            type.attributes.some(a => visit(a.type)))) return true;
        const ownerBound = new Set(bound);
        const declaration = type.node?.$container;
        if (isClassType(type) && declaration && ast.isTypeDeclaration(declaration) &&
            type.genericArgs.length === declaration.genericParameters.length) {
            for (const p of declaration.genericParameters) ownerBound.add(p);
        }
        return type.superTypes.some(t => visit(t)) || type.methods.some(m => {
            // A method's own parameters do not depend on the enclosing instance.
            const methodBound = new Set(ownerBound);
            for (const p of m.genericParameters) if (p.declaration) methodBound.add(p.declaration);
            const methodVisited = new Set(visited);
            return [...m.parameters.map(p => p.type), m.returnType]
                .some(t => containsGenericType(t, methodVisited, methodBound));
        });
    }
    if (isStructType(type)) {
        return type.fields.some(f => visit(f.type));
    }
    if (isVariantType(type)) {
        return type.constructors.some(c => c.parameters.some(p => visit(p.type)));
    }
    return false;
}

export function isPrototypeType(type: TypeDescription): type is PrototypeTypeDescription {
    return type.kind === TypeKind.Prototype;
}

export function isNamespaceType(type: TypeDescription): type is NamespaceTypeDescription {
    return type.kind === TypeKind.Namespace;
}

export function isFFIType(type: TypeDescription): type is FFITypeDescription {
    return type.kind === TypeKind.FFI;
}

export function isErrorType(type: TypeDescription): type is ErrorTypeDescription {
    return type.kind === TypeKind.Error;
}

/**
 * The `cause` of an error type that stands in for a node the parser could not build
 * (`x.` with no member name, `x as` with no target type). The parser has already
 * reported the problem, so the type checker must not report it again.
 */
export const PARSE_RECOVERY_CAUSE = { parseRecovery: true } as const;

export function isParseRecoveryError(type: TypeDescription): boolean {
    return isErrorType(type) && type.cause === PARSE_RECOVERY_CAUSE;
}

/**
 * The `cause` of an error type whose problem a validator reports at the source instead:
 * a local variable read in its own initializer, or before its declaration, makes its
 * type cyclic, and decl.used-before-declaration names it once at the read. A bare name
 * naming a class member is reported once as class.bare-member with the linking errors.
 */
export const REPORTED_BY_VALIDATOR_CAUSE = { reportedByValidator: true } as const;

/**
 * The `cause` of the error type of a class attribute whose declaration gives it no type
 * (3.1.17): no annotation and no initializer, or an initializer that reads the attribute.
 * class.untyped-field names it once, at the attribute.
 */
export const UNTYPED_FIELD_CAUSE = { reportedByValidator: true, untypedField: true } as const;

export function isUntypedFieldError(type: TypeDescription): boolean {
    return isErrorType(type) && type.cause === UNTYPED_FIELD_CAUSE;
}

/** A cause that names the code a validator reports the error under, at the place it chooses. */
export function reportedByValidatorAs(code: string): { readonly code: string; readonly reportedByValidator: true } {
    return { code, reportedByValidator: true };
}

/** An error type the type checker must not report: the parser or a validator already does. */
export function isAlreadyReportedError(type: TypeDescription): boolean {
    return isParseRecoveryError(type) ||
        (isErrorType(type) && (type.cause as { reportedByValidator?: boolean } | undefined)?.reportedByValidator === true);
}

/**
 * The `cause` of the error type that generic substitution returns when it runs out of
 * depth. Such a type is not evidence of anything: identity and compatibility treat it as
 * an unfinished comparison and reject, never as a recovery sentinel that fits.
 */
export const SUBSTITUTION_LIMIT_CAUSE = { substitutionLimit: true } as const;

export function isSubstitutionLimitError(type: TypeDescription): boolean {
    return isErrorType(type) && type.cause === SUBSTITUTION_LIMIT_CAUSE;
}

export function isNeverType(type: TypeDescription): type is NeverTypeDescription {
    return type.kind === TypeKind.Never;
}

export function isAnyType(type: TypeDescription): type is AnyTypeDescription {
    return type.kind === TypeKind.Any;
}

export function isUnsetType(type: TypeDescription): type is UnsetTypeDescription {
    return type.kind === TypeKind.Unset;
}

export function isStringType(type: TypeDescription): type is StringTypeDescription {
    return type.kind === TypeKind.String;
}

export function isStringLiteralType(type: TypeDescription): type is StringLiteralTypeDescription {
    return type.kind === TypeKind.StringLiteral;
}

export function isTypeGuardType(type: TypeDescription): type is TypeGuardTypeDescription {
    return type.kind === TypeKind.TypeGuard;
}

export function isProcessType(type: TypeDescription): type is ProcessTypeDescription {
    return type.kind === TypeKind.Process;
}

export function isChannelType(type: TypeDescription): type is ChannelTypeDescription {
    return type.kind === TypeKind.Channel;
}

export function isSenderType(type: TypeDescription): type is SenderTypeDescription {
    return type.kind === TypeKind.Sender;
}

export function isReceiverType(type: TypeDescription): type is ReceiverTypeDescription {
    return type.kind === TypeKind.Receiver;
}
