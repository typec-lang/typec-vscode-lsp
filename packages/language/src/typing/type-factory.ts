/**
 * Type Factory Functions
 *
 * This module provides factory functions for creating type descriptions.
 * All type creation should go through these factories to ensure consistency.
 */

import { AstNode } from "langium";
import * as ast from "../generated/ast.js";
import type { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "./type-c-type-provider.js";
import {
    permissionHeader,
    AnyTypeDescription,
    ArrayTypeDescription,
    AttributeType,
    BoolTypeDescription,
    ChannelTypeDescription,
    ClassTypeDescription,
    CoroutineTypeDescription,
    ConstTypeDescription,
    isArrayType,
    isConstType,
    isTupleType,
    isUnionType,
    EnumCaseType,
    EnumTypeDescription,
    ErrorTypeDescription,
    FFITypeDescription,
    FloatTypeDescription,
    FunctionParameterType,
    FunctionTypeDescription,
    GenericTypeDescription,
    ImplementationTypeDescription,
    IntegerTypeDescription,
    InterfaceTypeDescription,
    JoinTypeDescription,
    MetaClassTypeDescription,
    MetaEnumTypeDescription,
    MetaVariantConstructorTypeDescription,
    MetaVariantTypeDescription,
    MethodType,
    NamespaceTypeDescription,
    NeverTypeDescription,
    NullTypeDescription,
    NullableTypeDescription,
    ProcessTypeDescription,
    PrototypeMethodType,
    PrototypeTypeDescription,
    ReceiverTypeDescription,
    ReferenceTypeDescription,
    ReturnTypeDescription,
    SenderTypeDescription,
    StringEnumTypeDescription,
    StringLiteralTypeDescription,
    StringTypeDescription,
    StructFieldType,
    StructTypeDescription,
    TupleTypeDescription,
    TypeDescription,
    TypeGuardTypeDescription,
    TypeKind,
    UnionTypeDescription,
    UnsetTypeDescription,
    VariantConstructorType,
    VariantConstructorTypeDescription,
    OpaqueTypeDescription,
    SelfTypeDescription,
    VariantTypeDescription,
    VoidTypeDescription,
    isFunctionType,
    isNullableType,
    isProcessType,
    isReferenceType,
} from "./type-c-types.js";
import { serializer } from "./type-serialization.js";

// ============================================================================
// Primitive Types
// ============================================================================

function createIntType(node?: AstNode): IntegerTypeDescription {
    return {
        kind: TypeKind.Int,
        signed: true,
        node,
        toString: () => 'int'
    };
}

function createUintType(node?: AstNode): IntegerTypeDescription {
    return {
        kind: TypeKind.Uint,
        signed: false,
        node,
        toString: () => 'uint'
    };
}

function createByteType(node?: AstNode): IntegerTypeDescription {
    return {
        kind: TypeKind.Byte,
        signed: false,
        node,
        toString: () => 'byte'
    };
}

function createF32Type(node?: AstNode): FloatTypeDescription {
    return {
        kind: TypeKind.F32,
        bits: 32,
        node,
        toString: () => 'f32'
    };
}

function createF64Type(node?: AstNode): FloatTypeDescription {
    return {
        kind: TypeKind.F64,
        bits: 64,
        node,
        toString: () => 'f64'
    };
}

function createBoolType(node?: AstNode): BoolTypeDescription {
    return {
        kind: TypeKind.Bool,
        node,
        toString: () => 'bool'
    };
}

function createVoidType(node?: AstNode): VoidTypeDescription {
    return {
        kind: TypeKind.Void,
        node,
        toString: () => 'void'
    };
}

function createStringType(node?: AstNode): StringTypeDescription {
    return {
        kind: TypeKind.String,
        node,
        toString: () => 'string'
    };
}

function createStringLiteralType(value: string, node?: AstNode): StringLiteralTypeDescription {
    return {
        kind: TypeKind.StringLiteral,
        value,
        node,
        toString: () => JSON.stringify(value)
    };
}

function createNullType(node?: AstNode): NullTypeDescription {
    return {
        kind: TypeKind.Null,
        node,
        toString: () => 'null'
    };
}

// ============================================================================
// Composite Types
// ============================================================================

function createArrayType(elementType: TypeDescription, node?: AstNode): ArrayTypeDescription {
    return {
        kind: TypeKind.Array,
        elementType,
        node,
        toString: () => `${elementType.toString()}[]`
    };
}

function createNullableType(baseType: TypeDescription, node?: AstNode): NullableTypeDescription | ErrorTypeDescription {
    // Flatten: if baseType is already nullable, return it unchanged (no T??)
    if (isNullableType(baseType)) {
        return baseType;
    }
    return {
        kind: TypeKind.Nullable,
        baseType,
        node,
        // `(fn(x: int) -> int)?`: without the parentheses the `?` reads as the result's.
        toString: () => baseType.kind === TypeKind.Function
            ? `(${baseType.toString()})?`
            : `${baseType.toString()}?`
    };
}

function createUnionType(types: readonly TypeDescription[], node?: AstNode): UnionTypeDescription {
    return {
        kind: TypeKind.Union,
        types,
        node,
        toString: () => types.map(t => t.toString()).join(' | ')
    };
}

function createJoinType(types: readonly TypeDescription[], node?: AstNode): JoinTypeDescription {
    return {
        kind: TypeKind.Join,
        types,
        node,
        toString: () => types.map(t => t.toString()).join(' & ')
    };
}

function createTupleType(elementTypes: readonly TypeDescription[], node?: AstNode): TupleTypeDescription {
    return {
        kind: TypeKind.Tuple,
        elementTypes,
        node,
        toString: () => `(${elementTypes.map(t => t.toString()).join(', ')})`
    };
}

// ============================================================================
// Structural Types
// ============================================================================

function createStructType(
    fields: readonly StructFieldType[],
    isAnonymous: boolean = true,
    node?: AstNode
): StructTypeDescription {
    return {
        kind: TypeKind.Struct,
        fields,
        isAnonymous,
        node,
        toString: () => {
            const fieldStrs = fields.map(f => `${f.name}: ${f.type.toString()}`).join(', ');
            return `${isAnonymous ? '' : 'struct '}{ ${fieldStrs} }`;
        }
    };
}

function createStructField(name: string, type: TypeDescription, node: AstNode): StructFieldType {
    return { name, type, node };
}

function createVariantType(
    constructors: readonly VariantConstructorType[],
    node?: AstNode
): VariantTypeDescription {
    return {
        kind: TypeKind.Variant,
        constructors,
        node,
        toString: () => {
            const ctorStrs = constructors.map(c => {
                if (c.parameters.length === 0) {
                    return c.name;
                }
                const paramStrs = c.parameters.map(p => `${p.name}: ${p.type.toString()}`).join(', ');
                return `${c.name}(${paramStrs})`;
            }).join(', ');
            return `variant { ${ctorStrs} }`;
        }
    };
}

function createMetaVariantType(
    baseVariant: VariantTypeDescription,
    genericArgs: readonly TypeDescription[] = [],
    node?: AstNode
): MetaVariantTypeDescription {
    return { kind: TypeKind.MetaVariant, baseVariant, genericArgs, node, toString: () => `${baseVariant.toString()}` };
}

function createVariantConstructor(
    name: string,
    parameters: readonly StructFieldType[]
): VariantConstructorType {
    return { name, parameters };
}


/**
 * Creates a variant constructor type.
 *
 * This represents a specific variant constructor with concrete generic arguments.
 * Example: Result.Ok<i32, never> is a subtype of Result<i32, E> for any E
 *
 * @param baseVariant The resolved variant type (must be VariantTypeDescription, not a reference)
 * @param constructorName The specific constructor name (e.g., "Ok" or "Err")
 * @param genericArgs Generic arguments for this constructor (may include never for uninferrable params)
 * @param node Optional AST node for source tracking
 * @param variantDeclaration Optional type declaration (for displaying the name, e.g., "Result")
 * @returns A VariantConstructorTypeDescription
 */
function createVariantConstructorType(
    baseVariant: VariantTypeDescription,
    constructorName: string,
    parentConstructor: ast.VariantConstructor,
    genericArgs: readonly TypeDescription[] = [],
    node?: AstNode,
    variantDeclaration?: ast.TypeDeclaration
): VariantConstructorTypeDescription {
    return {
        kind: TypeKind.VariantConstructor,
        parentConstructor,
        baseVariant,
        variantDeclaration,
        constructorName,
        genericArgs,
        node,
        toString: () => {
            // Use variantDeclaration if available for clean display names
            if (variantDeclaration) {
                const name = variantDeclaration.name;
                const genericStr = genericArgs.length > 0
                    ? `<${genericArgs.map(t => t.toString()).join(', ')}>`
                    : '';
                return `${name}.${constructorName}${genericStr}`;
            }
            // Fallback to baseVariant (shows full structure) for anonymous variants
            const base = baseVariant.toString();
            const genericStr = genericArgs.length > 0
                ? `<${genericArgs.map(t => t.toString()).join(', ')}>`
                : '';
            return `${base}.${constructorName}${genericStr}`;
        }
    };
}


function createMetaVariantConstructorType(
    baseVariantConstructor: VariantConstructorTypeDescription,
    genericArgs: readonly TypeDescription[] = [],
    node?: AstNode
): MetaVariantConstructorTypeDescription {
    return { kind: TypeKind.MetaVariantConstructor, baseVariantConstructor, genericArgs, node, toString: () => `${baseVariantConstructor.toString()}` };
}

function createEnumType(
    cases: readonly EnumCaseType[],
    encoding?: IntegerTypeDescription,
    node?: AstNode
): EnumTypeDescription {
    return {
        kind: TypeKind.Enum,
        cases,
        encoding,
        node,
        toString: () => {
            const caseStrs = cases.map(c => 
                c.value !== undefined ? `${c.name} = ${c.value}` : c.name
            ).join(', ');
            const encodingStr = encoding ? ` as ${encoding.toString()}` : '';
            return `enum${encodingStr} { ${caseStrs} }`;
        }
    };
}

function createMetaEnumType(
    baseEnum: EnumTypeDescription,
    node?: AstNode
): MetaEnumTypeDescription {
    return { kind: TypeKind.MetaEnum, baseEnum, node, toString: () => `${baseEnum.toString()}` };
}

function createEnumCase(name: string, value?: number): EnumCaseType {
    return { name, value };
}

function createOpaqueType(name: string, isPtr: boolean, node?: AstNode): OpaqueTypeDescription {
    return {
        kind: TypeKind.Opaque,
        name,
        isPtr,
        node,
        toString: () => isPtr ? `${name}<ptr>` : name
    };
}

function createStringEnumType(values: readonly string[], node?: AstNode): StringEnumTypeDescription {
    return {
        kind: TypeKind.StringEnum,
        values,
        node,
        toString: () => values.map(v => JSON.stringify(v)).join(' | ')
    };
}

// ============================================================================
// Object-Oriented Types
// ============================================================================

function createInterfaceType(
    methods: readonly MethodType[],
    superTypes: readonly TypeDescription[] = [],
    node?: AstNode,
    commonOf?: readonly [string, string]
): InterfaceTypeDescription {
    return {
        kind: TypeKind.Interface,
        methods,
        superTypes,
        node,
        commonOf,
        toString: () => {
            if (commonOf) return `common(${commonOf[0]}, ${commonOf[1]})`;
            const methodsStr = serializer.serializeMethods(methods);
            const superStr = superTypes.length > 0 
                ? superTypes.map(t => t.toString()).join(', ') + ' ' 
                : '';
            return `interface ${superStr}{\n${methodsStr}\n}`;
        }
    };
}

function createClassType(
    attributes: readonly AttributeType[],
    methods: readonly MethodType[],
    superTypes: readonly TypeDescription[] = [],
    implementations: readonly TypeDescription[] = [],
    node?: AstNode,
    genericArgs: readonly TypeDescription[] = []
): ClassTypeDescription {
    return {
        kind: TypeKind.Class,
        attributes,
        methods,
        superTypes,
        implementations,
        genericArgs,
        node,
        toString: () => {
            const methodHeaders = serializer.serializeMethods(methods)
            const attrs = serializer.serializeClassAttributes(attributes)
            const superStr = superTypes.length > 0 
                ? ("("+superTypes.map(t => t.toString()).join(', ')) + ') ' 
                : '';
            return `class ${superStr}{\n${attrs}\n\n${methodHeaders}\n}`;

        }
    };
}

function createMetaClassType(
    baseClass: ClassTypeDescription,
    node?: AstNode
): MetaClassTypeDescription {
    return { kind: TypeKind.MetaClass, baseClass, node, toString: () => `${baseClass.toString()}` };
}

function createImplementationType(
    attributes: readonly AttributeType[],
    methods: readonly MethodType[],
    targetTypes: TypeDescription[],
    node?: AstNode
): ImplementationTypeDescription {
    return {
        kind: TypeKind.Implementation,
        attributes,
        methods,
        targetTypes,
        node,
        toString: () => {
            const forStr = targetTypes.length ? ` for ${targetTypes.map(e => e.toString()).join(", ")}` : '';
            return `impl${forStr} { ... }`;
        }
    };
}

function createSelfType(
    targetTypes: readonly TypeDescription[] | (() => readonly TypeDescription[]) = [],
    node?: AstNode
): SelfTypeDescription {
    return {
        kind: TypeKind.Self,
        get targetTypes() { return typeof targetTypes === 'function' ? targetTypes() : targetTypes; },
        node,
        toString: () => 'Self'
    };
}

function createMethodType(
    names: readonly string[],
    parameters: readonly FunctionParameterType[],
    returnType: TypeDescription,
    node: ast.MethodHeader | undefined,
    genericParameters: readonly GenericTypeDescription[] = [],
    isStatic: boolean = false,
    isOverride: boolean = false,
    isLocal: boolean = false,
    isPure: boolean = false,
    selfOwners?: readonly AstNode[]
): MethodType {
    return {
        names,
        selfOwners,
        genericParameters,
        parameters,
        returnType,
        isStatic,
        isOverride,
        isLocal,
        isPure,
        node
    };
}

function createAttributeType(
    name: string,
    type: TypeDescription,
    isStatic: boolean = false,
    isConst: boolean = false,
    isLocal: boolean = false
): AttributeType {
    return {
        name,
        type,
        isStatic,
        isConst,
        isLocal
    };
}

/**
 * An attribute whose type is computed each time it is read: the type of a declaration
 * initializer (3.1.17) may need the class that declares the attribute.
 */
function createInferredAttributeType(
    name: string,
    type: () => TypeDescription,
    isStatic: boolean = false,
    isConst: boolean = false,
    isLocal: boolean = false,
    settled: () => TypeDescription | undefined = type
): AttributeType {
    return {
        name,
        get type() { return type(); },
        isStatic,
        isConst,
        isLocal,
        inferred: true,
        settled
    };
}

// ============================================================================
// Functional Types
// ============================================================================

function createFunctionParameterType(
    name: string,
    type: TypeDescription,
    isMut: boolean = false,
    hasDefault: boolean = false
): FunctionParameterType {
    return { name, type, isMut, hasDefault };
}

/**
 * Returns a copy of a function type with all hasDefault flags set to false.
 * Used when a function reference is used as a value (not a direct call target),
 * since default parameter expansion is a declaration-site feature.
 */
function stripFunctionDefaults(type: TypeDescription): TypeDescription {
    if (!isFunctionType(type)) return type;
    const strippedParams = type.parameters.map(p =>
        ({ ...p, hasDefault: false })
    );
    return createFunctionType(strippedParams, type.returnType, type.fnType, type.genericParameters, type.node, type.returnsNew);
}

export function formatFunctionParameters(
    parameters: readonly FunctionParameterType[],
    genericParameters: readonly GenericTypeDescription[]
): string {
    const genericsStr = genericParameters.length > 0
        ? `<${genericParameters.map(g => g.toString()).join(', ')}>`
        : '';
    const paramStrs = parameters.map(p =>
        `${p.isMut ? 'mut ' : ''}${p.flows ? '*' : ''}${p.name}: ${p.type.toString()}${p.hasDefault ? ' = ...' : ''}`
    ).join(', ');
    return `${genericsStr}(${paramStrs})`;
}

function createFunctionType(
    parameters: readonly FunctionParameterType[],
    returnType: TypeDescription,
    fnType: 'fn' | 'cfn' = 'fn',
    genericParameters: readonly GenericTypeDescription[] = [],
    node?: AstNode,
    returnsNew = !!permissionHeader(node)?.returnsNew
): FunctionTypeDescription {
    const header = permissionHeader(node);
    if (header?.args.some(p => p.flows)) {
        parameters = parameters.map((p, i) => header.args[i]?.flows ? { ...p, flows: true } : p);
    }
    return {
        returnsNew,
        kind: TypeKind.Function,
        fnType,
        parameters,
        returnType,
        genericParameters,
        node,
        toString: () => {
            const args = formatFunctionParameters(parameters, genericParameters);
            return `${fnType}${args} -> ${returnsNew ? 'new ' : ''}${returnType.toString()}`;
        }
    };
}

/**
 * Creates a coroutine instance type: `coroutine<fn(params) -> YieldType>`
 *
 * A coroutine instance wraps a coroutine function (cfn) and can be called multiple times.
 * The type representation is always `coroutine<fn(...)>`, never `coroutine<cfn(...)>`.
 *
 * @param parameters Parameters required when calling the coroutine instance
 * @param yieldType The type that gets yielded when the coroutine is called
 * @param node Optional AST node for source tracking
 */
function createCoroutineType(
    parameters: readonly FunctionParameterType[],
    yieldType: TypeDescription,
    node?: AstNode
): CoroutineTypeDescription {
    if (ast.isCoroutineType(node)) {
        parameters = parameters.map((p, i) => node.header?.args[i]?.flows ? { ...p, flows: true } : p);
    }
    return {
        kind: TypeKind.Coroutine,
        parameters,
        yieldType,
        node,
        toString: () => {
            const paramStrs = parameters.map(p =>
                `${p.isMut ? 'mut ' : ''}${p.flows ? '*' : ''}${p.name}: ${p.type.toString()}`
            ).join(', ');
            return `coro(${paramStrs}) -> ${yieldType.toString()}`;
        }
    };
}

function createReturnType(returnType: TypeDescription, node?: AstNode): ReturnTypeDescription {
    return {
        kind: TypeKind.ReturnType,
        returnType,
        node,
        toString: () => `ReturnType(${returnType.toString()})`
    };
}

function createTypeGuardType(
    parameterName: string,
    parameterIndex: number,
    guardedType: TypeDescription,
    node?: AstNode
): TypeGuardTypeDescription {
    return {
        kind: TypeKind.TypeGuard,
        parameterName,
        parameterIndex,
        guardedType,
        node,
        toString: () => `${parameterName} is ${guardedType.toString()}`
    };
}

// ============================================================================
// Special Types
// ============================================================================

function createReferenceType(
    declaration: ast.TypeDeclaration,
    genericArgs: readonly TypeDescription[] = [],
    node?: AstNode
): ReferenceTypeDescription {
    return {
        kind: TypeKind.Reference,
        declaration,
        genericArgs,
        node,
        toString: () => {
            const argsStr = genericArgs.length > 0 
                ? `<${genericArgs.map(a => a.toString()).join(', ')}>`
                : '';
            return `${declaration.name}${argsStr}`;
        },
    };
}

function createGenericType(
    name: string,
    constraint?: TypeDescription,
    declaration?: ast.GenericType,
    node?: AstNode
): GenericTypeDescription {
    return {
        kind: TypeKind.Generic,
        name,
        constraint,
        declaration,
        node,
        toString: () => constraint ? `${name}: ${constraint.toString()}` : name
    };
}

function createPrototypeType(
    targetKind: 'array' | 'coro' | 'string' | 'process' | 'channel' | 'sender' | 'receiver' | 'shared',
    methods: readonly PrototypeMethodType[],
    properties: readonly StructFieldType[] = [],
    node?: AstNode
): PrototypeTypeDescription {
    return {
        kind: TypeKind.Prototype,
        targetKind,
        methods,
        properties,
        node,
        toString: () => `prototype for ${targetKind}`
    };
}

function createPrototypeMethod(
    name: string,
    functionType: FunctionTypeDescription
): PrototypeMethodType {
    return { name, functionType };
}

function createNamespaceType(
    name: string,
    declaration: ast.NamespaceDecl,
    node?: AstNode
): NamespaceTypeDescription {
    return {
        kind: TypeKind.Namespace,
        name,
        declaration,
        node,
        toString: () => `namespace ${name}`
    };
}

function createFFIType(
    name: string,
    dynlib: string,
    methods: readonly MethodType[],
    isLocal: boolean = false,
    node?: AstNode
): FFITypeDescription {
    return {
        kind: TypeKind.FFI,
        name,
        dynlib,
        methods,
        isLocal,
        node,
        toString: () => `extern ${name} from "${dynlib}"`
    };
}

// ============================================================================
// Concurrency Types
// ============================================================================

function createProcessType(valueType: TypeDescription, node?: AstNode, isShared = false): ProcessTypeDescription {
    return {
        kind: TypeKind.Process,
        valueType,
        node,
        isShared,
        toString: () => `${isShared ? 'shared' : 'process'}<${valueType.toString()}>`
    };
}

function createChannelType(elementType: TypeDescription, node?: AstNode): ChannelTypeDescription {
    return {
        kind: TypeKind.Channel,
        elementType,
        node,
        toString: () => `channel<${elementType.toString()}>`
    };
}

function createSenderType(elementType: TypeDescription, node?: AstNode): SenderTypeDescription {
    return {
        kind: TypeKind.Sender,
        elementType,
        node,
        toString: () => `sender<${elementType.toString()}>`
    };
}

function createReceiverType(elementType: TypeDescription, node?: AstNode, isInbox = false): ReceiverTypeDescription {
    return {
        kind: TypeKind.Receiver,
        elementType,
        node,
        isInbox,
        toString: () => `${isInbox ? 'inbox' : 'receiver'}<${elementType.toString()}>`
    };
}

// ============================================================================
// Meta Types
// ============================================================================

function createErrorType(message: string, cause?: unknown, node?: AstNode): ErrorTypeDescription {
    return {
        kind: TypeKind.Error,
        message,
        cause,
        node,
        toString: () => `<error: ${message}>`
    };
}

function createNeverType(node?: AstNode): NeverTypeDescription {
    return {
        kind: TypeKind.Never,
        node,
        toString: () => 'never'
    };
}

function createAnyType(node?: AstNode): AnyTypeDescription {
    return {
        kind: TypeKind.Any,
        node,
        toString: () => 'any'
    };
}

function createUnsetType(node?: AstNode): UnsetTypeDescription {
    return {
        kind: TypeKind.Unset,
        node,
        toString: () => '<unset>'
    };
}

// ============================================================================
// Convenience Functions
// ============================================================================

/**
 * Creates an integer type from a string specifier (e.g., "u32", "i64")
 */
function createIntegerTypeFromString(spec: string, node?: AstNode): IntegerTypeDescription | undefined {
    switch (spec) {
        case 'int': return createIntType(node);
        case 'uint': return createUintType(node);
        case 'byte': return createByteType(node);
        default: return undefined;
    }
}

/**
 * Creates a float type from a string specifier (e.g., "f32", "f64")
 */
function createFloatTypeFromString(spec: string, node?: AstNode): FloatTypeDescription | undefined {
    switch (spec) {
        case 'f32': return createF32Type(node);
        case 'f64': return createF64Type(node);
        default: return undefined;
    }
}

/**
 * Creates a primitive type from an AST PrimitiveType node
 */
function createPrimitiveTypeFromAST(astType: ast.PrimitiveType): TypeDescription {
    if (astType.integerType) {
        return createIntegerTypeFromString(astType.integerType, astType) ?? createErrorType(`Unknown integer type: ${astType.integerType}`, undefined, astType);
    }
    if (astType.floatType) {
        return createFloatTypeFromString(astType.floatType, astType) ?? createErrorType(`Unknown float type: ${astType.floatType}`, undefined, astType);
    }
    if (astType.boolType) {
        return createBoolType(astType);
    }
    if (astType.voidType) {
        return createVoidType(astType);
    }
    if (astType.stringType) {
        return createStringType(astType);
    }
    if (astType.neverType) {
        return createNeverType(astType);
    }
    if (astType.nullType) {
        return createNullType(astType);
    }

    return createErrorType('Unknown primitive type', undefined, astType);
}

// ============================================================================
// Type Factory Service
// ============================================================================

/**
 * Creates type descriptions independently of source-context validation.
 * Nullable basic types are legal values. Internal generic substitution normalizes
 * nested nullability; explicit redundant source annotations are rejected by validation.
 */
export class TypeCTypeFactory {
    private readonly typeProvider: () => TypeCTypeProvider;
    //private readonly typeUtils: () => TypeCTypeUtils;

    constructor(services: TypeCServices) {
        // Use lazy getter to avoid circular dependency
        this.typeProvider = () => services.typing.TypeProvider;
        //this.typeUtils = () => services.typing.TypeUtils;
    }

    /**
     * Checks if a type is a basic/primitive type (either directly or through a reference)
     */
    isBasicType(type: TypeDescription): boolean {
        // Direct primitive types
        if (type.kind === TypeKind.Int || type.kind === TypeKind.Uint ||
            type.kind === TypeKind.Byte ||
            type.kind === TypeKind.F32 || type.kind === TypeKind.F64 ||
            type.kind === TypeKind.Bool || type.kind === TypeKind.Void ||
            type.kind === TypeKind.Null
        ) {
            return true;
        }

        // Reference types - need to resolve them
        if (isReferenceType(type)) {
            const resolvedType = this.typeProvider().resolveReference(type);
            // Avoid infinite recursion - if it's still a reference after resolution, it's not basic
            if (resolvedType.kind === TypeKind.Reference) {
                return false;
            }
            return this.isBasicType(resolvedType);
        }

        return false;
    }

    private readonly resolvingQualifiers = new Set<ast.TypeDeclaration>();

    /** Resolve only aliases needed to classify qualification. Growing alias cycles fail closed. */
    qualifierBase(type: TypeDescription): TypeDescription {
        const seen = new Map<ast.TypeDeclaration, number>();
        const size = (t: TypeDescription): number => isReferenceType(t)
            ? 1 + t.genericArgs.reduce((n, a) => n + size(a), 0)
            : isConstType(t) || isNullableType(t) ? 1 + size(t.baseType) : 1;
        while (isReferenceType(type)) {
            const measure = size(type);
            const previous = seen.get(type.declaration);
            if (previous !== undefined && measure >= previous) {
                return createErrorType('Cannot determine qualification of an unproductive type alias', undefined, type.node);
            }
            seen.set(type.declaration, measure);
            const declaration = type.declaration;
            if (this.resolvingQualifiers.has(declaration)) {
                return createErrorType('Cannot determine qualification of a recursive alias', undefined, type.node);
            }
            this.resolvingQualifiers.add(declaration);
            try { type = this.typeProvider().resolveReference(type); }
            finally { this.resolvingQualifiers.delete(declaration); }
        }
        return type;
    }

    /** Normalize inferred/substituted qualifiers. Written redundant/basic const is checked separately. */
    createConstType(base: TypeDescription, node?: AstNode, path: ReadonlySet<TypeDescription> = new Set()): TypeDescription {
        // A named aggregate is a productive boundary. Do not expand its recursive fields
        // merely to add a permission wrapper; identity resolves the payload when needed.
        if (isReferenceType(base) && ['StructType', 'ClassType', 'InterfaceType', 'VariantType',
            'ArrayType', 'JoinType'].includes(base.declaration.definition.$type)) {
            const qualified: ConstTypeDescription = {
                kind: TypeKind.Const, baseType: base, node,
                toString: () => `const (${base.toString()})`
            };
            return qualified;
        }
        const resolved = this.qualifierBase(base);
        if (path.has(resolved)) return createErrorType('Cannot normalize a recursive const type without a productive reference boundary', undefined, node);
        const nested = new Set(path).add(resolved);
        if (isConstType(resolved)) return resolved;
        if (isNullableType(resolved)) return createNullableType(this.createConstType(resolved.baseType, node, nested), node);
        if (isTupleType(resolved)) return createTupleType(resolved.elementTypes.map(t => this.createConstType(t, node, nested)), node);
        if (isUnionType(resolved)) return createUnionType(resolved.types.map(t => this.createConstType(t, node, nested)), node);
        switch (resolved.kind) {
            case TypeKind.Struct: case TypeKind.Class: case TypeKind.Interface:
            case TypeKind.Join: case TypeKind.Variant: case TypeKind.VariantConstructor:
            case TypeKind.Array: case TypeKind.Self: case TypeKind.Generic: {
                // A const array reads every element as const already: its elements are written
                // without const (the compiler's `array_view_element`), `const (Point[])`.
                const viewed = isArrayType(base) ? this.arrayViewElement(base) : base;
                const qualified: ConstTypeDescription = {
                    kind: TypeKind.Const, baseType: viewed, node,
                    toString: () => `const (${viewed.toString()})`
                };
                return qualified;
            }
            case TypeKind.Error: return resolved;
            case TypeKind.Unset: case TypeKind.Any:
                return createErrorType('Cannot determine the type to qualify as const', undefined, node);
            default:
                // Copied values need no wrapper. Their origin/capture facts remain separate.
                return base;
        }
    }

    /**
     * `type` with the const removed from it and from the elements, members and alternatives
     * it holds through arrays, nullable types, tuples and unions; a named type keeps its
     * own parts. The same type when there is no const to remove.
     */
    private arrayViewElement(type: TypeDescription): TypeDescription {
        const bare = isConstType(type) ? type.baseType : type;
        if (isArrayType(bare)) {
            const element = this.arrayViewElement(bare.elementType);
            return element === bare.elementType ? bare : createArrayType(element, bare.node);
        }
        if (isNullableType(bare)) {
            const inner = this.arrayViewElement(bare.baseType);
            return inner === bare.baseType ? bare : createNullableType(inner, bare.node);
        }
        if (isTupleType(bare) || isUnionType(bare)) {
            const parts = isTupleType(bare) ? bare.elementTypes : bare.types;
            const viewed = parts.map(t => this.arrayViewElement(t));
            if (viewed.every((t, i) => t === parts[i])) return bare;
            return isTupleType(bare) ? createTupleType(viewed, bare.node) : createUnionType(viewed, bare.node);
        }
        return bare;
    }

    /**
     * Whether written const can add a restriction to this kind (not whether the value is shared).
     * A `shared<T>` handle takes `const`, as in the compiler (`nominal_has_const_view`); the
     * handle stays the same handle.
     */
    canQualify(type: TypeDescription, path: ReadonlySet<TypeDescription> = new Set()): boolean {
        const t = this.qualifierBase(type);
        // The constructor reports unresolved recursion; do not mislabel it a copied kind.
        if (path.has(t) || t.kind === TypeKind.Error) return true;
        if (isProcessType(t) && t.isShared) return true;
        const nested = new Set(path).add(t);
        if (isNullableType(t)) return this.canQualify(t.baseType, nested);
        if (isTupleType(t)) return t.elementTypes.some(e => this.canQualify(e, nested));
        if (isUnionType(t)) return t.types.some(e => this.canQualify(e, nested));
        return [TypeKind.Const, TypeKind.Struct, TypeKind.Class, TypeKind.Interface,
            TypeKind.Join, TypeKind.Variant, TypeKind.VariantConstructor, TypeKind.Array,
            TypeKind.Self, TypeKind.Generic].includes(t.kind);
    }

    /** Creates a nullable type, flattening direct nullable wrappers without validating source syntax. */
    createNullableType(baseType: TypeDescription, node?: AstNode): TypeDescription {
        // No validation here - just create the type
        // Validation of inappropriate usage happens at the validation layer
        return createNullableType(baseType, node);
    }

    // Delegate all other factory methods to the standalone functions
    createIntType = createIntType;
    createUintType = createUintType;
    createByteType = createByteType;
    createF32Type = createF32Type;
    createF64Type = createF64Type;
    createBoolType = createBoolType;
    createVoidType = createVoidType;
    createStringType = createStringType;
    createStringLiteralType = createStringLiteralType;
    createNullType = createNullType;
    createArrayType = createArrayType;
    createUnionType = createUnionType;
    createJoinType = createJoinType;
    createTupleType = createTupleType;
    createStructType = createStructType;
    createStructField = createStructField;
    createVariantType = createVariantType;
    createMetaVariantType = createMetaVariantType;
    createVariantConstructor = createVariantConstructor;
    createVariantConstructorType = createVariantConstructorType;
    createMetaVariantConstructorType = createMetaVariantConstructorType;
    createEnumType = createEnumType;
    createMetaEnumType = createMetaEnumType;
    createEnumCase = createEnumCase;
    createStringEnumType = createStringEnumType;
    createOpaqueType = createOpaqueType;
    createInterfaceType = createInterfaceType;
    createClassType = createClassType;
    createMetaClassType = createMetaClassType;
    createImplementationType = createImplementationType;
    createSelfType = createSelfType;
    createMethodType = createMethodType;
    createAttributeType = createAttributeType;
    createInferredAttributeType = createInferredAttributeType;
    createFunctionParameterType = createFunctionParameterType;
    createFunctionType = createFunctionType;
    stripFunctionDefaults = stripFunctionDefaults;
    createCoroutineType = createCoroutineType;
    createProcessType = createProcessType;
    createChannelType = createChannelType;
    createSenderType = createSenderType;
    createReceiverType = createReceiverType;
    createReturnType = createReturnType;
    createTypeGuardType = createTypeGuardType;
    createReferenceType = createReferenceType;
    createGenericType = createGenericType;
    createPrototypeType = createPrototypeType;
    createPrototypeMethod = createPrototypeMethod;
    createNamespaceType = createNamespaceType;
    createFFIType = createFFIType;
    createErrorType = createErrorType;
    createNeverType = createNeverType;
    createAnyType = createAnyType;
    createUnsetType = createUnsetType;
    createIntegerTypeFromString = createIntegerTypeFromString;
    createFloatTypeFromString = createFloatTypeFromString;
    createPrimitiveTypeFromAST = createPrimitiveTypeFromAST;
}
