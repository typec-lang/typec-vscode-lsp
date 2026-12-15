import { AstNode, AstUtils, DiagnosticInfo, GrammarUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import {
    containsGenericType,
    isArrayType,
    isConstType,
    isClassType,
    isEnumType,
    isErrorType,
    isAlreadyReportedError,
    isUntypedFieldError,
    isFloatType,
    isFunctionType,
    isGenericType,
    isImplementationType,
    isIntegerType,
    isInterfaceType,
    isJoinType,
    isNeverType,
    isNullableType,
    isOpaqueType,
    isReceiverType,
    isReferenceType,
    isSelfType,
    isStructType,
    isTupleType,
    isUnionType,
    isVariantType,
    FunctionTypeDescription,
    MethodType, methodExports, methodFresh, methodFlows, flowScalar,
    TypeDescription,
    TypeKind
} from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";
import { mismatchCode, provenanceText, returnMismatchCode } from "../typing/const-sources.js";
import { aliasTarget, flatHolds, isOnAliasCycle } from "../typing/declared-in-error.js";
import { isGlobalDeclaration } from "../flow/global-reads.js";
import { inferredEnumBacking, integerLiteralValue, RANGES } from "./literal-validations.js";

/** Operators that take exactly one explicit operand (2.9.13). */
const BINARY_ONLY_OPERATORS = new Set(['*', '/', '%', '&', '|', '^', '<<', '>>', '<', '>', '<=', '>=']);
/** Operators that take no operand. */
const UNARY_OPERATORS = new Set(['!', '~', '#', '++', '--']);
/** Ordering comparisons, which return bool. */
const COMPARISON_OPERATORS = new Set(['<', '>', '<=', '>=']);

/**
 * Declaration validator for Type-C.
 *
 * Validates declarations and type annotations:
 * - Variable declarations (single, array/struct/tuple destructuring)
 * - Function declarations and class methods (return types, override checks)
 * - Function parameters and class attributes
 * - Iterator variables and variable patterns
 * - Type annotations (nullable, reference, generic, data types)
 * - Default parameter ordering, types, and expression scope
 */
export class TypeCDeclarationValidator extends TypeCTypedValidation {
    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            VariableDeclSingle: [this.checkVariableDeclSingle, this.checkTupleBoundToOneName],
            VariableDeclArrayDestructuring: this.checkVariableDeclArrayDestructuring,
            VariableDeclStructDestructuring: this.checkVariableDeclStructDestructuring,
            VariableDeclTupleDestructuring: this.checkVariableDeclTupleDestructuring,
            FunctionParameter: this.checkFunctionParameter,
            ClassAttributeDecl: this.checkClassAttributeDecl,
            VariablesDecls: this.checkMixedConst,
            IteratorVar: this.checkIteratorVar,
            VariablePattern: [this.checkVariablePattern, this.checkExpressionForErrors],
            FunctionDeclaration: [this.checkMain, this.checkRestOverload, this.checkFunctionDeclaration, this.checkDefaultParameterOrdering, this.checkDefaultParameterTypes, this.checkDefaultExpressionScope, this.checkUnusedFunctionTypeParameters],
            ClassMethod: [this.checkInit, this.checkRestOverload, this.checkClassMethod, this.checkOverrideMethod, this.checkClassMethodDefaultParams, this.checkClassMethodDefaultExpressionScope, this.checkImplMethodNotGeneric, this.checkUnusedMethodTypeParameters],
            StructPrototypeDeclaration: this.checkPrototypeMethodShadowsField,
            EnumType: this.checkEnumCases,
            OpaqueType: this.checkOpaqueNamed,
            ImplementationMethodDecl: [this.checkImplMethodDefaultParams, this.checkImplMethodDefaultExpressionScope],
            ForEachIterator: this.checkForEachIterator,
            ForRangeIterator: [this.checkForRangeIterator, this.checkRangeStepZero],
            ThrowExpression: this.checkThrowMessage,
            MemberAccess: [this.checkDirectInitCall, this.checkMethodAsValue, this.checkNamespaceNotAValue, this.checkMemberAccessGenerics],
            GenericType: [this.checkCyclicGenericConstraint, this.checkDuplicateTypeParameter, this.checkShadowedTypeName],
            NullableType: this.checkNullableType,
            ConstType: this.checkConstType,
            TypeGuard: this.checkGuardNarrows,
            TupleType: this.checkTupleTypeContext,
            TupleExpression: this.checkTupleValueContext,
            FunctionHeader: [this.checkRestGroups, this.checkFreshResult],
            FunctionTypeHeader: this.checkFreshResult,
            UnionType: this.checkUnionType,
            ReferenceType: [this.checkReferenceType, this.checkTupleNameContext, this.checkInstantiatedMessageTypes],
            FunctionCall: [this.checkInstantiatedMessageTypes, this.checkCallSpread],
            NewExpression: this.checkCallSpread,
            ProcessStaticCall: this.checkCallSpread,
            StringStaticCall: this.checkCallSpread,
            LambdaExpression: this.checkLambdaResult,
            QualifiedReference: [this.checkRestValue, this.checkNamespaceNotAValue, this.checkQualifiedReferenceGenerics, this.checkExpressionForErrors],
            DataType: this.checkType,
            TypeDeclaration: [this.checkTypeAliasCycle, this.checkTypeInfinite, this.checkTypeLowercaseName, this.checkUnusedTypeDeclarationParameters],
            SubModule: this.checkImportAliasLowercaseName,
            FFIMethodHeader: this.checkFFIMethodHeader,
            MethodHeader: this.checkOperatorSignature,
            ChannelConstructionExpression: this.checkMessageType,
            InboxConstructionExpression: this.checkMessageType,
            ChannelType: this.checkMessageType,
            SenderType: this.checkMessageType,
            ReceiverType: this.checkMessageType,
            InboxType: this.checkMessageType,
        };
    }

    /**
     * Check if a variable declaration is at module/namespace level (global).
     * Container chain for a top-level `let x = ...`:
     *   VariableDecl → VariablesDeclarations → VariableDeclarationStatement → Module/NamespaceDecl
     */
    private isGlobalVariable(node: AstNode): boolean {
        const varsDecls = node.$container;
        const stmt = varsDecls?.$container;
        return ast.isVariableDeclarationStatement(stmt) &&
            !!stmt.$container && (ast.isModule(stmt.$container) || ast.isNamespaceDecl(stmt.$container));
    }

    /**
     * Check variable declarations with explicit type annotations.
     *
     * Examples:
     * - let x: u32 = 42      // ✅ OK
     * - let x: u32 = "hello" // ❌ Error: expected u32, got string
     * - let x = 42           // ✅ OK (no annotation, inferred)
     */
    checkVariableDeclSingle = (node: ast.VariableDeclSingle, accept: ValidationAcceptor): void => {
        // Global variables must be const
        if (!node.isConst && this.isGlobalVariable(node)) {
            accept('error',
                `Global variable '${node.name}' must be declared as const. Use 'let const ${node.name} = ...' instead.`,
                { node, property: 'name', code: ErrorCode.TC_GLOBAL_VARIABLE_NOT_CONST }
            );
            return;
        }

        // Get the final type that will be assigned to this variable
        // This could be from annotation or inference
        let finalType: TypeDescription;

        if (node.annotation) {
            finalType = this.typeProvider.getType(node.annotation);
        } else if (node.initializer) {
            finalType = this.typeProvider.getType(node.initializer);
            if(isErrorType(finalType)) {
                // Only report here if the origin node has no diagnostics recorded
                // (to avoid duplicating errors already reported by the origin's own validator)
                const originNode = finalType.node;
                const originHasDiagnostics = originNode
                    ? this.typeProvider.getTypeDiagnostics(originNode).length > 0
                    : false;
                // a function that reaches itself through this variable is named by function.recursive-result-type
                const recursive = finalType.message === '__recursion_placeholder__';
                if (!recursive && !originHasDiagnostics && !isAlreadyReportedError(finalType) && !this.isResultErrorOfCallee(node.initializer, finalType)) {
                    accept('error', finalType.message, {
                        node: node,
                        code: (finalType.cause as { code?: string } | undefined)?.code ?? ErrorCode.TC_EXPRESSION_TYPE_ERROR
                    })
                }
            }
        } else {
            return; // No type to check
        }

        // Resolve references to get the actual type
        finalType = this.typeUtils.resolveIfReference(finalType);

        // An explicit annotation is a receiving type: it may not discard const (2.10.2.2).
        // Without one the local infers the initializer's type, const included.
        let reportedConst = false;
        if (!node.isConst && node.annotation && node.initializer) {
            const annotation = this.typeProvider.getType(node.annotation);
            const constSource = this.readOnlySource(node.initializer, annotation, 'store');
            reportedConst = !!constSource;
            if (constSource) {
                accept('error',
                    `Cannot assign ${constSource.description} to variable '${node.name}' of type '${annotation.toString()}': ` +
                    `a mutable reference type can not hold a reference that may be read-only.${provenanceText(constSource)} ` +
                    `The receiving type must preserve the source const qualification.`,
                    {
                        node: node.initializer,
                        code: ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE
                    }
                );
            }
        }

        // Only check type compatibility if there's both annotation AND initializer
        if (!node.annotation || !node.initializer) {
            return;
        }

        // a global and a `let const` local are read-only with everything they reach: they take a
        // value that holds const parts as it is, checked against the const view of the
        // annotation (3.1.29, 3.7)
        const readOnlyBinding = isGlobalDeclaration(node as AstNode) || node.isConst;
        let expectedType = this.typeProvider.getType(node.annotation);
        if (node.isConst) expectedType = this.typeProvider.constView(expectedType);
        let inferredType = (readOnlyBinding ? undefined : this.heldConstType(node.initializer)) ?? this.typeProvider.getType(node.initializer);

        // Resolve type references
        expectedType = this.typeUtils.resolveIfReference(expectedType);
        inferredType = this.typeUtils.resolveIfReference(inferredType);

        // Check compatibility using the centralized type compatibility checker
        // This handles all cases including interface compatibility
        const compatResult = readOnlyBinding ? this.typeProvider.isValueAssignable(node.initializer, expectedType, inferredType)
            : this.valueFits(node.initializer, expectedType, inferredType);
        if (!compatResult.success) {
            // Build context-aware error message
            let errorMsg: string;
            let errorCode: ErrorCode;

            if (isInterfaceType(expectedType) && isClassType(inferredType)) {
                // Special formatting for interface implementation errors
                errorCode = ErrorCode.TC_VARIABLE_INTERFACE_IMPLEMENTATION_ERROR;
                errorMsg = `Variable '${node.name}' type error: Class '${inferredType.toString()}' must implement interface '${expectedType.toString()}'`;
                if (compatResult.message) {
                    errorMsg += `. Implementation issue: ${compatResult.message}`;
                }
            } else {
                // General type mismatch; a const the fit would drop is mutability.const-escape (3.7.1)
                errorCode = returnMismatchCode(ErrorCode.TC_VARIABLE_TYPE_MISMATCH, compatResult.message, this.typeUtils, inferredType, expectedType);
                // the const source above already reports this escape
                if (reportedConst && errorCode === ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE) return;
                errorMsg = compatResult.message
                    ? `Variable '${node.name}' type mismatch: ${compatResult.message}`
                    : `Variable '${node.name}' type mismatch: Expected type '${expectedType.toString()}', but got '${inferredType.toString()}'`;
            }
            accept('error', errorMsg, {
                node: node.initializer,
                property: 'initializer',
                code: errorCode
            });
        }
    }

    /**
     * An array or struct destructuring may annotate the value it takes apart (2.4.1): the
     * initializer is checked against the annotation like any annotation [type.mismatch], and
     * the annotation is a receiving type that may not discard const (2.10.2.2).
     */
    private checkDestructuringAnnotation(node: ast.VariableDeclArrayDestructuring | ast.VariableDeclStructDestructuring,
                                         accept: ValidationAcceptor): void {
        if (!node.annotation || !node.initializer) return;
        // a `let const` destructuring takes the const view of its annotation (3.7)
        const annotation = this.typeProvider.getType(node.annotation);
        const expected = this.typeUtils.resolveIfReference(node.isConst ? this.typeProvider.constView(annotation) : annotation);
        const actual = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.initializer));
        if (!node.isConst) {
            const constSource = this.readOnlySource(node.initializer, expected, 'store');
            if (constSource) {
                accept('error',
                    `Cannot destructure ${constSource.description} as type '${expected.toString()}': ` +
                    `a mutable reference type can not hold a reference that may be read-only.${provenanceText(constSource)} ` +
                    `The receiving type must preserve the source const qualification.`,
                    { node: node.initializer, code: ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE }
                );
            }
        }
        const compat = this.typeProvider.isValueAssignable(node.initializer, expected, actual);
        if (!compat.success) {
            accept('error', compat.message
                ? `Destructuring type mismatch: ${compat.message}`
                : `Destructuring type mismatch: Expected type '${expected.toString()}', but got '${actual.toString()}'`,
                { node: node.initializer, code: ErrorCode.TC_VARIABLE_TYPE_MISMATCH });
        }
    }

    /**
     * Check array destructuring variable declarations: a global one must be `let const`.
     */
    checkVariableDeclArrayDestructuring = (node: ast.VariableDeclArrayDestructuring, accept: ValidationAcceptor): void => {
        this.checkDestructuringAnnotation(node, accept);

        // Global variables must be const
        if (!node.isConst && this.isGlobalVariable(node)) {
            const name = node.elements?.[0]?.name ?? '...';
            accept('error',
                `Global variable '${name}' must be declared as const. Use 'let const [${node.elements.map(e => e.name).join(', ')}] = ...' instead.`,
                { node, code: ErrorCode.TC_GLOBAL_VARIABLE_NOT_CONST }
            );
        }
    }

    /**
     * Check struct destructuring variable declarations: a global one must be `let const`.
     */
    checkVariableDeclStructDestructuring = (node: ast.VariableDeclStructDestructuring, accept: ValidationAcceptor): void => {
        this.checkDestructuringAnnotation(node, accept);

        // Global variables must be const
        if (!node.isConst && this.isGlobalVariable(node)) {
            const name = node.elements?.[0]?.name ?? '...';
            accept('error',
                `Global variable '${name}' must be declared as const. Use 'let const {...} = ...' instead.`,
                { node, code: ErrorCode.TC_GLOBAL_VARIABLE_NOT_CONST }
            );
        }
    }

    /**
     * Check tuple destructuring variable declarations: a global one must be `let const`.
     */
    checkVariableDeclTupleDestructuring = (node: ast.VariableDeclTupleDestructuring, accept: ValidationAcceptor): void => {
        if (node.annotation) {
            accept('error',
                `A tuple destructuring takes no type annotation: a tuple is not a type outside a function's result.`,
                { node: node.annotation, code: ErrorCode.TC_TUPLE_MISPLACED_TYPE }
            );
        }

        // Global variables must be const
        if (!node.isConst && this.isGlobalVariable(node)) {
            const name = node.elements?.[0]?.name ?? '...';
            accept('error',
                `Global variable '${name}' must be declared as const. Use 'let const (...) = ...' instead.`,
                { node, code: ErrorCode.TC_GLOBAL_VARIABLE_NOT_CONST }
            );
        }

        if (node.initializer) {
            const source = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.initializer));
            if (isTupleType(source) && source.elementTypes.length !== node.elements.length) {
                accept('error',
                    `The tuple has ${source.elementTypes.length} elements, but ${node.elements.length} names take it apart: ` +
                    `write one name per element, and '_' for an element you do not need.`,
                    { node, code: ErrorCode.TC_TUPLE_ARITY });
            }
        }
    }

    /**
     * A lambda without a result type infers it from its returns as a function does (2.9.25,
     * 2.5.1): returned values with no common type are function.no-common-result-type, reported
     * at the first value that has none with the ones before it. An empty array literal it
     * returns with no context is literal.untyped-empty-array, named at the lambda.
     */
    checkLambdaResult = (node: ast.LambdaExpression, accept: ValidationAcceptor): void => {
        // a coroutine lambda yields, as a coroutine function does (coroutine.no-yield, 2.5.10)
        if (node.fnType === 'cfn' && (node.expr || (node.body && this.collectYieldExpressions(node.body).length === 0))) {
            accept('error', 'This coroutine function never yields: write it as a function (fn), or yield in its body',
                { node, code: ErrorCode.TC_COROUTINE_NO_YIELD });
        }
        if (node.header.returnType || node.fnType === 'cfn') return;
        // A returned value that has no type of its own (`[]`) is reported once, at the lambda
        const value = node.expr ? this.typeProvider.getType(node.expr) : node.body ? this.inferReturnTypeFromBody(node.body) : undefined;
        const cause = value && isErrorType(value) ? value.cause as { code?: string; reportedByValidator?: boolean } | undefined : undefined;
        if (value && isErrorType(value) && cause?.code && cause.reportedByValidator) {
            accept('error', value.message ?? 'Type error', { node, code: cause.code });
            return;
        }
        if (!node.body) return;
        if (this.typeProvider.lambdaContextResult(node)) return;
        const inferred = this.inferReturnTypeFromBody(node.body);
        if (!isErrorType(inferred) || inferred.message === '__recursion_placeholder__' || isAlreadyReportedError(inferred)) return;
        const returns = this.collectReturnStatements(node.body);
        if (returns.some(r => r.expr && isErrorType(this.typeProvider.getType(r.expr)))) return;
        const offending = this.firstValueWithoutCommonType(returns);
        accept('error', inferred.message || 'Cannot infer return type', { node: offending ?? node, code: ErrorCode.TC_FUNCTION_RETURN_TYPE_INFERENCE_FAILED });
    };

    checkFunctionDeclaration = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        const isCoroutine = node.fnType === 'cfn';

        // Independently infer the return type from the function body/expression
        let inferredReturnType: TypeDescription;

        if (node.expr) {
            // Expression-body function: fn foo() = expr
            inferredReturnType = this.typeProvider.getType(node.expr);
        } else if (node.body) {
            // Block-body function: fn foo() { ... }
            if (isCoroutine) {
                // For coroutines, infer from yield expressions
                inferredReturnType = this.inferYieldTypeFromBody(node.body);
            } else {
                // For regular functions, infer from return statements
                inferredReturnType = this.inferReturnTypeFromBody(node.body);
            }
        } else {
            // No body or expression (shouldn't happen for implemented functions)
            return;
        }

        // Check 1: If inferred return/yield type is an error, report it
        // BUT: if there's a declared return type, skip this — individual return statements
        // are already validated against the declared type in checkReturnStatement.
        // Common type inference can fail for valid code (e.g. mixing named struct references
        // with structurally compatible anonymous struct literals).
        if (isErrorType(inferredReturnType)) {
            const errorType = inferredReturnType;
            const message = errorType.message || (isCoroutine ? 'Cannot infer yield type' : 'Cannot infer return type');

            // Don't report recursion placeholder errors (they're handled during inference)
            if (message === '__recursion_placeholder__') {
                return;
            }

            // If there's a declared return type, don't report inference failure —
            // each return statement is checked individually against the declared type.
            // A bare `-> const` is checked with its own node (checkConstType).
            if (node.header.returnType) {
                return;
            }

            // An expression body whose own error is already reported where it arose (an
            // `if` with no common type) is not a second failure of the function.
            if (node.expr && this.errorReportedInside(errorType, node.expr)) {
                return;
            }

            // A returned value that has no type of its own (`[]`) is reported once, here
            const cause = errorType.cause as { code?: string } | undefined;
            if (cause?.code) {
                accept('error', message, { node, property: 'name', code: cause.code });
                return;
            }

            // A value whose error is reported where it is written adds none here (2.5.1)
            if (isAlreadyReportedError(errorType)) {
                return;
            }

            // Reported at the first value that has no common type with the ones before it
            const errorCode = isCoroutine ? ErrorCode.TC_COROUTINE_YIELD_TYPE_INFERENCE_FAILED : ErrorCode.TC_FUNCTION_RETURN_TYPE_INFERENCE_FAILED;
            const offending = node.body && this.firstValueWithoutCommonType(isCoroutine
                ? this.collectYieldExpressions(node.body) : this.collectReturnStatements(node.body));
            accept('error', message, {
                node: offending ?? node,
                code: errorCode
            });
            return;
        }

        // Check 2: an expression body fits the declared result; in a block body each
        // `return` and `yield` is checked where it is written
        if (node.header.returnType && node.expr) {
            const declaredReturnType = this.typeProvider.getType(node.header.returnType);

            const compatResult = this.isCallableResultCompatible(node, inferredReturnType, declaredReturnType, isCoroutine);
            if (!compatResult.success) {
                const typeKind = isCoroutine ? 'yield' : 'return';
                const errorCode = isCoroutine
                    ? mismatchCode(ErrorCode.TC_COROUTINE_YIELD_TYPE_MISMATCH, compatResult.message)
                    : returnMismatchCode(ErrorCode.TC_FUNCTION_RETURN_TYPE_MISMATCH, compatResult.message, this.typeUtils, inferredReturnType, declaredReturnType);
                const errorMsg = compatResult.message
                    ? `${isCoroutine ? 'Coroutine' : 'Function'} ${typeKind} type mismatch: ${compatResult.message}`
                    : `${isCoroutine ? 'Coroutine' : 'Function'} ${typeKind} type mismatch: Declared '${declaredReturnType.toString()}', but inferred '${inferredReturnType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.expr ?? node.header.returnType,
                    code: errorCode
                });
            }
        }

        if (isCoroutine && (node.expr || (node.body && this.collectYieldExpressions(node.body).length === 0))) {
            accept('error', `Coroutine '${node.name}' never yields: write it as a function (fn), or yield in its body`, {
                node,
                property: 'name',
                code: ErrorCode.TC_COROUTINE_NO_YIELD
            });
        }
    }

    /**
     * Check class method declarations for return type issues.
     *
     * Validates:
     * 1. If no explicit return type → ensure we can infer successfully (no error type)
     * 2. If explicit return type → ensure inferred type matches declared type
     *
     * This is similar to function validation but for class methods specifically.
     * Note: Class methods are always regular functions (fn), not coroutines (cfn).
     *
     * Examples:
     * ```
     * class Foo {
     *     fn bad() = match n { 0 => 1, _ => "oops" }  // ❌ Can't infer common type
     *     fn good() -> u32 = ...                       // ✅ Explicit type
     *     fn good2() = 42                              // ✅ Can infer u32
     * }
     * ```
     */
    checkClassMethod = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        // Get the method header
        const methodHeader = node.method;
        if (!methodHeader || !methodHeader.header) {
            return;
        }

        // We need to infer the return type from the method body/expression
        let inferredReturnType: TypeDescription;

        if (node.expr) {
            // Expression-body method: fn foo() = expr
            inferredReturnType = this.typeProvider.getType(node.expr);
        } else if (node.body) {
            // Block-body method: fn foo() { ... }
            // Class methods are always regular functions
            inferredReturnType = this.inferReturnTypeFromBody(node.body);
        } else {
            // No body or expression (shouldn't happen for implemented methods)
            return;
        }

        // Check 1: If inferred return type is an error, report it
        if (isErrorType(inferredReturnType)) {
            const errorType = inferredReturnType;
            const message = errorType.message || 'Cannot infer return type';

            // Don't report recursion placeholder errors
            if (message === '__recursion_placeholder__') {
                return;
            }

            // If there's a declared return type, don't report inference failure —
            // each return statement is checked individually against the declared type.
            if (methodHeader.header.returnType) {
                return;
            }

            if (node.expr && this.errorReportedInside(errorType, node.expr)) {
                return;
            }

            // A returned value that has no type of its own (`[]`) is reported once, here
            const cause = errorType.cause as { code?: string } | undefined;
            if (cause?.code) {
                accept('error', message, { node: methodHeader, property: 'names', code: cause.code });
                return;
            }

            if (isAlreadyReportedError(errorType)) {
                return;
            }

            // Reported at the first value that has no common type with the ones before it
            const offending = node.body && this.firstValueWithoutCommonType(this.collectReturnStatements(node.body));
            accept('error', message, {
                node: offending ?? node,
                code: ErrorCode.TC_METHOD_RETURN_TYPE_INFERENCE_FAILED
            });
            return;
        }

        // Check 2: an expression body fits the declared result; in a block body each
        // `return` is checked where it is written
        if (methodHeader.header.returnType && node.expr) {
            const declaredReturnType = this.typeProvider.getType(methodHeader.header.returnType);

            const compatResult = this.isCallableResultCompatible(node, inferredReturnType, declaredReturnType);
            if (!compatResult.success) {
                const errorMsg = compatResult.message
                    ? `Method return type mismatch: ${compatResult.message}`
                    : `Method return type mismatch: Declared '${declaredReturnType.toString()}', but inferred '${inferredReturnType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.expr??methodHeader.header.returnType,
                    code: returnMismatchCode(ErrorCode.TC_METHOD_RETURN_TYPE_MISMATCH, compatResult.message, this.typeUtils, inferredReturnType, declaredReturnType)
                });
            }
        }

    }

    /**
     * Check that override methods actually override an impl method.
     *
     * Validates:
     * 1. Methods marked with `override` must actually override a method from an implementation
     * 2. The override signature must match the impl method signature (parameters)
     * 3. The override return type must be compatible with the impl method return type
     *
     * Examples:
     * ```tc
     * type Default3DImpl<T> = impl Object3D (position: T) {
     *     fn getPos() = this.position
     * }
     *
     * class Mesh {
     *     let pos: vec3
     *     impl Default3DImpl<vec3>(pos)
     *     override fn getPos() -> vec3 = this.pos  // ✅ OK - overrides impl method
     *     override fn nonExistent() -> i32 = 0     // ❌ Error - no impl method to override
     *     override fn getPos() -> i32 = 0          // ❌ Error - wrong return type
     * }
     * ```
     */
    checkOverrideMethod = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        // Only validate methods marked with override
        if (!node.isOverride) {
            return;
        }

        // Get the containing class
        const classNode = AstUtils.getContainerOfType(node, ast.isClassType);
        if (!classNode) {
            return;
        }

        const classType = this.typeProvider.getType(classNode);
        if (!isClassType(classType)) {
            return;
        }

        const overrideMethodNames = node.method.names;
        const overrideMethodType = classType.methods.find(m => m.node === node.method);
        if (!overrideMethodType) {
            return;
        }

        // Every adopted method sharing a name with the override, with the adoption's
        // type arguments applied.
        const implMethods: MethodType[] = [];
        for (const implRef of classType.implementations) {
            const implType = this.typeProvider.resolveReference(implRef);
            if (!isImplementationType(implType)) continue;
            let substitutions: Map<string, TypeDescription> | undefined;
            if (isReferenceType(implRef) && implRef.genericArgs.length > 0 && implRef.declaration.genericParameters) {
                substitutions = new Map<string, TypeDescription>();
                implRef.declaration.genericParameters.forEach((param, i) => {
                    if (i < implRef.genericArgs.length) {
                        substitutions!.set(param.name, implRef.genericArgs[i]);
                    }
                });
            }
            for (const implMethod of implType.methods) {
                if (!implMethod.names.some(name => overrideMethodNames.includes(name))) continue;
                implMethods.push(substitutions && substitutions.size > 0 ? {
                    ...implMethod,
                    parameters: implMethod.parameters.map(p => ({
                        name: p.name,
                        type: this.typeUtils.substituteGenerics(p.type, substitutions!),
                        isMut: p.isMut,
                        hasDefault: p.hasDefault
                    })),
                    returnType: this.typeUtils.substituteGenerics(implMethod.returnType, substitutions!)
                } : implMethod);
            }
        }

        // An override replaces the adopted method with its name and parameter signature
        // (3.1.18.4); the check is per signature, so a same-named adopted method with other
        // parameter types is not replaced.
        const sameSignature = implMethods.filter(implMethod =>
            implMethod.parameters.length === overrideMethodType.parameters.length &&
            implMethod.parameters.every((p, i) =>
                this.typeUtils.areTypesEqual(overrideMethodType.parameters[i].type, p.type).success)
        );
        const signature = `${overrideMethodNames[0]}(${overrideMethodType.parameters.map(p => p.type.toString()).join(', ')})`;
        if (sameSignature.length === 0) {
            const adopted = implMethods.map(m =>
                `${overrideMethodNames[0]}(${m.parameters.map(p => p.type.toString()).join(', ')})`);
            accept('error',
                `Override method '${overrideMethodNames[0]}' does not override any method from implementations: ` +
                (adopted.length > 0
                    ? `no adopted method has the parameter signature ${signature} (adopted: ${adopted.join(', ')}).`
                    : `the 'override' keyword can only be used when overriding a method provided by an impl.`),
                {
                    node: node.method,
                    property: 'names',
                    code: ErrorCode.TC_OVERRIDE_WITHOUT_IMPL_METHOD
                }
            );
            return;
        }

        // The override keeps the replaced contract: it may reduce but not increase mut
        // demands, and its result fits the replaced result without conversion (3.3.4).
        for (const implMethod of sameSignature) {
            const issues: string[] = [];
            if (implMethod.isPure && !overrideMethodType.isPure) {
                issues.push("The implementation has a read-only receiver but the override requires a writable receiver.");
            }
            overrideMethodType.parameters.forEach((overrideParam, i) => {
                if (overrideParam.isMut && !implMethod.parameters[i].isMut) {
                    issues.push(
                        `Parameter ${i + 1} mutability mismatch: impl parameter is immutable, but override parameter is mutable. ` +
                        `Override cannot be more permissive than the impl method.`
                    );
                }
            });
            if (methodExports(overrideMethodType) && !methodExports(implMethod)) issues.push('Override allows receiver flow.');
            if (methodFresh(implMethod) && !methodFresh(overrideMethodType)) issues.push('Override must promise a new result.');
            overrideMethodType.parameters.forEach((p, i) => {
                if (methodFlows(overrideMethodType, i) && !methodFlows(implMethod, i) &&
                    !flowScalar(p.type, type => this.typeUtils.resolveIfReference(type))) {
                    issues.push(`Override allows parameter ${i + 1} to flow out of the call.`);
                }
            });
            const returnTypeCompat = this.typeUtils.isConversionFreeAssignable(overrideMethodType.returnType, implMethod.returnType);
            if (!returnTypeCompat.success) {
                issues.push(`Return type mismatch: expected '${implMethod.returnType.toString()}', got '${overrideMethodType.returnType.toString()}'`);
            }
            if (issues.length > 0) {
                accept('error',
                    `Override method '${overrideMethodNames[0]}' signature does not match any impl method. ` +
                    `Expected: ${signature} -> ${implMethod.returnType.toString()}. ` +
                    `Issues: ${issues.join('; ')}`,
                    {
                        node: node.method,
                        property: 'names',
                        code: ErrorCode.TC_OVERRIDE_SIGNATURE_MISMATCH
                    }
                );
                return;
            }
        }
    }

    /**
     * Check function parameters.
     * BNT (nullable basic types like int?) are now legal in parameters.
     */
    /** A parameter of a named function or method has a written type or a default (2.5.2). */
    checkFunctionParameter = (node: ast.FunctionParameter, accept: ValidationAcceptor): void => {
        if (node.type || node.defaultValue || !ast.isFunctionHeader(node.$container)) return;
        const owner = node.$container.$container;
        const named = ast.isFunctionDeclaration(owner) ||
            (ast.isMethodHeader(owner) && (ast.isClassMethod(owner.$container) || ast.isImplementationMethodDecl(owner.$container)));
        if (!named) return;
        accept('error', `Parameter '${node.name}' requires a written type or a default value.`,
            { node, property: 'name', code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER });
    }

    /** `main` takes no parameters or one `string[]`, and its result is int, uint or void (2.5.11). */
    checkMain = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        if (node.name !== 'main' || !ast.isModule(node.$container) || (node.header?.restGroups?.length ?? 0) > 0) return;
        const params = node.header?.args ?? [];
        const stringArray = (p: ast.FunctionParameter) => {
            if (!p.type) return false;
            const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(p.type));
            return isArrayType(type) && this.typeUtils.resolveIfReference(type.elementType).kind === TypeKind.String;
        };
        if (params.length > 1 || (params.length === 1 && !stringArray(params[0]))) {
            accept('error', "'main' takes no parameters, or one 'string[]'.", { node, property: 'name', code: ErrorCode.TC_MAIN_INVALID_PARAMETERS });
        }
        if (!node.header?.returnType) return;
        const result = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.header.returnType));
        if (isErrorType(result)) return;
        const fits = result.kind === TypeKind.Void || (isIntegerType(result) && (result.kind === TypeKind.Int || result.kind === TypeKind.Uint));
        if (!fits) {
            accept('error', `'main' returns int, uint or void, not '${result.toString()}'.`, { node, property: 'name', code: ErrorCode.TC_MAIN_INVALID_RESULT_TYPE });
        }
    };

    /** An init is not static, has no type parameters of its own and returns no value (3.1.17). */
    checkInit = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        const header = node.method;
        if (!header?.names.includes('init') || !ast.isClassType(node.$container)) return;
        if (!node.isStatic && !header.isStatic && !header.isMut) {
            accept('error', "declare the initializer with 'mut fn init'", { node: header, code: ErrorCode.TC_CLASS_BAD_INIT });
        }
        const returnsValue = AstUtils.streamAllContents(node.body ?? node).some(n => ast.isReturnStatement(n) && !!n.expr &&
            !AstUtils.getContainerOfType(n.$container, m => ast.isLambdaExpression(m) || ast.isFunctionDeclaration(m) || ast.isDoExpression(m)));
        const problem = node.isStatic || header.isStatic ? 'is static'
            : (header.genericParameters?.length ?? 0) > 0 ? 'declares its own type parameters'
            : header.header?.returnType && header.header.returnType.$cstNode?.text !== 'void' ? 'declares a result type'
            : node.expr ? 'has an expression body'
            : returnsValue ? 'returns a value'
            : undefined;
        if (problem) {
            accept('error', `'init' ${problem}; an init initializes an instance and returns nothing.`, { node, code: ErrorCode.TC_CLASS_BAD_INIT });
        }
    };

    /** `init` runs only through `new` (3.1.17). */
    checkDirectInitCall = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        if (node.element?.$refText !== 'init' || !ast.isFunctionCall(node.$container) || node.$container.expr !== node) return;
        accept('error', "'init' is called only by 'new'.", { node, property: 'element', code: ErrorCode.TC_CLASS_DIRECT_INIT_CALL });
    };

    /** A declaration of several names marks all of them const or none (2.10.2). */
    checkMixedConst = (node: ast.VariablesDecls, accept: ValidationAcceptor): void => {
        const variables = node.variables ?? [];
        if (variables.length < 2 || variables.every(v => v.isConst) || variables.every(v => !v.isConst)) return;
        accept('error', 'Either every name of this declaration is const or none is.', { node, code: ErrorCode.TC_VARIABLE_MIXED_CONST });
    };


    /**
     * Check class attributes for nullable basic types.
     * Catches cases like: class C { let x: u32? }
     */
    checkClassAttributeDecl = (node: ast.ClassAttributeDecl, accept: ValidationAcceptor): void => {
        // Validate that attribute has either type or initializer (or both)
        if (!node.type && !node.initializer) {
            accept('error', `Class attribute '${node.name}' must have either a type annotation or an initializer`, {
                node: node,
                code: ErrorCode.TC_CLASS_ATTRIBUTE_MISSING_TYPE_OR_INITIALIZER
            });
            return;
        }

        // Get the final type of the attribute (from annotation or inferred from initializer)
        let finalType: TypeDescription;

        if (node.type) {
            finalType = this.typeProvider.getType(node.type);
        } else if (node.initializer) {
            if (this.checkUntypedField(node, accept)) return;
            finalType = this.typeProvider.getType(node.initializer);
            if (finalType.kind === TypeKind.Void) {
                accept('error', `'void' has no value - an attribute cannot hold it.`, { node: node.initializer, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
                return;
            }
            if (isErrorType(finalType)) {
                if (finalType.message === '__recursion_placeholder__' || isAlreadyReportedError(finalType)) return;
                accept('error', finalType.message, {
                    node: node.initializer,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
                return;
            }
        } else {
            return; // Should not reach here due to check above
        }

        // Resolve references to get the actual type
        finalType = this.typeUtils.resolveIfReference(finalType);

        // BNT (nullable basic types like int?) are now legal for class attributes.

        // Check if non-const attribute is assigned from a const expression
        // Only applies to reference types (not basic types which are copied by value)
        if (!node.isConst && node.initializer) {
            // only a const source that const-ness reaches into (see nonFlatConstSource)
            // without an annotation the field has its initializer's type, const included (3.1.17, 2.10.2.2)
            const constSource = this.readOnlySource(node.initializer, this.typeProvider.getType(node.type ?? node), 'store');
            if (constSource) {
                accept('error',
                    `Cannot assign ${constSource.description} to non-const attribute '${node.name}': ` +
                    `a field must not hold a reference that may be read-only, since it could later be read as mutable.${provenanceText(constSource)}`,
                    {
                        node: node.initializer,
                        code: ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE
                    }
                );
            }
        }

        // Only check type compatibility if there's both annotation AND initializer
        if (!node.type || !node.initializer) {
            return;
        }

        let expectedType = this.typeProvider.getType(node.type);
        let inferredType = this.typeProvider.getType(node.initializer);

        // Resolve type references
        expectedType = this.typeUtils.resolveIfReference(expectedType);
        inferredType = this.typeUtils.resolveIfReference(inferredType);

        // Check compatibility
        const compatResult = this.isTypeCompatible(inferredType, expectedType);
        if (!compatResult.success) {
            const errorCode = ErrorCode.TC_VARIABLE_TYPE_MISMATCH;
            const errorMsg = compatResult.message
                ? `Attribute '${node.name}' type mismatch: ${compatResult.message}`
                : `Attribute '${node.name}' type mismatch: Expected type '${expectedType.toString()}', but got '${inferredType.toString()}'`;
            accept('error', errorMsg, {
                node: node.initializer,
                property: 'initializer',
                code: errorCode
            });
        }
    }

    /**
     * 3.1.17: without an annotation a field has the type of its declaration initializer; an
     * initializer that gives no type (`null`, `[]`, or one that reads the field) needs the annotation.
     */
    private checkUntypedField(node: ast.ClassAttributeDecl, accept: ValidationAcceptor): boolean {
        if (node.type || !node.initializer) return false;
        const report = (message: string): boolean => {
            accept('error', message, { node, property: 'name', code: ErrorCode.TC_CLASS_ATTRIBUTE_MISSING_TYPE_OR_INITIALIZER });
            return true;
        };
        if (this.typeProvider.attributeReadsItself(node)) {
            return report(`Attribute '${node.name}' reads itself in its initializer, which gives it no type: write its type`);
        }
        const type = this.typeProvider.getType(node.initializer);
        if (isUntypedFieldError(type) || this.typeUtils.resolveDeepIfReference(type).kind === TypeKind.Null) {
            return report(`The initializer of attribute '${node.name}' does not give it a type: write its type`);
        }
        return false;
    }

    /**
     * Check iterator variables.
     * BNT (nullable basic types like int?) are now legal in iterator variables.
     */
    checkIteratorVar = (node: ast.IteratorVar, accept: ValidationAcceptor): void => {
        // BNT iterator variables are now allowed — no nullable basic type rejection needed.
    }

    /**
     * A bare name that is a type pattern is a written type (2.11.5, 2.9.17): a generic type
     * carries its arguments and an implementation is not a type.
     */
    checkVariablePattern = (node: ast.VariablePattern, accept: ValidationAcceptor): void => {
        const target = this.typeProvider.typePatternTarget(node);
        if (!ast.isTypeDeclaration(target)) return;
        if (ast.isImplementationType(target.definition)) {
            accept('error',
                `Implementation '${target.name}' is not a type: an implementation can only be adopted by a class with 'impl ${target.name}(...)'`,
                { node, code: ErrorCode.TC_IMPL_NOT_A_TYPE });
            return;
        }
        const expected = target.genericParameters?.length ?? 0;
        if (expected > 0) {
            accept('error',
                `Type '${target.name}' expects ${expected} generic argument(s), but got 0; write them out, e.g. '${target.name}<${target.genericParameters.map(g => g.name).join(', ')}>'`,
                { node, code: ErrorCode.TC_GENERIC_ARG_COUNT_MISMATCH });
        }
    }

    /** The source of a foreach has the iteration contract (2.10.7); `_` may discard either binding. */
    checkForEachIterator(node: ast.ForEachIterator, accept: ValidationAcceptor) {
        for (const binding of [node.valueVar, node.indexVar]) {
            if (!binding) continue;
            const iteratorType = this.typeProvider.getType(binding);
            if (!isErrorType(iteratorType) || isAlreadyReportedError(iteratorType)) continue;
            accept('error', iteratorType.message || 'Cannot infer iterator variable type', {
                node: binding,
                code: (iteratorType.cause as { code?: string } | undefined)?.code ?? ErrorCode.TC_EXPRESSION_TYPE_ERROR
            });
            return;
        }
    }

    checkForRangeIterator(node: ast.ForRangeIterator, accept: ValidationAcceptor) {
        // Validate that start, end, and step are all non-floating point integers
        let startType = this.typeProvider.getType(node.start);
        let endType = this.typeProvider.getType(node.end);
        let stepType = node.step ? this.typeProvider.getType(node.step) : undefined;

        // Resolve reference types (e.g., type aliases)
        startType = this.typeUtils.resolveIfReference(startType);
        endType = this.typeUtils.resolveIfReference(endType);
        if (stepType) stepType = this.typeUtils.resolveIfReference(stepType);

        // Skip validation if any type is already an error (will be reported elsewhere)
        const hasError = isErrorType(startType) || isErrorType(endType) || (stepType !== undefined && isErrorType(stepType));

        if (!hasError) {
            // Check start is integer
            if (!isIntegerType(startType) && startType.kind !== TypeKind.Never) {
                accept('error', `Range start must be a non-floating point integer, but got '${startType.toString()}'`, {
                    node: node.start,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }

            // Check end is integer
            if (!isIntegerType(endType) && endType.kind !== TypeKind.Never) {
                accept('error', `Range end must be a non-floating point integer, but got '${endType.toString()}'`, {
                    node: node.end,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }

            // Check step is integer (only if step is provided)
            if (stepType !== undefined) {
                if (!isIntegerType(stepType) && stepType.kind !== TypeKind.Never) {
                    accept('error', `Range step must be a non-floating point integer, but got '${stepType.toString()}'`, {
                        node: node.step!,
                        code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                    });
                }

            }
        }

        // The bounds and the iterator have one integer type: numbers never convert
        // implicitly (3.3.6); an unsuffixed literal adapts to it (its range is checked apart).
        if (!hasError) {
            const bounds = [node.start, node.end];
            const literal = (e: ast.Expression) => this.typeProvider.unsuffixedNumericLiteral(e) !== undefined;
            const fixed = node.iterType
                ? this.typeUtils.resolveIfReference(this.typeProvider.getType(node.iterType))
                : bounds.filter(b => !literal(b)).map(b => this.typeUtils.resolveIfReference(this.typeProvider.getType(b)))[0];
            if (fixed && isIntegerType(fixed)) {
                for (const bound of bounds) {
                    const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(bound));
                    if (!isIntegerType(type) || type.kind === fixed.kind) continue;
                    if (literal(bound)) continue;
                    accept('error', `Range bound type mismatch: '${type.toString()}' is not '${fixed.toString()}'; numbers never convert implicitly`, {
                        node: bound,
                        code: ErrorCode.TC_VARIABLE_TYPE_MISMATCH
                    });
                }
            }
        }

        // Validate iterator type annotation if specified
        if (node.iterType) {
            let iterType = this.typeProvider.getType(node.iterType);

            // Resolve reference types (e.g., type aliases)
            iterType = this.typeUtils.resolveIfReference(iterType);

            if (!isIntegerType(iterType) && !isErrorType(iterType) && iterType.kind !== TypeKind.Never) {
                accept('error', `Range iterator type must be a non-floating point integer, but got '${iterType.toString()}'`, {
                    node: node.iterType,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }
        }

        // Validate that the iterator variable type is properly inferred
        // If no explicit type is provided, it inherits from the start value
        const valueVarType = this.typeProvider.getType(node.valueVar);

        if (isErrorType(valueVarType)) {
            accept('error', valueVarType.message || 'Cannot infer iterator variable type', {
                node: node.valueVar,
                code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
            });
        }
    }

    checkUnionType = (node: ast.UnionType, accept: ValidationAcceptor): void => {
        // Inspect syntax even when inference simplifies A | A to A. Only a bound's
        // alternative list is permitted, not arbitrary unions in its stored payloads.
        let position: AstNode = node;
        while (ast.isUnionType(position.$container) || ast.isConstType(position.$container) ||
            ast.isNullableType(position.$container)) {
            position = position.$container;
        }
        if (ast.isGenericType(position.$container) && position.$container.constraint === position) return;
        const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(node));
        if (type.kind === TypeKind.StringEnum) return;
        accept('error', 'Arbitrary value unions are not permitted here; use alternatives in a generic bound. Only string unions are value types.',
            { node, keyword: '|', code: ErrorCode.TC_ARBITRARY_UNION });
    };

    checkTupleTypeContext = (node: ast.TupleType, accept: ValidationAcceptor): void => {
        let position: AstNode = node;
        while (ast.isConstType(position.$container)) position = position.$container;
        const parent = position.$container;
        if ((ast.isFunctionHeader(parent) || ast.isFunctionTypeHeader(parent) || ast.isBuiltinSymbolFn(parent)) &&
            parent.returnType === position) return;
        if (ast.isTypeDeclaration(parent) && parent.definition === position) return;
        const nested = ast.isTupleType(parent);
        accept('error', nested ? 'A tuple result cannot contain another tuple.'
            : 'A tuple type is only permitted as a function result; it cannot be stored or used as a type argument.',
            {node, code:nested ? ErrorCode.TC_TUPLE_NESTED : ErrorCode.TC_TUPLE_MISPLACED_TYPE});
    };

    /**
     * A name of a tuple type is a tuple type where it stands (2.3.2, 2.5.7): a function's
     * result, or the type another declaration names; nowhere else, and not inside a tuple.
     */
    checkTupleNameContext = (node: ast.ReferenceType, accept: ValidationAcceptor): void => {
        if (!ast.isTypeDeclaration(node.field?.ref)) return;
        let position: AstNode = node;
        while (ast.isConstType(position.$container)) position = position.$container;
        const parent = position.$container;
        if ((ast.isFunctionHeader(parent) || ast.isFunctionTypeHeader(parent) || ast.isBuiltinSymbolFn(parent)) &&
            parent.returnType === position) return;
        if (ast.isTypeDeclaration(parent) && parent.definition === position) return;
        if (!isTupleType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node)))) return;
        const nested = ast.isTupleType(parent);
        accept('error', nested ? `A tuple result cannot contain another tuple: '${node.field.$refText}' is a tuple type.`
            : `'${node.field.$refText}' is a tuple type: it is only permitted as a function result; it cannot be stored or used as a type argument.`,
            { node, code: nested ? ErrorCode.TC_TUPLE_NESTED : ErrorCode.TC_TUPLE_MISPLACED_TYPE });
    };

    /** A promise applies only to a non-nullable root, even through an alias. */
    checkFreshResult = (node: ast.FunctionHeader | ast.FunctionTypeHeader, accept: ValidationAcceptor): void => {
        if (!node.returnsNew || !node.returnType || ast.isTypeGuard(node.returnType) ||
            (ast.isConstType(node.returnType) && !node.returnType.baseType)) return;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.returnType));
        if (isErrorType(type) || type.kind === TypeKind.Any) return;
        if (isNullableType(type) || isTupleType(type) || !this.typeFactory.canQualify(type)) {
            accept('error', "'new' requires a non-nullable reference result", {
                node: node.returnType, code: ErrorCode.TC_FRESHNESS
            });
        }
    };

    /** Grouped rest parameters (2.5.2.1): one nonempty group, no defaults beside it; `main` takes none. */
    checkRestGroups = (node: ast.FunctionHeader, accept: ValidationAcceptor): void => {
        const groups = node.restGroups ?? [];
        if (groups.length === 0) return;
        groups.forEach((group, index) => {
            if (group.params.length === 0 || index > 0) {
                accept('error', index > 0 ? 'A function has one rest group.' : 'A rest group declares at least one parameter.',
                    { node: group, code: ErrorCode.TC_REST_SHAPE });
            }
            for (const param of group.params.filter(p => p.defaultValue)) {
                accept('error', 'A rest group component cannot have a default value.', { node: param, code: ErrorCode.TC_REST_DEFAULT });
            }
        });
        for (const param of node.args.filter(p => p.defaultValue)) {
            accept('error', 'A function with a rest group cannot have default values.', { node: param, code: ErrorCode.TC_REST_DEFAULT });
        }
        for (const param of groups.flatMap(g => g.params).filter(p => !p.type)) {
            accept('error', `Rest component '${param.name}' requires a written type.`, { node: param, property: 'name', code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER });
        }
        const seenNames = new Set(node.args.map(p => p.name));
        for (const param of groups.flatMap(g => g.params)) {
            if (seenNames.has(param.name)) {
                accept('error', `Duplicate parameter '${param.name}'.`, { node: param, property: 'name', code: ErrorCode.TC_DUPLICATE_FUNCTION_PARAMETER });
            }
            seenNames.add(param.name);
        }
        const owner = node.$container;
        const method = ast.isMethodHeader(owner) ? owner : undefined;
        const context = ast.isLambdaExpression(owner) ? 'a lambda'
            : ast.isFunctionType(owner) ? 'a function type'
            : ast.isFFIMethodHeader(owner) ? 'an extern function'
            : ast.isFunctionDeclaration(owner) && owner.fnType === 'cfn' ? 'a coroutine function'
            : method && method.isCoroutine ? 'a coroutine method'
            : method && method.names.includes('init') ? 'init'
            : method && !ast.isClassMethod(method.$container) && !ast.isImplementationMethodDecl(method.$container) ? 'an interface method'
            : undefined;
        if (context) {
            accept('error', `A rest group is not allowed in ${context}; only named regular functions and ordinary methods declare one.`,
                { node: groups[0], code: ErrorCode.TC_REST_CONTEXT });
        }
        if (ast.isFunctionDeclaration(owner) && owner.name === 'main' && ast.isModule(owner.$container)) {
            accept('error', "'main' takes no parameters, or one 'string[]'.", { node: groups[0], code: ErrorCode.TC_MAIN_INVALID_PARAMETERS });
        }
    };

    /** A rest declaration is not overloaded: no other declaration of its scope has its name (2.5.2.1). */
    checkRestOverload = (node: ast.FunctionDeclaration | ast.ClassMethod, accept: ValidationAcceptor): void => {
        const names = (n: AstNode): string[] => ast.isFunctionDeclaration(n) ? [n.name] : ast.isClassMethod(n) ? n.method?.names ?? [] : [];
        const header = (n: AstNode) => ast.isFunctionDeclaration(n) ? n.header : ast.isClassMethod(n) ? n.method?.header : undefined;
        const container: AstNode | undefined = node.$container;
        const siblings: AstNode[] = ast.isClassType(container) ? container.methods
            : ast.isModule(container) || ast.isNamespaceDecl(container) ? container.definitions
            : [];
        const own = names(node);
        const set = siblings.filter(n => (ast.isFunctionDeclaration(n) || ast.isClassMethod(n)) && names(n).some(name => own.includes(name)));
        if (set.length < 2 || set[0] === node || !set.some(n => (header(n)?.restGroups?.length ?? 0) > 0)) return;
        accept('error', `A declaration with a rest group cannot be overloaded: '${own.find(name => set.some(n => n !== node && names(n).includes(name)))}' is declared more than once.`,
            { node: node as AstNode, code: ErrorCode.TC_REST_OVERLOAD });
    };

    /** A call has no spread: its arguments are written one by one (2.5.2.1). */
    checkCallSpread = (node: ast.FunctionCall | ast.NewExpression | ast.ProcessStaticCall | ast.StringStaticCall, accept: ValidationAcceptor): void => {
        for (const spread of node.spreads ?? []) {
            accept('error', 'A call has no spread: write the arguments one by one.', { node: spread, code: ErrorCode.TC_REST_SPREAD });
        }
    };

    /** A rest declaration is only called; it is not a function value (2.5.2.1). */
    checkRestValue = (node: ast.QualifiedReference, accept: ValidationAcceptor): void => {
        const target = node.reference?.ref;
        if (!ast.isFunctionDeclaration(target) || (target.header?.restGroups?.length ?? 0) === 0) return;
        if (ast.isFunctionCall(node.$container) && node.$container.expr === node) return;
        accept('error', `'${target.name}' declares a rest group and cannot be used as a function value; call it, or wrap it in a function.`,
            { node, code: ErrorCode.TC_REST_CONTEXT });
    };

    /**
     * A call's tuple result is taken apart where it is made (2.5.7): it is not bound to one
     * name. A written tuple and a yield have their own rules, and an inbox gives its two
     * endpoints apart.
     */
    checkTupleBoundToOneName = (node: ast.VariableDeclSingle, accept: ValidationAcceptor): void => {
        const init = node.initializer;
        if (!init || ast.isTupleExpression(init) || ast.isYieldExpression(init) || ast.isInboxConstructionExpression(init)) return;
        // A name bound to a tuple is reported where it is bound; its uses are not reported again.
        if (ast.isQualifiedReference(init) && ast.isVariableDeclSingle(init.reference?.ref)) return;
        if (!isTupleType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(init)))) return;
        accept('error', "A tuple result is taken apart at once: write 'let (a, b) = …', not one name.",
            { node: init, code: ErrorCode.TC_TUPLE_NOT_DESTRUCTURED });
    };

    checkTupleValueContext = (node: ast.TupleExpression, accept: ValidationAcceptor): void => {
        if (ast.isTupleExpression(node.$container)) {
            accept('error', 'A tuple value cannot contain another tuple.', { node, code: ErrorCode.TC_TUPLE_NESTED });
            return;
        }
        if (ast.isVariableDeclTupleDestructuring(node.$container) && node.$container.initializer === node) {
            accept('error', 'A tuple value stands only where it is the function\'s result: destructure a call that returns it.',
                { node, code: ErrorCode.TC_TUPLE_MISPLACED_VALUE });
            return;
        }
        if (this.isTailPosition(node)) return;
        if (this.annotatesTuple(node.$container)) return;
        accept('error', 'A tuple value stands only as a function\'s result: after return or yield, as an expression body, or as a branch of one.',
            { node, code: ErrorCode.TC_TUPLE_MISPLACED_VALUE });
    };

    /**
     * A declaration whose written type is a tuple: the type is the error (tuple.misplaced-type),
     * and a written tuple value is not judged against it again.
     */
    private annotatesTuple(node: AstNode | undefined): boolean {
        const type = ast.isVariableDeclSingle(node) ? node.annotation : ast.isClassAttributeDecl(node) ? node.type : undefined;
        return !!type && isTupleType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(type)));
    }

    private isTailPosition(node: AstNode): boolean {
        const parent = node.$container;
        if (!parent) return false;
        if (ast.isYieldExpression(parent)) return true;
        if (ast.isReturnStatement(parent)) {
            const owner = AstUtils.getContainerOfType(parent.$container, n =>
                ast.isDoExpression(n) || ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isClassMethod(n) || ast.isImplementationMethodDecl(n));
            return owner !== undefined && (!ast.isDoExpression(owner) || this.isTailPosition(owner));
        }
        if (ast.isFunctionDeclaration(parent) || ast.isLambdaExpression(parent) || ast.isClassMethod(parent) || ast.isImplementationMethodDecl(parent)) {
            return parent.expr === node;
        }
        if (ast.isConditionalExpression(parent)) {
            return (parent.thens.includes(node as ast.Expression) || parent.elseExpr === node) && this.isTailPosition(parent);
        }
        if (ast.isMatchCaseExpression(parent)) return parent.body === node && this.isTailPosition(parent.$container);
        if (ast.isMatchExpression(parent)) return parent.defaultExpr === node && this.isTailPosition(parent);
        if (ast.isLetInExpression(parent)) return parent.expr === node && this.isTailPosition(parent);
        return false;
    }

    /** 2.5.6: a guard narrows, so its type is assignable to the type of the parameter it names. */
    checkGuardNarrows = (node: ast.TypeGuard, accept: ValidationAcceptor): void => {
        const param = node.param?.ref;
        if (!param || !node.type) return;
        const written = (param as { type?: ast.DataType }).type;
        const paramType = written ? this.typeProvider.getType(written) : this.typeProvider.getType(param);
        const guardType = this.typeProvider.getType(node.type);
        if (isErrorType(paramType) || isErrorType(guardType) || paramType.kind === TypeKind.Unset || paramType.kind === TypeKind.Any) return;
        // Each instance of generic code answers for its own types (2.6.5)
        if (containsGenericType(guardType) || containsGenericType(paramType)) return;
        if (this.typeUtils.isAssignable(guardType, paramType).success) return;
        accept('error',
            `A type guard narrows its parameter: '${guardType.toString()}' is not a type a '${paramType.toString()}' can hold.`,
            { node, property: 'type', code: ErrorCode.TC_GUARD_NOT_NARROWING });
    };

    checkConstType = (node: ast.ConstType, accept: ValidationAcceptor): void => {
        if (!node.baseType) {
            const owner = this.typeProvider.constResultOwner(node);
            if (!owner) {
                accept('error', `'-> const' alone needs a body to infer from; write the underlying result type, as in '-> const T'.`,
                    { node, code: ErrorCode.TC_INCOMPLETE_RESULT_TYPE });
                return;
            }
            // A returned value that has no type of its own (`[]`) is reported once, at the function
            const inferred = this.typeProvider.getType(node);
            if (!isErrorType(inferred)) return;
            const message = inferred.message ?? 'Type error';
            if (message.includes('placeholder')) return;
            const cause = inferred.cause as { code?: string; reportedByValidator?: boolean } | undefined;
            if (cause?.code && cause.reportedByValidator) {
                if (ast.isClassMethod(owner)) accept('error', message, { node: owner.method, property: 'names', code: cause.code });
                else if (ast.isFunctionDeclaration(owner)) accept('error', message, { node: owner, property: 'name', code: cause.code });
                else accept('error', message, { node: owner, code: cause.code });
                return;
            }
            if (isAlreadyReportedError(inferred)) return;
            if (owner.expr && this.errorReportedInside(inferred, owner.expr)) return;
            // Returned values with no common type: reported at the first one without it (2.5.1)
            const isCoroutine = ast.isFunctionDeclaration(owner) && owner.fnType === 'cfn';
            const offending = owner.body && this.firstValueWithoutCommonType(isCoroutine
                ? this.collectYieldExpressions(owner.body) : this.collectReturnStatements(owner.body));
            const code = ast.isClassMethod(owner) ? ErrorCode.TC_METHOD_RETURN_TYPE_INFERENCE_FAILED
                : isCoroutine ? ErrorCode.TC_COROUTINE_YIELD_TYPE_INFERENCE_FAILED : ErrorCode.TC_FUNCTION_RETURN_TYPE_INFERENCE_FAILED;
            accept('error', message, { node: offending ?? owner, code });
            return;
        }
        // Only type syntax on the path matters: a cast's operand may contain unrelated types.
        let position: AstNode = node;
        while (position.$container && !ast.isExpression(position.$container) &&
            !ast.isTypeInstancePattern(position.$container) && !ast.isTypeGuard(position.$container) &&
            !ast.isTypeDeclaration(position.$container) && !ast.isFunctionDeclaration(position.$container)) {
            position = position.$container;
        }
        const parent = position.$container;
        if (ast.isTypeInstancePattern(parent) || ast.isTypeGuard(parent) ||
            (ast.isInstanceCheckExpression(parent) && parent.destType === position) ||
            (ast.isTypeCastExpression(parent) && parent.castType === 'as?' && parent.destType === position)) {
            accept('error', "A runtime type test cannot contain 'const'; test the underlying shape and retain the value's permission.",
                { node, keyword: 'const', code: ErrorCode.TC_CONST_IN_TEST });
            return;
        }
        const base = this.typeFactory.qualifierBase(this.typeProvider.getType(node.baseType));
        if (isErrorType(base) || base.kind === TypeKind.Unset) return;
        // `const` is not written on a tuple type, directly or through an alias: an element may be const on its own (3.1.29).
        // Where no tuple may stand, the tuple's place is the one error (checkTupleTypeContext).
        if (isTupleType(this.typeUtils.resolveDeepIfReference(base))) {
            if (ast.isConstType(node.baseType)) return;
            let position: AstNode = node;
            while (ast.isConstType(position.$container)) position = position.$container;
            const parent = position.$container;
            const placed = ((ast.isFunctionHeader(parent) || ast.isFunctionTypeHeader(parent) || ast.isBuiltinSymbolFn(parent)) && parent.returnType === position) ||
                (ast.isTypeDeclaration(parent) && parent.definition === position);
            if (placed) {
                accept('error', `A tuple type is not const: write 'const' on an element that is a reference, as in '(int, const Point)'.`,
                    { node, code: ErrorCode.TC_TUPLE_MISPLACED_TYPE });
            }
            return;
        }
        const alreadyQualified = (type: TypeDescription, seen = new Set<TypeDescription>()): boolean => {
            const t = this.typeFactory.qualifierBase(type);
            if (seen.has(t)) return false;
            const next = new Set(seen).add(t);
            if (isConstType(t)) return true;
            if (isNullableType(t)) return alreadyQualified(t.baseType, next);
            const components = isTupleType(t) ? t.elementTypes : isUnionType(t) ? t.types : undefined;
            if (components) return components.some(e => alreadyQualified(e, next)) &&
                components.every(e => !this.typeFactory.canQualify(e) || alreadyQualified(e, next));
            return false;
        };
        if (alreadyQualified(base)) {
            accept('error', `Type '${base.toString()}' is already const; the written qualifier is redundant.`,
                { node, keyword: 'const', code: ErrorCode.TC_REDUNDANT_CONST });
        } else if (!this.typeFactory.canQualify(base)) {
            accept('error', `Cannot write 'const' on copied-value type '${base.toString()}'.`,
                { node, keyword: 'const', code: ErrorCode.TC_CONST_BASIC });
        }
    };

    checkNullableType = (node: ast.NullableType, accept: ValidationAcceptor): void => {
        if (node.isDouble) {
            accept('error', `Double-nullable type is not allowed: '??' makes an already nullable type nullable again.`,
                { node, code: ErrorCode.TC_NULLABLE_PRIMITIVE_TYPE });
            return;
        }
        let type = this.typeProvider.getType(node.baseType);
        // Resolve references, through alias chains, to see a type already nullable through an
        // alias (3.1.8): `type T = int?` makes `T?` redundant, and so does `type N = N?`.
        type = this.typeUtils.resolveDeepIfReference(type);

        // A nullable void is not a valid type in any context (3.1.8, 2.9.13.1).
        if (type.kind === TypeKind.Void) {
            accept('error', `'void?' is not a valid type: void has no value to make nullable.`, {
                node,
                code: ErrorCode.TC_NULLABLE_VOID
            });
            return;
        }

        // TCE170: Reject double-nullable (T??), `type N = N?` included: N is nullable by its own definition.
        if (isNullableType(type)) {
            accept('error', `Double-nullable type is not allowed. Type '${type.toString()}' is already nullable.`, {
                node: node,
                code: ErrorCode.TC_NULLABLE_PRIMITIVE_TYPE
            });
            return;
        }
    }

    checkReferenceType = (node: ast.ReferenceType, accept: ValidationAcceptor): void => {
        // Get the referenced entity
        const ref = node.field?.ref;
        if (!ref) {
            return; // Unresolved reference, will be reported elsewhere
        }

        // Check if the reference points to a value instead of a type
        // Values include: VariableDeclaration, FunctionParameter, ClassAttributeDecl, IteratorVar,
        // VariablePattern and FunctionDeclaration
        const isVariable =
            ast.isVariableDeclaration(ref) ||
            ast.isFunctionParameter(ref) ||
            ast.isClassAttributeDecl(ref) ||
            ast.isIteratorVar(ref) ||
            ast.isVariablePattern(ref);
        const isFunction = ast.isFunctionDeclaration(ref);

        if (isVariable || isFunction) {
            const errorCode = ErrorCode.TC_VARIABLE_USED_AS_TYPE;
            const variableKind = ast.isVariableDeclaration(ref) ? 'variable' :
                                ast.isFunctionParameter(ref) ? 'parameter' :
                                ast.isClassAttributeDecl(ref) ? 'attribute' :
                                ast.isIteratorVar(ref) ? 'iterator variable' :
                                isFunction ? 'function' :
                                'pattern variable';
            accept('error',
                `Cannot use ${variableKind} '${this.getReferenceName(ref)}' as a type. Type annotations must reference type declarations, not ${isFunction ? 'functions' : 'variables'}.`,
                {
                    node,
                    property: 'field',
                    code: errorCode
                }
            );
            return;
        }

        // Continue with existing generic argument validation
        if (!ast.isTypeDeclaration(ref)) {
            return; // Not a type declaration, skip generic validation
        }

        // Get the generic parameters from the type declaration
        const expectedGenericCount = ref.genericParameters?.length ?? 0;

        // Get the generic arguments provided in the reference
        const providedGenericArgs = node.genericArgs ?? [];
        const providedGenericCount = providedGenericArgs.length;

        // Rule 1: If the type is non-generic (0 expected params), it should not receive generic arguments
        if (expectedGenericCount === 0 && providedGenericCount > 0) {
            const errorCode = ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS;
            accept('error',
                `Type '${ref.name}' does not accept generic arguments`,
                {
                    node,
                    code: errorCode
                }
            );
            return;
        }

        // Rule 2: a generic type NAME is not a type hint — written as a hint (annotation,
        // parameter, return type, field, array element, generic argument) it carries all of
        // its arguments. A bare `Box` binding would read every member as an unbound `T`.
        // The name alone stays legal where the arguments come from elsewhere: `new Box(1)`
        // infers them, `class Getter` names a supertype, and the `Result` in `Result.Ok` is
        // only a path. A type written after `is`, `as` or `as?` is a type like any other and
        // carries its arguments (2.3.4).
        if (providedGenericCount === 0 && expectedGenericCount > 0 && !this.isBareGenericNameAllowed(node)) {
            accept('error',
                `Type '${ref.name}' expects ${expectedGenericCount} generic argument(s), but got 0; write them out, e.g. '${ref.name}<${ref.genericParameters.map(g => g.name).join(', ')}>'`,
                { node, code: ErrorCode.TC_GENERIC_ARG_COUNT_MISMATCH }
            );
            return;
        }

        // Rule 3: If generic arguments are provided, the count must match exactly
        if (providedGenericCount > 0 && providedGenericCount !== expectedGenericCount) {
            const errorCode = ErrorCode.TC_GENERIC_ARG_COUNT_MISMATCH;
            accept('error',
                `Type '${ref.name}' expects ${expectedGenericCount} generic argument(s), but got ${providedGenericCount}`,
                {
                    node,
                    code: errorCode
                }
            );
            return;
        }

        // Rule 4: a type's bounds are checked wherever the type is used (2.3.4, 2.6.2).
        if (providedGenericCount > 0) {
            this.checkTypeArgumentBounds(ref, providedGenericArgs, accept);
        }
    }

    /**
     * Each type argument written for a generic type satisfies its parameter's bound, with
     * the other arguments substituted into bounds that name them.
     */
    private checkTypeArgumentBounds(decl: ast.TypeDeclaration, args: readonly ast.DataType[], accept: ValidationAcceptor): void {
        const params = decl.genericParameters ?? [];
        const substitutions = new Map<string, TypeDescription>();
        params.forEach((param, i) => substitutions.set(param.name, this.typeProvider.getType(args[i])));
        if (decl.definition) {
            const voidParam = this.typeUtils.findNullableVoidSubstitution([this.typeProvider.getType(decl.definition)], substitutions);
            if (voidParam) {
                const index = params.findIndex(p => p.name === voidParam);
                accept('error', `Type argument 'void' for '${voidParam}' of '${decl.name}' makes it contain 'void?'; a nullable void is not a valid type`, {
                    node: args[index] ?? args[0],
                    code: ErrorCode.TC_NULLABLE_VOID
                });
            }
        }
        params.forEach((param, i) => {
            if (!param.constraint) return;
            const argument = substitutions.get(param.name)!;
            if (isErrorType(this.typeUtils.resolveIfReference(argument))) return;
            const bound = this.typeUtils.substituteGenerics(this.typeProvider.getType(param.constraint), substitutions);
            const check = this.typeUtils.validateGenericConstraint(argument, bound);
            if (!check.success) {
                accept('error', `Type argument '${argument.toString()}' for '${param.name}' of '${decl.name}' does not satisfy its bound: ${check.message ?? bound.toString()}`, {
                    node: args[i],
                    code: ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED
                });
            }
        });
    }

    /** Positions where a generic type may be named without its arguments (see Rule 2). */
    private isBareGenericNameAllowed(node: ast.ReferenceType): boolean {
        const container = node.$container;
        if (ast.isReferenceType(container) && node.$containerProperty === 'parent') return true;
        if (ast.isNewExpression(container)) return true;
        if ((ast.isClassType(container) || ast.isInterfaceType(container) || ast.isImplementationType(container)) &&
            node.$containerProperty === 'superTypes') {
            return true;
        }
        return false;
    }

    /**
     * The definition a type declaration finally stands for after following its alias
     * chain, or undefined when the chain loops.
     */
    private finalDefinition(decl: ast.TypeDeclaration): ast.DataType | undefined {
        const visited = new Set<ast.TypeDeclaration>([decl]);
        let definition = decl.definition;
        let target = aliasTarget(definition);
        while (target) {
            if (visited.has(target)) return undefined;
            visited.add(target);
            definition = target.definition;
            target = aliasTarget(definition);
        }
        return definition;
    }

    /**
     * A declaration whose definition comes back to its own name through other names
     * names no type: `type Loop = Loop`, `type L1 = L2` with `type L2 = L1`. Only plain
     * references are followed; a cycle through a field, nullable, array or generic
     * argument is a different rule.
     */
    checkTypeAliasCycle = (node: ast.TypeDeclaration, accept: ValidationAcceptor): void => {
        if (!isOnAliasCycle(node)) return;
        accept('error',
            `Type '${node.name}' is defined only in terms of itself; its definition comes back to its own name.`,
            { node, property: 'name', code: ErrorCode.TC_TYPE_ALIAS_CYCLE }
        );
    }

    /**
     * A type may not hold itself flat (2.3.3): a struct field, a variant all of whose
     * constructors hold it, an alias, or a generic instance whose arguments are held,
     * leading back to the declaration with no nullable, array, class, interface,
     * function, channel, coroutine, process or opaque type in between. Each declaration
     * on such a cycle is reported; declarations on an alias cycle are left to
     * type.alias-cycle.
     */
    checkTypeInfinite = (node: ast.TypeDeclaration, accept: ValidationAcceptor): void => {
        if (isOnAliasCycle(node)) return;
        if (!flatHolds(node).get(node)?.has(node) && this.hasFirstValue(node)) return;
        accept('error',
            `Type '${node.name}' holds itself flat: its definition leads back to '${node.name}' with no nullable, array or class in between, so no value of it can be built.`,
            { node, property: 'name', code: ErrorCode.TC_TYPE_INFINITE }
        );
    }

    /**
     * Whether a first value of the declared type can be built (2.3.3), judged on the
     * instances its definition names: a struct needs every field, a variant one constructor
     * with every payload, and an instance being built already (`Rotate<R, R>` inside itself)
     * is no first value. Nullable, array, class and the other kinds break the chain. The
     * summary below decides the growing instances this walk cannot finish.
     */
    private hasFirstValue(decl: ast.TypeDeclaration): boolean {
        const building = new Set<string>();
        const built = new Set<string>();
        let budget = 256;
        const visit = (type: TypeDescription): boolean => {
            if (budget-- <= 0) return true;
            if (isReferenceType(type)) {
                const key = type.toString();
                if (built.has(key)) return true;
                if (building.has(key)) return false;
                building.add(key);
                const result = visit(this.typeProvider.resolveReference(type));
                building.delete(key);
                if (result) built.add(key);
                return result;
            }
            if (isConstType(type)) return visit(type.baseType);
            if (isStructType(type)) return type.fields.every(f => visit(f.type));
            if (isTupleType(type)) return type.elementTypes.every(t => visit(t));
            if (isJoinType(type)) return type.types.every(t => visit(t));
            if (isVariantType(type)) return type.constructors.length === 0 || type.constructors.some(c => c.parameters.every(p => visit(p.type)));
            return true;
        };
        return visit(this.typeProvider.getType(decl));
    }

    /**
     * The name of a class or an interface starts with an uppercase letter, aliases
     * included: `type counterAlias = Counter` is an error when `Counter` is a class.
     */
    checkTypeLowercaseName = (node: ast.TypeDeclaration, accept: ValidationAcceptor): void => {
        if (!node.name || /^\p{Lu}/u.test(node.name)) return;
        const definition = this.finalDefinition(node);
        const kind = ast.isClassType(definition) ? 'class' : ast.isInterfaceType(definition) ? 'interface' : undefined;
        if (!kind) return;
        accept('error',
            `The name of ${kind === 'class' ? 'a class' : 'an interface'} must start with an uppercase letter: '${node.name}'.`,
            { node, property: 'name', code: ErrorCode.TC_TYPE_LOWERCASE_NAME }
        );
    }

    /**
     * An import alias names the imported type too: `from m import Counter as counter`
     * is an error when `Counter` is a class or an interface.
     */
    checkImportAliasLowercaseName = (node: ast.SubModule, accept: ValidationAcceptor): void => {
        if (!node.alias || /^\p{Lu}/u.test(node.alias)) return;
        const target = node.reference?.ref;
        if (!ast.isTypeDeclaration(target)) return;
        const definition = this.finalDefinition(target);
        const kind = ast.isClassType(definition) ? 'class' : ast.isInterfaceType(definition) ? 'interface' : undefined;
        if (!kind) return;
        accept('error',
            `The name of ${kind === 'class' ? 'a class' : 'an interface'} must start with an uppercase letter: '${node.alias}'.`,
            { node, property: 'alias', code: ErrorCode.TC_TYPE_LOWERCASE_NAME }
        );
    }

    /**
     * A namespace or extern declaration is a qualifier, not a value: it may only stand
     * before a `.` (`math.abs`, `io.puts`, `math.trig.deg`). Anywhere else (`let n = math`,
     * `let t = math.trig`, an argument) it is an error.
     */
    checkNamespaceNotAValue = (node: ast.QualifiedReference | ast.MemberAccess, accept: ValidationAcceptor): void => {
        const ref = ast.isQualifiedReference(node) ? node.reference?.ref : node.element?.ref;
        if (!ref || !(ast.isNamespaceDecl(ref) || ast.isExternFFIDecl(ref))) {
            return;
        }
        if (ast.isMemberAccess(node.$container) && node.$containerProperty === 'expr') {
            return;
        }
        const kind = ast.isNamespaceDecl(ref) ? 'Namespace' : 'Extern declaration';
        accept('error',
            `${kind} '${ref.name}' is not a value; it may only appear before a '.', as in '${node.$cstNode?.text ?? ref.name}.member'.`,
            { node, code: ErrorCode.TC_NAMESPACE_NOT_A_VALUE }
        );
    }

    /** A function of a namespace named through its path follows the rules of a plain function name (2.5.5). */
    checkMemberAccessGenerics = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const ref = node.element?.ref;
        if (!ast.isFunctionDeclaration(ref)) return;
        const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(ref));
        if (isFunctionType(type)) this.checkFunctionValueGenerics(node, ref.name, type, accept);
    }

    /**
     * A generic function used as a value names its type arguments (generic.cannot-infer,
     * 2.5.5); a call and an argument of a call infer them. A function that is not generic and
     * is given type arguments is reported where it is typed (type.not-generic).
     */
    private checkFunctionValueGenerics(node: ast.QualifiedReference | ast.MemberAccess, name: string, type: FunctionTypeDescription, accept: ValidationAcceptor): void {
        const genericParams = type.genericParameters || [];
        const provided = node.genericArgs?.length ?? 0;
        if (genericParams.length > 0 && provided === 0 && !ast.isFunctionCall(node.$container)) {
            accept('error',
                `Generic function requires ${genericParams.length} generic argument(s). Example: ${name}<${genericParams.map(p => p.name).join(', ')}>`,
                { node, code: ErrorCode.TC_GENERIC_CANNOT_INFER });
        }
    }

    checkQualifiedReferenceGenerics(node: ast.QualifiedReference, accept: ValidationAcceptor) {
        // Only validate if the reference is resolved
        const ref = node.reference?.ref;
        if (!ref) {
            return; // Unresolved reference - will be reported elsewhere
        }

        // class.instantiated-static (3.1.17): a generic class's static members are
        // qualified by the bare class name. The member still resolves (see the type provider).
        if (ast.isTypeDeclaration(ref) && this.typeProvider.isInstantiatedStaticQualifier(node)) {
            const member = ast.isMemberAccess(node.$container) ? node.$container.element?.$refText : undefined;
            const access = member ? `${ref.name}.${member}` : `${ref.name}.member`;
            accept('error',
                `Static members of generic class '${ref.name}' are qualified by the class name alone: write '${access}', without type arguments.`,
                { node, code: ErrorCode.TC_CLASS_INSTANTIATED_STATIC }
            );
            return;
        }

        // Get the type of the referenced entity
        const refType = this.typeProvider.getType(ref);

        // Resolve reference types to get the actual type
        const resolvedType = this.typeUtils.resolveIfReference(refType);

        // Get the provided generic arguments
        const providedGenericArgs = node.genericArgs ?? [];
        const providedGenericCount = providedGenericArgs.length;

        // Only function types can have generic instantiation in QualifiedReference
        // (Type declarations use ReferenceType for generic instantiation)
        if (isFunctionType(resolvedType)) {
            this.checkFunctionValueGenerics(node, ast.isFunctionDeclaration(ref) ? ref.name : 'function', resolvedType, accept);
        }
        // For non-function types, having generic args on QualifiedReference is an error,
        // except a generic variant named with its arguments before a constructor: `Opt<string>.Some`.
        else if (providedGenericCount > 0 && !this.typeProvider.isInstantiatedVariantQualifier(node)) {
            const errorCode = ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS;
            accept('error',
                `Cannot apply generic arguments to non-generic entity '${resolvedType.toString()}'`,
                {
                    node,
                    code: errorCode
                }
            );
        }
    }

    checkType = (node: ast.DataType, accept: ValidationAcceptor): void => {
        // A bare `-> const` result is checked with its function (checkConstType)
        if (ast.isConstType(node) && !node.baseType) return;

        // Get the type of the declaration, which will trigger substitution if it's generic
        const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(node));

        // Additionally, recursively check for errors in the type structure
        // This catches errors in nested types
        this.checkTypeForErrors(type, node, accept);
    }

    /**
     * Recursively check a type and its nested types for errors.
     * This is used to validate type declarations and catch errors deep in the type structure.
     */
    private checkTypeForErrors(type: TypeDescription, node: AstNode, accept: ValidationAcceptor): void {
        // Check if the type itself is an error
        if (isErrorType(type)) {
            const message = type.message;

            // Skip internal error types
            if (message === '__recursion_placeholder__' ||
                message === '__contextual_placeholder__' ||
                message?.includes('placeholder')) {
                return;
            }
            if (isAlreadyReportedError(type)) return;
            // a type written inside this one is checked, and reported, where it is written
            const origin = type.node;
            if (origin && origin !== node && ast.isDataType(origin) && AstUtils.hasContainerOfType(origin, n => n === node)) return;

            accept('error', message || 'Type error', {
                node,
                code: (type.cause as { code?: string } | undefined)?.code ?? ErrorCode.TC_EXPRESSION_TYPE_ERROR
            });
            return;
        }

        // Check the errors field
        if (type.errors && type.errors.length > 0) {
            for (const errorMsg of type.errors) {
                accept('error', errorMsg, {
                    node,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }
        }

        // Recursively check nested types
        if (isArrayType(type)) {
            this.checkTypeForErrors(type.elementType, node, accept);
        } else if (isNullableType(type) || isConstType(type)) {
            this.checkTypeForErrors(type.baseType, node, accept);
        } else if (isUnionType(type)) {
            for (const t of type.types) {
                this.checkTypeForErrors(t, node, accept);
            }
        } else if (isJoinType(type)) {
            for (const t of type.types) {
                this.checkTypeForErrors(t, node, accept);
            }
        } else if (isTupleType(type)) {
            for (const t of type.elementTypes) {
                this.checkTypeForErrors(t, node, accept);
            }
        } else if (isStructType(type)) {
            for (const field of type.fields) {
                this.checkTypeForErrors(field.type, node, accept);
            }
        } else if (isReferenceType(type) && type.genericArgs.length > 0) {
            for (const arg of type.genericArgs) {
                this.checkTypeForErrors(arg, node, accept);
            }
        }
    }

    // ========================================================================
    // Default Parameter Validations
    // ========================================================================

    /**
     * Check that parameters with default values come after all required parameters.
     */
    checkDefaultParameterOrdering = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        const params = node.header?.args ?? [];
        this.validateDefaultParamOrdering(params, accept);
    }

    /**
     * Same check for class methods.
     */
    checkClassMethodDefaultParams = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        const params = node.method?.header?.args ?? [];
        // A setter's final parameter is the assigned value, outside the index list (2.9.14).
        const setter = node.method?.names.some(n => n === '[]=' || n === '[-]=');
        this.validateDefaultParamOrdering(setter ? params.slice(0, -1) : params, accept);
        this.validateDefaultParamTypes(params, accept);
    }

    private validateDefaultParamOrdering(params: ast.FunctionParameter[], accept: ValidationAcceptor): void {
        let seenDefault = false;
        for (const param of params) {
            if (param.defaultValue) {
                seenDefault = true;
            } else if (seenDefault) {
                accept('error',
                    `Required parameter '${param.name}' cannot appear after a parameter with a default value.`,
                    {
                        node: param,
                        property: 'name',
                        code: ErrorCode.TC_DEFAULT_PARAM_BEFORE_REQUIRED
                    }
                );
            }
        }
    }

    /**
     * Check that default expressions have types assignable to their declared parameter types.
     */
    checkDefaultParameterTypes = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        const params = node.header?.args ?? [];
        this.validateDefaultParamTypes(params, accept);
    }

    private validateDefaultParamTypes(params: ast.FunctionParameter[], accept: ValidationAcceptor): void {
        for (const param of params) {
            if (param.defaultValue && param.type) {
                const paramType = this.typeProvider.getType(param.type);
                const defaultType = this.typeProvider.getType(param.defaultValue);

                const result = this.isTypeCompatible(defaultType, paramType);
                if (!result.success) {
                    accept('error',
                        `Default value type mismatch: Parameter '${param.name}' has type '${paramType.toString()}', but default value has type '${defaultType.toString()}'`,
                        {
                            node: param.defaultValue,
                            code: ErrorCode.TC_DEFAULT_PARAM_TYPE_MISMATCH
                        }
                    );
                }
            }
        }
    }

    /**
     * Check that default parameter expressions do not reference other function parameters
     * or local variables. Default expressions are expanded at the call site, so they cannot
     * access the declaring function's scope. Only literals and module-level declarations are safe.
     */
    checkDefaultExpressionScope = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        const params = node.header?.args ?? [];
        this.validateDefaultExpressionScope(params, accept);
    }

    /**
     * Same check for class methods.
     */
    checkClassMethodDefaultExpressionScope = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        const params = node.method?.header?.args ?? [];
        this.validateDefaultExpressionScope(params, accept);
    }

    /**
     * Default parameter validations for impl block methods.
     * Checks ordering (TCE025) and type compatibility (TCE026).
     */
    checkImplMethodDefaultParams = (node: ast.ImplementationMethodDecl, accept: ValidationAcceptor): void => {
        const params = node.method?.header?.args ?? [];
        this.validateDefaultParamOrdering(params, accept);
        this.validateDefaultParamTypes(params, accept);
    }

    /**
     * Default expression scope validation for impl block methods (TCE027).
     */
    checkImplMethodDefaultExpressionScope = (node: ast.ImplementationMethodDecl, accept: ValidationAcceptor): void => {
        const params = node.method?.header?.args ?? [];
        this.validateDefaultExpressionScope(params, accept);
    }

    private validateDefaultExpressionScope(params: ast.FunctionParameter[], accept: ValidationAcceptor): void {
        for (const param of params) {
            if (!param.defaultValue) continue;

            // Walk the default expression node itself AND all its descendants
            // streamAllContents only yields descendants, so we also need to check the root node
            const nodesToCheck = [param.defaultValue, ...AstUtils.streamAllContents(param.defaultValue)];
            for (const child of nodesToCheck) {
                if (ast.isQualifiedReference(child)) {
                    const ref = child.reference?.ref;
                    if (!ref) continue;

                    // A parameter of this function or of an enclosing one exists only during a call;
                    // a lambda's own parameters inside the default do not count (2.5.3)
                    if (ast.isFunctionParameter(ref) && !AstUtils.hasContainerOfType(ref, n => n === param.defaultValue)) {
                        accept('error',
                            `Default value for '${param.name}' cannot reference parameter '${ref.name}'. Default expressions are evaluated at the call site and cannot access other parameters.`,
                            {
                                node: child,
                                code: ErrorCode.TC_DEFAULT_PARAM_REFERENCES_LOCAL
                            }
                        );
                    }

                    // Reject references to local variables (VariableDeclaration inside a function body)
                    if (ast.isVariableDeclaration(ref) || ast.isVariableDeclSingle(ref)) {
                        // Check if the variable is local (inside a function/method body, not module-level)
                        const containingFn = AstUtils.getContainerOfType(ref, ast.isFunctionDeclaration);
                        const containingMethod = AstUtils.getContainerOfType(ref, ast.isClassMethod);
                        const containingImpl = AstUtils.getContainerOfType(ref, ast.isImplementationMethodDecl);
                        if (containingFn || containingMethod || containingImpl) {
                            const varName = ast.isVariableDeclSingle(ref) ? ref.name : '(variable)';
                            accept('error',
                                `Default value for '${param.name}' cannot reference local variable '${varName}'. Default expressions are evaluated at the call site and cannot access local scope.`,
                                {
                                    node: child,
                                    code: ErrorCode.TC_DEFAULT_PARAM_REFERENCES_LOCAL
                                }
                            );
                        }
                    }
                }

                // Reject 'this' expressions
                if (ast.isThisExpression(child)) {
                    accept('error',
                        `Default value for '${param.name}' cannot reference 'this'. Default expressions are evaluated at the call site.`,
                        {
                            node: child,
                            code: ErrorCode.TC_DEFAULT_PARAM_REFERENCES_LOCAL
                        }
                    );
                }
            }
        }
    }

    /** `throw` takes a string message (TCE013); the expression itself stays of type never. */
    checkThrowMessage = (node: ast.ThrowExpression, accept: ValidationAcceptor): void => {
        if (!node.expr) return;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.expr));
        if (isErrorType(type) || isNeverType(type) || type.kind === TypeKind.Any || type.kind === TypeKind.Unset) return;
        const isStringLike = type.kind === TypeKind.String || type.kind === TypeKind.StringLiteral ||
            type.kind === TypeKind.StringEnum;
        if (!isStringLike) {
            accept('error', `'throw' requires a string message, but got '${type.toString()}'`,
                { node: node.expr, code: ErrorCode.TC_THROW_REQUIRES_STRING });
        }
    }

    /**
     * A method is called, not taken (2.9.13): `s.length` or `b.get` without the call is an
     * error. Builtin methods, class, impl and prototype methods, and interface methods alike.
     */
    checkMethodAsValue = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const target = node.element?.ref;
        if (!target) return;
        if (ast.isFunctionCall(node.$container) && node.$container.expr === node) return;
        if (ast.isChannelBuilderExpression(node.$container) && node.$container.target === node) return;
        const name = node.element.$refText;
        if (ast.isBuiltinSymbolFn(target)) {
            accept('error', `'${name}' is a builtin method, not a value - call it: '${name}()'`,
                { node, property: 'element', code: ErrorCode.TC_BUILTIN_METHOD_AS_VALUE });
            return;
        }
        if (ast.isClassMethod(target) || ast.isMethodHeader(target) || this.unionBoundMethod(node, name)) {
            const receiver = node.expr?.$cstNode?.text ?? '';
            accept('error', `'${name}' is a method, not a value - call it, '${receiver}.${name}(…)', or wrap the call in a lambda`,
                { node, property: 'element', code: ErrorCode.TC_BUILTIN_METHOD_AS_VALUE });
        }
    }

    /**
     * Through a type parameter bounded by a union, a member that is a method in any
     * alternative is a method (2.9.13): the alternatives are called the same way, so the
     * member has no value in any of them.
     */
    private unionBoundMethod(node: ast.MemberAccess, name: string): boolean {
        if (!node.expr) return false;
        let receiver = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (isNullableType(receiver)) receiver = this.typeUtils.resolveIfReference(receiver.baseType);
        if (!isGenericType(receiver) || !receiver.constraint) return false;
        const bound = this.typeUtils.resolveIfReference(receiver.constraint);
        if (!isUnionType(bound)) return false;
        return bound.types.some(alternative => {
            const type = this.typeUtils.resolveIfReference(alternative);
            if (isClassType(type)) return type.methods.some(m => m.names.includes(name)) ||
                this.typeUtils.collectImplMethods(type).some(m => m.names.includes(name));
            return isInterfaceType(type) && this.typeUtils.collectAllInterfaceMethods(type).some(m => m.names.includes(name));
        });
    }

    /**
     * Operator method headers (2.9.13), in classes, implementations, prototypes and interfaces:
     * arity per operator, the result type of comparison, `#`, `++`/`--` and the index setters,
     * `uint` indices for the reverse index operators, and defaults only on the indices of `[]`
     * and `[]=` after the first (2.5.3).
     */
    checkOperatorSignature = (node: ast.MethodHeader, accept: ValidationAcceptor): void => {
        const header = node.header;
        if (!header) return;
        const owner = ast.isClassMethod(node.$container) ? node.$container : undefined;
        const params = header.args ?? [];
        // a rest group takes at least one more index (2.5.2.1)
        const count = params.length + ((header as { restGroups?: unknown[] }).restGroups?.length ?? 0);
        const declaredResult = (): TypeDescription | undefined => {
            if (!header.returnType && !owner) return this.typeFactory.createVoidType(node);
            const type = header.returnType ? this.typeProvider.getType(header.returnType) : this.typeProvider.getType(owner!);
            const ret = header.returnType ? type : (isFunctionType(type) ? type.returnType : undefined);
            return !ret || isErrorType(ret) ? undefined : ret;
        };
        node.names.forEach((op, index) => {
            const at: DiagnosticInfo<AstNode> = { node, property: 'names', index, code: ErrorCode.TC_OPERATOR_INVALID_SIGNATURE };
            const atResult: DiagnosticInfo<AstNode> = header.returnType
                ? { node: header.returnType, code: ErrorCode.TC_OPERATOR_INVALID_SIGNATURE }
                : at;
            const fail = (message: string, where: DiagnosticInfo<AstNode> = at) =>
                accept('error', `operator '${op}' ${message}`, where);

            if (BINARY_ONLY_OPERATORS.has(op)) {
                if (count !== 1) return fail(`takes exactly one operand, found ${count}`);
            } else if (op === '+' || op === '-') {
                if (count > 1) return fail(`takes one operand (binary) or none (unary), found ${count}`);
            } else if (UNARY_OPERATORS.has(op)) {
                if (count !== 0) return fail(`takes no operand, found ${count}`);
            } else if (op === '[]') {
                if (count < 1) return fail(`takes at least one index`);
            } else if (op === '[]=') {
                if (count < 2) return fail(`takes at least one index followed by the assigned value, found ${count} parameter${count === 1 ? '' : 's'}`);
            } else if (op === '[-]') {
                if (count !== 1) return fail(`takes exactly one 'uint' distance, found ${count} parameters`);
            } else if (op === '[-]=') {
                if (count !== 2) return fail(`takes a 'uint' distance and the assigned value, found ${count} parameter${count === 1 ? '' : 's'}`);
            } else {
                return;
            }

            const indexed = op === '[]' || op === '[]=';
            const defaulted = params.findIndex((p, i) => p.defaultValue !== undefined &&
                (!indexed || i === 0 || (op === '[]=' && i === count - 1)));
            if (defaulted >= 0) {
                const what = indexed ? (defaulted === 0 ? 'its first index' : 'its assigned value') : 'its operands';
                return fail(`takes no default for ${what}`, { node: params[defaulted], property: 'defaultValue', code: ErrorCode.TC_OPERATOR_INVALID_SIGNATURE });
            }

            if (op === '[-]' || op === '[-]=') {
                const distance = params[0];
                const type = distance?.type ? this.typeUtils.resolveIfReference(this.typeProvider.getType(distance.type)) : undefined;
                if (distance?.type && type && !isErrorType(type) && type.kind !== TypeKind.Uint) {
                    accept('error', `operator '${op}' takes a 'uint' distance, not '${type.toString()}'`,
                        { node: distance.type, code: ErrorCode.TC_OPERATOR_INVALID_SIGNATURE });
                }
            }

            const declared = declaredResult();
            if (!declared) return;
            const r = this.typeUtils.resolveIfReference(declared);
            if (COMPARISON_OPERATORS.has(op) && r.kind !== TypeKind.Bool) {
                fail(`returns bool, not '${declared.toString()}'`, atResult);
            } else if (op === '#' && r.kind !== TypeKind.String) {
                fail(`returns string, not '${declared.toString()}'`, atResult);
            } else if ((op === '[]=' || op === '[-]=') && r.kind !== TypeKind.Void) {
                fail(`returns void, not '${declared.toString()}'`, atResult);
            } else if (op === '++' || op === '--') {
                const declaring = this.operatorDeclaringType(node);
                // the operand type itself: a const view of it is not the operand type
                const operand = declared;
                const fits = !isConstType(operand) && (isSelfType(operand) ||
                    (declaring !== undefined && isReferenceType(operand) && operand.declaration === declaring &&
                        declaring.genericParameters.every((g, i) => {
                            const arg = operand.genericArgs[i];
                            return arg !== undefined && isGenericType(arg) && arg.name === g.name;
                        })));
                if (!fits) {
                    fail(`returns the type it is declared on, '${declaring?.name ?? 'Self'}', not '${declared.toString()}'`, atResult);
                }
            }
        });
    }

    /**
     * The named type an operator method belongs to: a class's type declaration or a
     * prototype's target. An impl's methods belong to whichever class takes the bundle,
     * so only `Self` names it there.
     */
    private operatorDeclaringType(header: ast.MethodHeader): ast.TypeDeclaration | undefined {
        if (ast.isInterfaceType(header.$container)) {
            return ast.isTypeDeclaration(header.$container.$container) ? header.$container.$container : undefined;
        }
        if (!ast.isClassMethod(header.$container)) return undefined;
        const container = header.$container.$container;
        if (ast.isStructPrototypeDeclaration(container)) return container.target?.ref;
        if (ast.isClassType(container) && ast.isTypeDeclaration(container.$container)) return container.$container;
        return undefined;
    }

    /** A prototype method may not be named like a field of its struct (2.8.2). */
    checkPrototypeMethodShadowsField = (node: ast.StructPrototypeDeclaration, accept: ValidationAcceptor): void => {
        const target = node.target?.ref;
        if (!target) return;
        const struct = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(target));
        if (!isStructType(struct)) return;
        const fields = new Set(struct.fields.map(f => f.name));
        for (const method of node.methods) {
            method.method.names.forEach((name, index) => {
                if (!fields.has(name)) return;
                accept('error',
                    `prototype method '${name}' has the name of a field of '${target.name}' - '.${name}' would name both`,
                    { node: method.method, property: 'names', index, code: ErrorCode.TC_PROTOTYPE_METHOD_SHADOWS_FIELD });
            });
        }
    }

    /**
     * Enum cases (3.1.13): unique names; written values strictly increase; every value,
     * written or computed from the case before, fits the declared backing type, or for an
     * enum without one, some backing type. A computed value right after a case already out
     * of range is not reported again.
     */
    checkEnumCases = (node: ast.EnumType, accept: ValidationAcceptor): void => {
        const backed = !node.encoding || this.checkEnumBackingType(node, node.encoding, accept);
        const seen = new Set<string>();
        for (const c of node.cases) {
            if (seen.has(c.name)) {
                accept('error', `enum case '${c.name}' is declared more than once`,
                    { node: c, property: 'name', code: ErrorCode.TC_ENUM_DUPLICATE_CASE });
            }
            seen.add(c.name);
        }

        const values: { node: ast.EnumCase; value: bigint }[] = [];
        let previous: bigint | undefined;
        for (const c of node.cases) {
            let value: bigint;
            if (c.init) {
                const magnitude = c.init.$cstNode ? integerLiteralValue(c.init.$cstNode.text) : undefined;
                if (magnitude === undefined) return;
                value = c.negative ? -magnitude : magnitude;
                if (previous !== undefined && value <= previous) {
                    accept('error',
                        `enum case '${c.name}' has value ${value}, which is not higher than the case before it (${previous}) - values strictly increase`,
                        { node: c, range: this.enumValueRange(c), code: ErrorCode.TC_ENUM_DECREASING_VALUE });
                }
            } else {
                value = previous === undefined ? 0n : previous + 1n;
            }
            values.push({ node: c, value });
            previous = value;
        }

        if (!backed) return;
        const declared = this.typeProvider.enumBackingType(node)?.kind;
        if (!declared && inferredEnumBacking(values.map(v => v.value)) !== undefined) return;
        const kind = declared ?? (values.some(v => v.value < 0n) ? TypeKind.Int : TypeKind.Uint);
        const range = RANGES[kind]!;
        let previousOut = false;
        for (const { node: c, value } of values) {
            const out = value < range.min || value > range.max;
            if (out && (c.init || !previousOut)) {
                const why = declared
                    ? `the backing type ${kind} (${range.text})`
                    : kind === TypeKind.Int
                        ? `any backing type: an enum with a negative value is backed by int (${range.text})`
                        : `any backing type: the widest, uint, holds ${range.text}`;
                accept('error', `enum case '${c.name}' has value ${value}, which does not fit ${why}`,
                    c.init
                        ? { node: c, range: this.enumValueRange(c), code: ErrorCode.TC_ENUM_VALUE_OUT_OF_RANGE }
                        : { node: c, property: 'name', code: ErrorCode.TC_ENUM_VALUE_OUT_OF_RANGE });
            }
            previousOut = out;
        }
    }

    /**
     * enum.invalid-backing-type (3.1.13): the type after `as` is `int`, `uint` or `byte`, or an
     * alias of one of them. A name that does not resolve is reported as an unknown type is.
     */
    private checkEnumBackingType(node: ast.EnumType, written: ast.DataType, accept: ValidationAcceptor): boolean {
        if (this.typeProvider.enumBackingType(node)) return true;
        if (isErrorType(this.typeProvider.getType(written))) return false;
        accept('error', `an enum's backing type is 'int', 'uint' or 'byte', or an alias of one of them, not '${written.$cstNode?.text ?? ''}'`,
            { node: written, code: ErrorCode.TC_ENUM_INVALID_BACKING_TYPE });
        return false;
    }

    /** The written value of an enum case, its sign included. */
    private enumValueRange(c: ast.EnumCase) {
        const end = c.init!.$cstNode!.range.end;
        const sign = c.negative ? GrammarUtils.findNodeForProperty(c.$cstNode, 'negative') : undefined;
        return { start: (sign ?? c.init!.$cstNode!).range.start, end };
    }

    /** `opaque` is only the complete definition of a named type (3.1.15). */
    checkOpaqueNamed = (node: ast.OpaqueType, accept: ValidationAcceptor): void => {
        if (ast.isTypeDeclaration(node.$container) && node.$containerProperty === 'definition') return;
        accept('error',
            `an opaque type is only the complete definition of a named type, as in 'type Handle = opaque'; name it and use the name here`,
            { node, code: ErrorCode.TC_OPAQUE_ANONYMOUS });
    }

    /** A range whose step is the literal zero, or its negation, never advances (foreach.zero-step, 2.10.7.2). */
    checkRangeStepZero = (node: ast.ForRangeIterator, accept: ValidationAcceptor): void => {
        let step = node.step;
        while (ast.isUnaryExpression(step) && (step.op === '-' || step.op === '+')) step = step.expr;
        if (!step || !ast.isIntegerLiteral(step)) return;
        if (integerLiteralValue(step.value) === 0n) {
            accept('error', 'Range step cannot be zero', { node: node.step!, code: ErrorCode.TC_FOREACH_ZERO_STEP });
        }
    }

    /**
     * generic.bound-cycle (2.6.2): a bound may name another type parameter of its list, but
     * the chain must reach a type. `<T: T>` and `<T: U, U: T>` only name each other.
     */
    checkCyclicGenericConstraint = (node: ast.GenericType, accept: ValidationAcceptor): void => {
        const seen = new Set<ast.GenericType>([node]);
        let current: ast.GenericType = node;
        while (current.constraint && ast.isReferenceType(current.constraint) && !current.constraint.parent) {
            const next = current.constraint.field?.ref;
            if (!next || !ast.isGenericType(next)) return;
            if (next === node) {
                accept('error', `Constraint of generic parameter '${node.name}' is cyclic (it never names a type)`,
                    { node, property: 'name', code: ErrorCode.TC_GENERIC_BOUND_CYCLE });
                return;
            }
            if (seen.has(next)) return;
            seen.add(next);
            current = next;
        }
    }

    /** generic.duplicate-parameter (2.6.1): a type parameter's name is unique within its list. */
    checkDuplicateTypeParameter = (node: ast.GenericType, accept: ValidationAcceptor): void => {
        if (!this.isDuplicateTypeParameter(node)) return;
        accept('error', `Duplicate type parameter '${node.name}'`,
            { node, property: 'name', code: ErrorCode.TC_GENERIC_DUPLICATE_PARAMETER });
    }

    private isDuplicateTypeParameter(node: ast.GenericType): boolean {
        const list = this.typeParameterList(node.$container);
        const index = list.indexOf(node);
        return index > 0 && list.slice(0, index).some(p => p.name === node.name);
    }

    private typeParameterList(owner: AstNode | undefined): readonly ast.GenericType[] {
        if (!owner) return [];
        if (ast.isFunctionDeclaration(owner) || ast.isTypeDeclaration(owner) || ast.isMethodHeader(owner) ||
            ast.isStructPrototypeDeclaration(owner) || ast.isBuiltinSymbolFn(owner)) {
            return owner.genericParameters ?? [];
        }
        return [];
    }

    /**
     * generic.shadowed-type-name (2.6.1): a type parameter does not hide an enclosing type
     * parameter, a type name visible from an enclosing scope, or its own type declaration's name.
     */
    checkShadowedTypeName = (node: ast.GenericType, accept: ValidationAcceptor): void => {
        const owner = node.$container;
        const what = this.shadowedTypeName(node, owner);
        if (!what) return;
        accept('error', `Type parameter '${node.name}' hides ${what}; choose a distinct name`,
            { node, property: 'name', code: ErrorCode.TC_GENERIC_SHADOWED_TYPE_NAME });
    }

    private shadowedTypeName(node: ast.GenericType, owner: AstNode | undefined): string | undefined {
        const name = node.name;
        if (ast.isTypeDeclaration(owner) && owner.name === name) return 'the name of the type it belongs to';
        for (let at = owner?.$container; at; at = at.$container) {
            const params = ast.isStructPrototypeDeclaration(at)
                ? [...(at.genericParameters ?? []), ...(at.target?.ref?.genericParameters ?? [])]
                : ast.isClassMethod(at) ? at.method?.genericParameters ?? [] : this.typeParameterList(at);
            if (!params.includes(node) && params.some(p => p.name === name)) return 'an enclosing type parameter';
            if (ast.isModule(at) || ast.isNamespaceDecl(at)) {
                if (at.definitions.some(d => ast.isTypeDeclaration(d) && d.name === name)) return 'a type visible here';
            }
            if (ast.isModule(at)) {
                for (const imp of at.imports) {
                    for (const sub of imp.modules ?? []) {
                        const bound = sub.alias ?? (sub.nestedPath.length ? sub.nestedPath[sub.nestedPath.length - 1] : sub.reference?.$refText);
                        if (bound === name && ast.isTypeDeclaration(sub.reference?.ref)) return 'an imported type';
                    }
                }
            }
        }
        return undefined;
    }

    /** An impl method is reused as one body by every class that takes the bundle (TCE076). */
    checkImplMethodNotGeneric = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        if (!ast.isImplementationType(node.$container)) return;
        if ((node.method.genericParameters?.length ?? 0) === 0) return;
        accept('error', `Impl method '${node.method.names[0]}' cannot be generic (a bundle method is reused as one body)`,
            { node: node.method, code: ErrorCode.TC_IMPL_METHOD_GENERIC });
    }

    /**
     * generic.unused-parameter (2.6.1): a function's or method's type parameter is used in a
     * parameter type or in the result type. A use in the body, a bound or an operator
     * constraint alone does not count. Without a written result type, the inferred one is
     * the result type.
     */
    checkUnusedFunctionTypeParameters = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        this.checkUnusedSignatureParameters(node, node.genericParameters ?? [], node.header, accept);
    };

    checkUnusedMethodTypeParameters = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        this.checkUnusedSignatureParameters(node, node.method?.genericParameters ?? [], node.method?.header, accept);
    };

    private checkUnusedSignatureParameters(
        owner: ast.FunctionDeclaration | ast.ClassMethod,
        params: readonly ast.GenericType[],
        header: ast.FunctionHeader | undefined,
        accept: ValidationAcceptor
    ): void {
        if (params.length === 0 || !header) return;
        const used = new Set<ast.GenericType>();
        const written: AstNode[] = [...(header.args ?? []), ...(header.restGroups ?? []).flatMap(g => g.params)]
            .map(a => a.type).filter((t): t is ast.DataType => !!t);
        if (header.returnType) written.push(header.returnType);
        for (const root of written) this.collectTypeParameterUses(root, params, used);
        if (!header.returnType && params.some(p => !used.has(p))) {
            const fnType = this.typeUtils.resolveIfReference(this.typeProvider.getType(owner));
            const result = isFunctionType(fnType) ? fnType.returnType : undefined;
            if (result) this.collectTypeDescriptionUses(result, params, used, new Set());
        }
        this.reportUnusedTypeParameters(params, used, 'a parameter type or the result type', accept);
    }

    /**
     * generic.unused-parameter (2.3.4, 2.6.1): a type declaration's type parameter is used in
     * its definition, which includes a class's members and their bodies.
     */
    checkUnusedTypeDeclarationParameters = (node: ast.TypeDeclaration, accept: ValidationAcceptor): void => {
        const params = node.genericParameters ?? [];
        if (params.length === 0 || !node.definition) return;
        const used = new Set<ast.GenericType>();
        this.collectTypeParameterUses(node.definition, params, used);
        this.reportUnusedTypeParameters(params, used, 'its definition', accept);
    };

    private collectTypeParameterUses(root: AstNode, params: readonly ast.GenericType[], used: Set<ast.GenericType>): void {
        for (const n of AstUtils.streamAst(root)) {
            if (ast.isReferenceType(n) && !n.parent) {
                const target = n.field?.ref;
                if (ast.isGenericType(target) && params.includes(target)) used.add(target);
            }
        }
    }

    private collectTypeDescriptionUses(type: unknown, params: readonly ast.GenericType[], used: Set<ast.GenericType>, seen: Set<object>): void {
        if (!type || typeof type !== 'object' || seen.has(type)) return;
        seen.add(type);
        const t = type as { kind?: unknown; declaration?: unknown };
        if (t.kind === TypeKind.Generic && params.includes(t.declaration as ast.GenericType)) {
            used.add(t.declaration as ast.GenericType);
            return;
        }
        for (const [key, value] of Object.entries(type)) {
            if (key === 'node' || key === '$container' || key === 'declaration') continue;
            if (Array.isArray(value)) value.forEach(v => this.collectTypeDescriptionUses(v, params, used, seen));
            else this.collectTypeDescriptionUses(value, params, used, seen);
        }
    }

    private reportUnusedTypeParameters(params: readonly ast.GenericType[], used: Set<ast.GenericType>, where: string, accept: ValidationAcceptor): void {
        for (const param of params) {
            if (used.has(param) || this.isDuplicateTypeParameter(param)) continue;
            accept('error', `Type parameter '${param.name}' is not used in ${where}`, {
                node: param, property: 'name', code: ErrorCode.TC_GENERIC_UNUSED_PARAMETER
            });
        }
    }

    /** Whether an error type arose at a node within `root` that already carries its diagnostic. */
    private errorReportedInside(errorType: TypeDescription, root: AstNode): boolean {
        const message = (errorType as { message?: string }).message;
        return AstUtils.streamAst(root).some(n =>
            this.typeProvider.getTypeDiagnostics(n).some(d => d.message === message));
    }

    checkMessageType = (node: ast.ChannelConstructionExpression | ast.InboxConstructionExpression | ast.ChannelType | ast.SenderType | ast.ReceiverType | ast.InboxType,
        accept: ValidationAcceptor): void => {
        const written = ast.isChannelConstructionExpression(node) ? node.channelType : node.elementType;
        if (!written) return;
        const bad = this.badMessageType(this.typeProvider.getType(written));
        if (!bad) return;
        accept('error', `'${bad.toString()}' cannot be a message type: a message is an ordinary storable value, not void, never, an implementation or an inbox receive end.`,
            { node: written, code: ErrorCode.TC_CHANNEL_ELEMENT_TYPE });
    };

    /** The message type when it is not a storable value (3.1.24): void, never, an implementation or an inbox receive end. */
    private badMessageType(message: TypeDescription): TypeDescription | undefined {
        let type = this.typeUtils.resolveIfReference(message);
        if (isNullableType(type)) type = this.typeUtils.resolveIfReference(type.baseType);
        const bad = type.kind === TypeKind.Void || type.kind === TypeKind.Never || isImplementationType(type) || (isReceiverType(type) && type.isInbox);
        return bad ? type : undefined;
    }

    /**
     * An instance of a generic declaration gives its channels their message types (3.1.24): a
     * type written with arguments, or a call with explicit type arguments, is an error when a
     * channel, sender, receiver or inbox in the declaration gets a type that is not storable.
     */
    checkInstantiatedMessageTypes = (node: ast.ReferenceType | ast.FunctionCall, accept: ValidationAcceptor): void => {
        const args = ast.isReferenceType(node) ? node.genericArgs ?? []
            : node.genericArgs?.length ? node.genericArgs
            : ast.isQualifiedReference(node.expr) ? node.expr.genericArgs ?? [] : [];
        if (args.length === 0) return;
        const target = ast.isReferenceType(node) ? node.field?.ref
            : ast.isQualifiedReference(node.expr) ? node.expr.reference?.ref
            : ast.isMemberAccess(node.expr) ? node.expr.element?.ref : undefined;
        const owner = ast.isTypeDeclaration(target) || ast.isFunctionDeclaration(target) ? target
            : ast.isClassMethod(target) ? target.method : ast.isMethodHeader(target) ? target : undefined;
        if (!owner) return;
        const params = owner.genericParameters ?? [];
        if (params.length !== args.length) return;
        const substitutions = new Map(params.map((p, i) => [p.name, this.typeProvider.getType(args[i])]));
        const root: AstNode = ast.isTypeDeclaration(owner) ? owner.definition : ast.isClassMethod(target) ? target : owner;
        for (const n of AstUtils.streamAst(root)) {
            const element = ast.isChannelType(n) || ast.isSenderType(n) || ast.isReceiverType(n) || ast.isInboxType(n) || ast.isInboxConstructionExpression(n) ? n.elementType
                : ast.isChannelConstructionExpression(n) ? n.channelType : undefined;
            if (!element) continue;
            const written = this.typeProvider.getType(element);
            if (!containsGenericType(written)) continue;
            const message = this.typeUtils.substituteGenerics(written, substitutions);
            if (containsGenericType(message)) continue;
            const bad = this.badMessageType(message);
            if (!bad) continue;
            accept('error', `'${bad.toString()}' cannot be a message type: a message is an ordinary storable value, not void, never, an implementation or an inbox receive end.`,
                { node, code: ErrorCode.TC_CHANNEL_ELEMENT_TYPE });
            return;
        }
    };

    /** Validate the complete native signature, including every tuple result component. */
    checkFFIMethodHeader = (node: ast.FFIMethodHeader, accept: ValidationAcceptor): void => {
        if (!node.header) return; // Parser recovery already reports an incomplete header.
        for (const param of node.header.args ?? []) {
            if (param.defaultValue) {
                accept('error', 'Extern parameters cannot have default values; declare the complete C signature.',
                    { node: param.defaultValue, code: ErrorCode.TC_FFI_DEFAULT_VALUE });
            }
            if (!param.type) {
                accept('error', `Extern parameter '${param.name ?? '?'}' requires a written type.`,
                    { node: param, property: 'name', code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER });
                continue;
            }
            const paramType = this.typeProvider.getType(param.type);
            const kind = this.ffiRepresentation(paramType);
            if (kind === 'nullable-basic') {
                accept('error',
                    `FFI method parameter '${param.name ?? '?'}' cannot have nullable basic type '${paramType.toString()}'. ` +
                    `Nullable basic types are not allowed in FFI declarations.`,
                    { node: param, code: ErrorCode.TC_NULLABLE_BNT_IN_FFI });
            } else if (kind === 'invalid') {
                accept('error', `FFI method parameter '${param.name ?? '?'}' has a non-FFI-compatible type. Only primitives, strings, arrays, enums, and opaque handles are allowed in FFI declarations.`, {
                    node: param,
                    code: ErrorCode.TC_FFI_PARAM_NON_PRIMITIVE,
                });
            }
        }

        const written = node.header.returnType;
        if (!written) {
            accept('error', 'Extern functions require a declared result type; use void when no value is returned.',
                { node, property: 'name', code: ErrorCode.TC_FFI_MISSING_RESULT_TYPE });
            return;
        }
        const result = this.typeProvider.getType(written);
        const resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(result));
        const tuple = isTupleType(resolved);
        const components = tuple ? resolved.elementTypes : [result];
        components.forEach((component, index) => {
            const location = tuple && ast.isTupleType(written) ? written.types[index] : written;
            const kind = this.ffiRepresentation(component, !tuple);
            const label = tuple ? `FFI method return component ${index + 1}` : 'FFI method return type';
            if (kind === 'nullable-basic') {
                accept('error',
                    `${label} cannot be nullable basic type '${component.toString()}'. ` +
                    `Nullable basic types are not allowed in FFI declarations.`,
                    { node: location, code: ErrorCode.TC_NULLABLE_BNT_IN_FFI });
            } else if (kind === 'invalid') {
                accept('error', `${label} is not FFI-compatible. Only primitives, strings, arrays, enums, and opaque handles are allowed in FFI declarations.`,
                    { node: location, code: ErrorCode.TC_FFI_RETURN_NON_PRIMITIVE });
            }
        });
    };

    /**
     * Classification is shared by parameters and result components, never tuple-wide (2.7.2).
     * An array crosses when its element does; a struct crosses as its VM object when every
     * field does, and a nullable basic anywhere inside it is extern.nullable-basic.
     */
    private ffiRepresentation(type: TypeDescription, allowVoid = false, seen = new Set<TypeDescription>()): 'valid' | 'nullable-basic' | 'invalid' {
        const resolve = (t: TypeDescription) => this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(t));
        const resolved = resolve(type);
        if (isErrorType(resolved)) return 'valid'; // Preserve the primary type diagnostic.
        if (seen.has(resolved)) return 'valid';
        const inner = (t: TypeDescription) => this.ffiRepresentation(t, false, new Set([...seen, resolved]));
        if (isArrayType(resolved)) return isTupleType(resolve(resolved.elementType)) ? 'invalid' : inner(resolved.elementType);
        if (isNullableType(resolved)) {
            const base = resolve(resolved.baseType);
            if (isErrorType(base)) return 'valid';
            if (isIntegerType(base) || isFloatType(base) || base.kind === TypeKind.Bool || isEnumType(base) ||
                (isOpaqueType(base) && !base.isPtr)) return 'nullable-basic';
            if (base.kind === TypeKind.String || base.kind === TypeKind.StringEnum || (isOpaqueType(base) && base.isPtr)) return 'valid';
            return isArrayType(base) || isStructType(base) ? inner(base) : 'invalid';
        }
        if (isStructType(resolved)) {
            for (const field of resolved.fields) {
                const kind = inner(field.type);
                if (kind !== 'valid') return kind;
            }
            return 'valid';
        }
        if (isIntegerType(resolved) || isFloatType(resolved) || resolved.kind === TypeKind.Bool ||
            resolved.kind === TypeKind.String || resolved.kind === TypeKind.StringEnum ||
            isEnumType(resolved) || resolved.kind === TypeKind.Opaque || (allowVoid && resolved.kind === TypeKind.Void)) return 'valid';
        return 'invalid';
    }

}
