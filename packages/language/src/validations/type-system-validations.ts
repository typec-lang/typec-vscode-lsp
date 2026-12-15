import { AstNode, AstUtils, GrammarUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import { WarningCode } from "../codes/warnings.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import {
    FunctionTypeDescription,
    GenericTypeDescription,
    isArrayType,
    isClassType,
    isCoroutineType,
    isEnumType,
    isErrorType,
    isFloatType,
    isFunctionType,
    isGenericType,
    containsGenericType,
    isImplementationType,
    isIntegerType,
    isInterfaceType,
    isJoinType,
    isMetaClassType,
    isNeverType,
    isConstType,
    isNullableType,
    isOpaqueType,
    isReferenceType,
    isSelfType,
    isStringType,
    isStructType,
    isTupleType,
    isUnionType,
    isVariantConstructorType,
    VariantConstructorTypeDescription,
    isVariantType,
    getMinArity,
    MethodType,
    NullableTypeDescription,
    TypeDescription,
    TypeKind
} from "../typing/type-c-types.js";
import * as valUtils from "./tc-valdiation-helper.js";
import { enclosing, isFunctionOrLambda, isFunctionOrMethod } from "../enclosing.js";
import { isAssignmentOperator, isBinaryOpValid, isNeverReassigned, isStringConcatenationType } from "../typing/operator-utils.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";
import { mismatchCode, provenanceText, returnMismatchCode, type ReadOnlyFinding } from "../typing/const-sources.js";
import { isBareClassMemberLinkingError } from "../scope-system/tc-scope-utils.js";
import { isParenthesized, reverseMarkerIndex } from "../typing/parentheses.js";
import { statementDefinitelyTerminates } from "../typing/narrowing.js";
import { isFlowFunction } from "../flow/call-targets.js";
import type { GenericInstances } from "../flow/generic-instances.js";
import { InstanceOverloads } from "./instance-overloads.js";
import { VoidValues } from "./void-values.js";
import { integerLiteralValue } from "../typing/literal-ranges.js";


/**
 * Type system validator for Type-C.
 *
 * Performs type checking to ensure:
 * - Variable declarations match their initializers
 * - Function arguments match parameter types
 * - Return statements match function return types
 * - Binary operations have compatible operand types
 */

/** A read-only value a literal stores, and where in the literal. */
interface StoreFault {
    readonly found: ReadOnlyFinding;
    readonly where: string;
}
export class TypeCTypeSystemValidator extends TypeCTypedValidation {
    private readonly genericInstances: GenericInstances;
    private readonly instanceOverloads: InstanceOverloads;
    private readonly voidValues: VoidValues;

    constructor(services: TypeCServices) {
        super(services);
        this.genericInstances = services.flow.GenericInstances;
        this.instanceOverloads = new InstanceOverloads(services);
        this.voidValues = new VoidValues(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            BinaryExpression: [this.checkBinaryExpression, this.checkInstanceOverloads, this.checkNullishCoalescing, this.checkLogicalOperands, this.checkConstEscapeByAssignment, this.checkExpressionForErrors],
            FunctionCall: [this.checkFunctionCall, this.checkVoidRead, this.checkVoidArgument, this.checkVoidInstanceRead, this.checkResizeGrowth, this.checkGenericCallOperator, this.checkInstanceCasts, this.checkInstanceForeach, this.checkInstanceOverloads, this.checkExpandingInstantiation, this.checkOptionalCall, this.checkOptionalChainingBasicType, this.checkConstEscapeByMutArgument, this.checkExpressionForErrors],
            ReturnStatement: [this.checkReturnStatement, this.checkConstResult],
            FunctionDeclaration: this.checkConstResult,
            ClassMethod: this.checkConstResult,
            ImplementationMethodDecl: this.checkConstResult,
            YieldExpression: [this.checkYieldExpression, this.checkYieldInputs],
            LambdaExpression: [this.checkLambdaExpression, this.checkConstResult],
            IndexSet: [this.checkIndexSet, this.checkGenericIndexOperator, this.checkIndexAccessMultipleIndices, this.checkIndexIsUint, this.checkImmutableString, this.checkConstEscapeByIndexSet],
            ReverseIndexSet: [this.checkReverseIndexSet, this.checkGenericReverseIndexOperator, this.checkIndexIsUint, this.checkAmbiguousReverseIndex, this.checkImmutableString, this.checkConstEscapeByIndexSet],
            DenullExpression: [this.checkDenullExpression, this.checkExpressionForErrors],
            NamedStructConstructionExpression: [this.checkStructSpreadSources, this.checkStructSpreadFieldTypes, this.checkStructLiteralUnknownFields, this.checkConstStoreInLiteral, this.checkExpressionForErrors],
            NewExpression: [this.checkNewExpression, this.checkVoidInstanceRead, this.checkInstanceOverloads, this.checkExpandingInstantiation, this.checkConstEscapeByMutInitArgument, this.checkExpressionForErrors],
            UnaryExpression: [this.checkUnaryBNT, this.checkUnaryOperand, this.checkLogicalNotOperand, this.checkGenericUnaryOperator, this.checkStepTarget, this.checkExpressionForErrors],
            IndexAccess: [this.checkVoidRead, this.checkOptionalChainingBasicType, this.checkGenericIndexOperator, this.checkExpressionForErrors, this.checkIndexAccessMultipleIndices, this.checkIndexIsUint],
            ReverseIndexAccess: [this.checkVoidRead, this.checkOptionalChainingBasicType, this.checkGenericReverseIndexOperator, this.checkExpressionForErrors, this.checkIndexIsUint, this.checkAmbiguousReverseIndex],
            PostfixOp: [this.checkPostfixBNT, this.checkPostfixOperand, this.checkGenericUnaryOperator, this.checkStepTarget, this.checkOptionalChainingBasicType, this.checkExpressionForErrors],
            ConditionalExpression: [this.checkIfExpressionConditions, this.checkIfExpressionElse, this.checkBranchesAgainstTarget, this.checkExpressionForErrors],
            MatchExpression: [this.checkVoidPart, this.checkBranchesAgainstTarget, this.checkExpressionForErrors],
            LetInExpression: this.checkExpressionForErrors,
            DoExpression: this.checkExpressionForErrors,
            TypeCastExpression: [this.checkTypeCastExpression, this.checkOptionalChainingBasicType, this.checkExpressionForErrors],
            ArrayConstructionExpression: [this.checkVoidPart, this.checkConstStoreInLiteral, this.checkExpressionForErrors],
            ArraySpreadExpression: this.checkArraySpreadExpression,
            AnonymousStructConstructionExpression: [this.checkConstStoreInLiteral, this.checkExpressionForErrors],
            TupleExpression: this.checkExpressionForErrors,
            ThrowExpression: this.checkExpressionForErrors,
            CoroutineExpression: this.checkExpressionForErrors,
            SpawnExpression: this.checkExpressionForErrors,
            ChannelConstructionExpression: this.checkExpressionForErrors,
            ChannelBuilderExpression: [this.checkExpressionForErrors, this.checkBuilderMessage],
            WhenExpression: this.checkExpressionForErrors,
            StringStaticCall: this.checkExpressionForErrors,
            ProcessStaticCall: this.checkExpressionForErrors,
            StringConstructionExpression: this.checkExpressionForErrors,
            ProcessSelfExpression: this.checkExpressionForErrors,
            ProcessYieldExpression: this.checkExpressionForErrors,
            ProcessLinkExpression: this.checkExpressionForErrors,
            ProcessUnlinkExpression: this.checkExpressionForErrors,
            ProcessMonitorExpression: this.checkExpressionForErrors,
            ProcessTrapExitExpression: this.checkExpressionForErrors,
            ProcessRecvSignalExpression: this.checkExpressionForErrors,
            SelectExpression: [this.checkBranchesAgainstTarget, this.checkExpressionForErrors],
            SelectSendCase: this.checkSelectSendValue,
            InstanceCheckExpression: [this.checkInstanceCheckExpression, this.checkExpressionForErrors],
            ThisExpression: this.checkExpressionForErrors,
            MatchStatement: this.checkVoidPart,
            MatchCaseStatement: this.checkMatchGuard,
            MatchCaseExpression: this.checkMatchGuard,
            IfStatement: this.checkIfCondition,
            WhileStatement: this.checkLoopCondition,
            DoWhileStatement: this.checkLoopCondition,
            ForStatement: [this.checkLoopCondition, this.checkForInitializer],
            MatchCasePattern: this.checkPatternErrors,
            SelfType: this.checkSelfTypeContext,
            StructPrototypeDeclaration: this.checkStructPrototypeDeclaration,
            QualifiedReference: [this.checkVoidRead, this.checkBNTClosureCapture, this.checkInstanceOverloads],
            MemberAccess: [this.checkVoidRead, this.checkUnionBoundMember, this.checkTypeNameMember, this.checkInstanceOverloads],
            ForEachIterator: this.checkVoidRead,
            ReferenceType: this.checkTypeOperatorConstraints,
            StructFieldKeyValuePair: this.checkVoidStructFieldValue,
            VariableDeclaration: [this.checkVoidBinding, this.checkDestructuredFields],
        };
    }

    /** A builder supplies one message that fits the channel's message type (2.9.29). */
    checkBuilderMessage = (node: ast.ChannelBuilderExpression, accept: ValidationAcceptor): void => {
        const message = this.typeProvider.builderMessageType(node);
        if (!message) return;
        if (node.block) {
            const bare = AstUtils.streamAllContents(node.block).filter(ast.isReturnStatement).filter(r => !r.expr &&
                AstUtils.getContainerOfType(r.$container, n => ast.isDoExpression(n) || ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n)) === node.block).toArray();
            for (const r of bare) {
                accept('error', 'A builder supplies its message with return and a value.', { node: r, code: ErrorCode.TC_RETURN_MISSING_VALUE });
            }
            if (bare.length > 0) return;
        }
        const body = node.block ?? node.expr;
        if (!body) return;
        const value = this.typeProvider.getType(body);
        if (isErrorType(value) || (node.block && value.kind === TypeKind.Void)) return;
        if (!this.typeUtils.isAssignable(value, message).success) {
            accept('error', `The message '${value.toString()}' does not fit the message type '${message.toString()}'.`,
                { node: body, code: ErrorCode.TC_BUILDER_MESSAGE_MISMATCH });
            return;
        }
        // A module-level value is not copied into the message and is read-only (2.4, 3.7):
        // it fits only a message type that keeps it read-only (3.10.3).
        const messages = node.expr ? [node.expr] : AstUtils.streamAllContents(node.block!).filter(ast.isReturnStatement).filter(r =>
            AstUtils.getContainerOfType(r.$container, n => ast.isDoExpression(n) || ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n)) === node.block)
            .map(r => r.expr).toArray();
        for (const expr of messages) {
            const global = expr && this.moduleLevelValue(expr);
            if (!expr || !global) continue;
            const type = this.typeProvider.getType(expr);
            if (isErrorType(type) || !this.isConstGuardedType(type) || this.typeUtils.hasConstAlternative(type) ||
                this.typeUtils.canReceiveReadOnly(type, message, true)) continue;
            accept('error', `The message is the module-level value '${global}', or a part of it, which is read-only: it does not fit the message type ` +
                `'${message.toString()}', which is not const.`, { node: expr, code: ErrorCode.TC_BUILDER_MESSAGE_MISMATCH });
        }
    };

    /** The name of the module-level variable a path starts from (`g`, `g.f`, `g[i]`, through `!` and casts), or undefined. */
    private moduleLevelValue(expr: ast.Expression): string | undefined {
        let e = expr;
        for (;;) {
            if (ast.isMemberAccess(e) || ast.isIndexAccess(e) || ast.isReverseIndexAccess(e) || ast.isDenullExpression(e)) e = e.expr;
            else if (ast.isTypeCastExpression(e)) e = e.left;
            else break;
        }
        const decl = ast.isQualifiedReference(e) ? e.reference?.ref : undefined;
        if (!decl || !(ast.isVariableDeclaration(decl) || ast.isDestructuringElement(decl))) return undefined;
        return enclosing(decl.$container, isFunctionOrMethod) || AstUtils.getContainerOfType(decl, ast.isClassType) ? undefined : e.$cstNode?.text;
    }

    /**
     * Check binary expressions for type compatibility.
     *
     * Examples:
     * - i + 1             // ✅ OK (the literal takes the other operand's type)
     * - i + x             // ❌ int + f64: numbers never convert implicitly
     * - i as f64 + x      // ✅ OK (f64)
     * - "hello" + "world" // ✅ OK (string concatenation)
     * - "Count: " + 42    // ✅ OK (string + int, converts to string)
     */
    checkBinaryExpression = (node: ast.BinaryExpression, accept: ValidationAcceptor): void => {
        let leftType = this.typeProvider.getType(node.left);
        let rightType = this.typeProvider.getType(node.right);

        if (!isAssignmentOperator(node.op) &&
            (this.reportVoidValue(node.left, leftType, 'it cannot be an operand', accept) ||
             this.reportVoidValue(node.right, rightType, 'it cannot be an operand', accept))) {
            return;
        }
        // Coalescing selects a value path; it never dispatches a class operator.
        if (node.op === '??') return;
        // A test against null never makes the types unrelated. When the operand, as the flow
        // knows it here (3.5), can never be null, the test is decided [is.decided].
        if ((node.op === '==' || node.op === '!=') && this.checkNullTest(node, leftType, rightType, accept)) return;
        // An operand that never produces a value (a throw, a jump) leaves nothing to operate on.
        if (!isAssignmentOperator(node.op) &&
            (isNeverType(this.typeUtils.resolveIfReference(leftType)) || isNeverType(this.typeUtils.resolveIfReference(rightType)))) {
            return;
        }

        // Save the original (pre-resolution) reference for struct prototype lookup BEFORE
        // resolveIfReference strips the alias identity and generic args.
        let leftOriginalRef = leftType;
        let leftOriginalDecl = isReferenceType(leftType) && ast.isTypeDeclaration(leftType.declaration)
            ? leftType.declaration
            : undefined;

        // Resolve references, through alias chains, to check for class types
        leftType = this.typeUtils.resolveDeepIfReference(leftType);
        rightType = this.typeUtils.resolveDeepIfReference(rightType);

        // BNT: Nullish coalescing (??) on nullable basic types is now valid.
        // The ?? operator unwraps BNT values: (x: int?) ?? 0 produces int.

        // Assignment operators: right must be compatible with left
        const assignmentOps = ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='];
        if (assignmentOps.includes(node.op)) {
            if (node.op !== '=' && (ast.isIndexAccess(node.left) || ast.isReverseIndexAccess(node.left))) {
                const receiver = this.typeProvider.getType(node.left.expr);
                const getter = ast.isIndexAccess(node.left) ? '[]' : '[-]';
                if (this.operatorMethodsOf(receiver, getter).length > 0 && this.operatorMethodsOf(receiver, `${getter}=`).length === 0) {
                    accept('error', `Compound assignment '${node.op}' error: '${receiver.toString()}' defines '${getter}' but not '${getter}=', so the result cannot be stored back.`, {
                        node,
                        code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
                    });
                    return;
                }
            }
            // Validate that the left side is a valid lvalue
            const lvalueError = this.checkLvalue(node.left);
            if (lvalueError) {
                accept('error', lvalueError.message, {
                    node: node.left,
                    code: lvalueError.code
                });
                // a write refused for its target still has its operands judged (2.9.24): each broken rule is one error
                if (lvalueError.code === ErrorCode.TC_INVALID_ASSIGNMENT_TARGET || node.op === '=') return;
            }
            if (node.op !== '=' && (ast.isIndexAccess(node.left) || ast.isReverseIndexAccess(node.left)) &&
                this.checkCompoundIndexSetter(node, leftType, rightType, accept)) return;

            // For compound assignments (+=, -=, etc.), check if LHS class/interface implements the operator
            if (node.op !== '=') {
                // `a op= b` is `a = a op b` (2.9.24): a nullable operand is one error, and the
                // operator is then judged on the unwrapped operands
                const nullable = isNullableType(leftType) ? leftType : isNullableType(rightType) ? rightType : undefined;
                if (nullable) {
                    this.reportNullableOperand(node, node.op, nullable, accept);
                    if (isNullableType(leftType)) {
                        const base = leftType.baseType;
                        leftOriginalRef = base;
                        leftOriginalDecl = isReferenceType(base) && ast.isTypeDeclaration(base.declaration) ? base.declaration : undefined;
                        leftType = this.typeUtils.resolveDeepIfReference(base);
                    }
                    if (isNullableType(rightType)) rightType = this.typeUtils.resolveDeepIfReference(rightType.baseType);
                }

                const underlyingOp = node.op.substring(0, node.op.length - 1);
                if (this.checkCompoundIndexResult(node, underlyingOp, leftType, rightType, accept)) return;
                if (this.checkGenericBinaryOperator(node, underlyingOp, leftType, rightType, accept)) {
                    // Only a `T` is stored in a `T` slot (2.6.5): the operator's result must fit it
                    const result = this.typeProvider.resolveOperatorResultType(underlyingOp, leftType, rightType, node);
                    if (result && !isErrorType(result) && !this.isTypeCompatible(result, this.typeProvider.inferLHSType(node.left)).success) {
                        accept('error', `Compound assignment '${node.op}' error: Operator '${underlyingOp}' returns '${result.toString()}', which is not assignable to '${leftType.toString()}'`,
                            { node, code: ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH });
                    }
                    return;
                }
                let operatorMethods: MethodType[] = [];

                if (isClassType(leftType)) {
                    const allCompoundMethods: MethodType[] = [...leftType.methods];
                    for (const implRef of leftType.implementations) {
                        const resolvedImpl = this.typeUtils.resolveIfReference(implRef);
                        if (isImplementationType(resolvedImpl)) {
                            allCompoundMethods.push(...resolvedImpl.methods);
                        }
                    }
                    operatorMethods = allCompoundMethods.filter(m => m.names.includes(underlyingOp));
                } else {
                    const leftIface = this.typeUtils.asInterfaceType(leftType);
                    if (leftIface) {
                        operatorMethods = leftIface.methods.filter(m => m.names.includes(underlyingOp));
                    }
                }

                // `+=` on a string joins text: a number, a bool or an enum is converted (2.9.6)
                if (underlyingOp === '+' && isStringType(this.typeUtils.resolveIfReference(leftType))) {
                    const right = this.typeUtils.resolveIfReference(rightType);
                    if (isStringConcatenationType(right) || valUtils.isNumericType(right) || right.kind === TypeKind.Bool || isEnumType(right)) {
                        return;
                    }
                }

                if (isClassType(leftType) || this.typeUtils.asInterfaceType(leftType)) {
                    // An operator method call with no method to select is reported where it is typed (3.4.2, 3.9)
                    if (this.typeProvider.operatorFailure(node)) return;
                    if (operatorMethods.length === 0) {
                        const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                        accept('error',
                            `Compound assignment '${node.op}' error: '${leftType.toString()}' does not implement operator '${underlyingOp}'`,
                            {
                                node,
                                code: errorCode
                            }
                        );
                        return;
                    }

                    // A method with its own type parameters is instantiated by the right operand (2.6.5)
                    const hasMatchingOverload = this.checkGenericOperatorMethod(node, leftOriginalRef, underlyingOp, [rightType], accept, [node.right]) ||
                        operatorMethods.some(method => {
                            if (method.parameters.length !== 1) {
                                return false;
                            }
                            const paramType = this.typeUtils.argumentReceiver(rightType, method.parameters[0], method.parameters[0].type);
                            return this.isTypeCompatible(rightType, paramType).success;
                        });

                    if (!hasMatchingOverload) {
                        const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                        const availableOverloads = operatorMethods
                            .map(m => `${underlyingOp}(${m.parameters.map(p => p.type.toString()).join(', ')})`)
                            .join(' or ');
                        accept('error',
                            `Compound assignment '${node.op}' error: '${leftType.toString()}' has operator '${underlyingOp}', but none match the right operand type '${rightType.toString()}'. Available: ${availableOverloads}`,
                            {
                                node,
                                code: errorCode
                            }
                        );
                        return;
                    }

                    // The method the operands select (3.4.2, 3.9), as for `left op right`
                    const selection = this.typeProvider.operatorSelection(node);
                    const resultType = selection?.outcome.kind === 'resolved' ? selection.result : undefined;

                    if (resultType) {
                        // Slot-assignability against the declared LHS type, not the
                        // narrowed read-side type — narrowing affects reads, not writes.
                        const lhsSlotType = this.typeUtils.resolveIfReference(this.typeProvider.inferLHSType(node.left));
                        const assignableResult = this.isTypeCompatible(resultType, lhsSlotType);
                        if (!assignableResult.success) {
                            const errorCode = ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH;
                            const errorMsg = assignableResult.message
                                ? `Compound assignment '${node.op}' error: ${assignableResult.message}`
                                : `Compound assignment '${node.op}' error: Operator '${underlyingOp}' returns '${resultType.toString()}', which is not assignable to '${lhsSlotType.toString()}'`;
                            accept('error', errorMsg, {
                                node,
                                code: errorCode
                            });
                        }
                    }

                    return;
                }
                this.checkOperands(node, underlyingOp, leftType, rightType, leftOriginalRef, leftOriginalDecl, accept);
                return;
            }

            // Standard assignment validation for plain '='.
            // Slot-assignability uses the declared LHS type — narrowing affects
            // reads, not writes.
            const lhsSlotType = this.typeUtils.resolveIfReference(this.receivingSlotType(node.left));
            const held = this.heldConstType(node.right);
            if (held) rightType = this.typeUtils.resolveDeepIfReference(held);
            const compatResult = this.valueFits(node.right, lhsSlotType, rightType);
            if (!compatResult.success) {
                // a const the fit would drop is mutability.const-escape (3.7.1)
                const errorCode = returnMismatchCode(ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH, compatResult.message, this.typeUtils, rightType, lhsSlotType);
                const errorMsg = compatResult.message
                    ? `Assignment error: ${compatResult.message}`
                    : `Cannot assign type '${rightType.toString()}' to type '${lhsSlotType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.right,
                    code: errorCode
                });
            }
            return;
        }

        // A nullable value is no operand of an arithmetic, bitwise or ordering operator
        // (2.9.3, expr.nullable-operand): one error for the expression, then its other rules are
        // judged on the unwrapped operands. `==`, `!=`, `&&`, `||` and `??` take it as it is.
        const exemptOps = ['==', '!=', '&&', '||', '??'];
        const nullable = isNullableType(leftType) ? leftType : isNullableType(rightType) ? rightType : undefined;
        if (!exemptOps.includes(node.op) && nullable) {
            this.reportNullableOperand(node, node.op, nullable, accept);
            if (['<', '>', '<=', '>='].includes(node.op)) return;
            if (isNullableType(leftType)) {
                const base = leftType.baseType;
                leftOriginalRef = base;
                leftOriginalDecl = isReferenceType(base) && ast.isTypeDeclaration(base.declaration) ? base.declaration : undefined;
                leftType = this.typeUtils.resolveDeepIfReference(base);
            }
            if (isNullableType(rightType)) rightType = this.typeUtils.resolveDeepIfReference(rightType.baseType);
        }

        this.checkOperands(node, node.op, leftType, rightType, leftOriginalRef, leftOriginalDecl, accept);
    }

    /** One error for a nullable operand of an operator that needs its value (2.9.3, expr.nullable-operand). */
    private reportNullableOperand(node: AstNode, op: string, nullable: NullableTypeDescription, accept: ValidationAcceptor): void {
        const what = isAssignmentOperator(op) ? `Compound assignment '${op}'` : `Operator '${op}'`;
        accept('error', this.typeUtils.isTypeBasic(nullable.baseType)
            ? `${what} cannot be applied to ${isAssignmentOperator(op) ? '' : 'unnarrowed '}nullable basic type '${nullable.toString()}'. ` +
              `Use a null check (if x != null) or nullish coalescing (??) to narrow the type first.`
            : `${what} cannot be applied to the nullable value of type '${nullable.toString()}'. Unwrap it first with '!', '??' or a null check.`,
        { node, code: ErrorCode.TC_NULLABLE_BNT_UNNARROWED_OP });
    }

    /** Both are arrays of integers, of any widths. */
    private rawBufferFit(actual: TypeDescription, expected: TypeDescription): boolean {
        const element = (type: TypeDescription): TypeDescription | undefined => {
            const resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(type));
            return isArrayType(resolved) ? this.typeUtils.resolveDeepIfReference(resolved.elementType) : undefined;
        };
        const from = element(actual);
        const to = element(expected);
        return !!from && !!to && isIntegerType(from) && isIntegerType(to);
    }

    /**
     * `x[i] op= v` on a class or a struct prototype is `x[i] = x[i] op v`: the operator's result
     * is the value `[]=` stores and must fit its value parameter (2.9.24). True when reported.
     */
    private checkCompoundIndexResult(node: ast.BinaryExpression, op: string, leftType: TypeDescription, rightType: TypeDescription,
                                     accept: ValidationAcceptor): boolean {
        if (!ast.isIndexAccess(node.left) || isErrorType(leftType) || isErrorType(rightType)) return false;
        const receiver = this.typeProvider.getType(node.left.expr);
        const arity = (node.left.indexes?.length ?? 0) + 1;
        const setters = this.operatorMethodsOf(receiver, '[]=').filter(m => m.parameters.length === arity && !(m.genericParameters?.length));
        if (setters.length === 0) return false;
        const result = this.typeProvider.resolveOperatorResultType(op, leftType, rightType, node);
        if (!result || isErrorType(result)) return false;
        const fits = setters.some(m => this.isTypeCompatible(result, this.typeUtils.argumentReceiver(result, m.parameters[arity - 1], m.parameters[arity - 1].type)).success);
        if (fits) return false;
        accept('error', `Compound assignment '${node.op}' error: Operator '${op}' gives '${result.toString()}', which '[]=' of '${receiver.toString()}' does not store (its value parameter is '${setters[0].parameters[arity - 1].type.toString()}')`,
            { node, code: ErrorCode.TC_INDEX_SET_TYPE_MISMATCH });
        return true;
    }

    /**
     * The values of an `if`, `match` or `select` expression that have no common type are each
     * checked against the type its context gives, which is then its type (2.9.20): a value
     * that does not fit is a mismatch where it is written.
     */
    checkBranchesAgainstTarget = (node: ast.ConditionalExpression | ast.MatchExpression | ast.SelectExpression, accept: ValidationAcceptor): void => {
        const target = this.typeProvider.branchesTarget(node);
        if (!this.typeProvider.isBranchesTarget(target)) return;
        const values = this.typeProvider.branchValues(node);
        const types = values.map(v => this.typeProvider.getType(v));
        if (types.some(t => isErrorType(t) && t.message === '__recursion_placeholder__')) return;
        if (!isErrorType(this.typeProvider.commonTypeOfValues(values, types))) return;
        values.forEach((value, i) => {
            if (isErrorType(types[i]) || isNeverType(this.typeUtils.resolveIfReference(types[i]))) return;
            const fit = this.typeProvider.isValueAssignable(value, target, types[i]);
            if (fit.success) return;
            accept('error', `This value does not fit the expected type '${target.toString()}'${fit.message ? `: ${fit.message}` : ''}`,
                { node: value, code: returnMismatchCode(ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH, fit.message, this.typeUtils, types[i], target) });
        });
    };

    /** A select send offers a value that fits the endpoint's message type (2.9.27). */
    checkSelectSendValue = (node: ast.SelectSendCase, accept: ValidationAcceptor): void => {
        if (!node.value) return;
        const message = this.typeProvider.selectSendMessageType(node);
        if (!message || isErrorType(message) || containsGenericType(message) && !isGenericType(message)) return;
        const actual = this.typeProvider.getType(node.value);
        if (isErrorType(actual)) return;
        const fit = this.typeProvider.isValueAssignable(node.value, message, actual);
        if (fit.success) return;
        accept('error', `Select send error: ${fit.message ?? `'${actual.toString()}' does not fit the message type '${message.toString()}'`}`,
            { node: node.value, code: ErrorCode.TC_SELECT_SEND_TYPE_MISMATCH });
    }

    /**
     * The type an assignment target receives: its declared slot type, made const for a
     * `let const` attribute, which `init` fills with mutable and read-only references alike
     * (3.1.17: "an effective read-only receiving type").
     */
    private receivingSlotType(left: ast.Expression): TypeDescription {
        const slot = this.typeProvider.inferLHSType(left);
        const element = ast.isMemberAccess(left) ? left.element?.ref : undefined;
        if (ast.isClassAttributeDecl(element) && element.isConst && !element.isStatic && !this.typeUtils.hasConstAlternative(slot) &&
            this.isConstGuardedType(slot)) {
            return this.typeFactory.createConstType(slot);
        }
        return slot;
    }

    /**
     * `x[i] op= v` on a class, a prototype or an interface is `x[i] = x[i] op v` (2.9.24): the
     * indices and the operator's result are the arguments of a `[]=` (or `[-]=`) method, and
     * one must take them (type.mismatch otherwise). True when the receiver has such a setter.
     */
    private checkCompoundIndexSetter(node: ast.BinaryExpression, leftType: TypeDescription, rightType: TypeDescription, accept: ValidationAcceptor): boolean {
        const left = node.left;
        if (!ast.isIndexAccess(left) && !ast.isReverseIndexAccess(left)) return false;
        const store = this.indexStore(left);
        if (!store) return false;
        const op = node.op.substring(0, node.op.length - 1);
        if (isErrorType(leftType) || isErrorType(rightType)) return true;
        // the element's operator is a call of its own: one with type parameters is instantiated by the right operand (2.6.5)
        this.checkGenericOperatorMethod(node, this.typeProvider.getType(node.left), op, [rightType], accept, [node.right]);
        const result = this.typeProvider.resolveOperatorResultType(op, leftType, rightType, node) ?? leftType;
        if (isErrorType(result) || store.fits(result)) return true;
        accept('error', `Compound assignment '${node.op}' error: no '${store.setter}' of '${store.receiver.toString()}' takes (${[...store.indexTypes, result].map(t => t.toString()).join(', ')}), ` +
            `the indices and the result of '${op}'.`, { node, code: ErrorCode.TC_INDEX_SET_TYPE_MISMATCH });
        return true;
    }

    /**
     * The `[]=` (or `[-]=`) methods that store a value back through `left` on a class, a
     * prototype or an interface (2.9.24): `fits` tells whether one takes the indices and the
     * value. Undefined for an array, a string, a type parameter, or a receiver with no such
     * method taking these indices.
     */
    private indexStore(left: ast.IndexAccess | ast.ReverseIndexAccess) {
        const receiver = this.typeProvider.getType(left.expr);
        const resolved = this.typeUtils.resolveIfReference(receiver);
        if (isArrayType(resolved) || isStringType(resolved) || isGenericType(resolved)) return undefined;
        const setter = ast.isIndexAccess(left) ? '[]=' : '[-]=';
        const indexes = ast.isIndexAccess(left) ? left.indexes : [left.index];
        // the indices fill the leading index parameters, the ones left out have defaults, and the value is the last (2.5.3)
        const candidates = this.operatorMethodsOf(receiver, setter).filter(m => m.parameters.length >= indexes.length + 1 &&
            m.parameters.slice(indexes.length, -1).every(p => p.hasDefault));
        if (candidates.length === 0) return undefined;
        const indexTypes = indexes.map(i => this.typeProvider.getType(i));
        // a prototype's parameters are seen with the struct's type arguments (2.8)
        const substitutions = this.receiverSubstitutions(receiver);
        const fits = (value: TypeDescription) => candidates.some(m => {
            let params = m.parameters.map(p => substitutions.size > 0 ? this.typeUtils.substituteGenerics(p.type, substitutions) : p.type);
            if ((m.genericParameters?.length ?? 0) > 0) {
                const inferred = this.typeProvider.inferGenericsFromArguments(m.genericParameters.map(g => g.name), params, [...indexTypes, value]);
                if ([...inferred.values()].some(t => isNeverType(t))) return false;
                params = params.map(p => this.typeUtils.substituteGenerics(p, inferred));
            }
            const receiving = (type: TypeDescription, i: number) => this.typeUtils.argumentReceiver(type, m.parameters[i], params[i]);
            return indexes.every((index, i) => this.typeProvider.isValueAssignable(index, receiving(indexTypes[i], i), indexTypes[i]).success) &&
                this.isTypeCompatible(value, receiving(value, params.length - 1)).success;
        });
        return { receiver, setter, indexTypes, fits };
    }

    /**
     * `x[i]++`, `--x[i]` on a class, a prototype or an interface are three steps (2.9.24,
     * 2.9.14): `[]`, the step on its result, `[]=` with the indices and the step's result. A
     * receiver with `[]` and no `[]=` cannot be stepped through an index (expr.bad-operand);
     * the indices and the result must fit a `[]=` (type.mismatch). True when reported.
     */
    private reportStepThroughIndex(node: ast.PostfixOp | ast.UnaryExpression, accept: ValidationAcceptor): boolean {
        const left = node.expr;
        if (!ast.isIndexAccess(left) && !ast.isReverseIndexAccess(left)) return false;
        const receiver = this.typeProvider.getType(left.expr);
        const getter = ast.isIndexAccess(left) ? '[]' : '[-]';
        if (this.operatorMethodsOf(receiver, getter).length > 0 && this.operatorMethodsOf(receiver, `${getter}=`).length === 0) {
            accept('error', `Step '${node.op}' error: '${receiver.toString()}' defines '${getter}' but not '${getter}=', so the result cannot be stored back.`, {
                node,
                code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
            });
            return true;
        }
        const store = this.indexStore(left);
        const result = this.typeProvider.getType(node);
        if (!store || isErrorType(result) || isErrorType(this.typeProvider.getType(left)) || store.fits(result)) return false;
        accept('error', `Step '${node.op}' error: no '${store.setter}' of '${store.receiver.toString()}' takes (${[...store.indexTypes, result].map(t => t.toString()).join(', ')}), ` +
            `the indices and the result of '${node.op}'.`, { node, code: ErrorCode.TC_INDEX_SET_TYPE_MISMATCH });
        return true;
    }

    /**
     * The operands of `left op right`, and of a compound assignment `left op= right` (2.9.3,
     * 2.9.6, 2.9.24): an operator method of the left operand's class, interface or struct
     * prototype, a type parameter's constraint, or the built-in operator for numbers and text.
     */
    private checkOperands(node: ast.BinaryExpression, op: string, leftType: TypeDescription, rightType: TypeDescription,
                          leftOriginalRef: TypeDescription, leftOriginalDecl: ast.TypeDeclaration | undefined, accept: ValidationAcceptor): void {
        if (isNeverType(leftType) || isNeverType(rightType)) return;
        // An operator method call with no method to select is reported where it is typed (3.4.2, 3.9)
        if (this.typeProvider.operatorFailure(node)) return;
        // A const operand has the operators of its type; whether it may call one is a matter of permissions (3.7).
        if (isConstType(leftType)) {
            leftOriginalRef = this.typeUtils.accessType(leftOriginalRef);
            leftOriginalDecl = isReferenceType(leftOriginalRef) && ast.isTypeDeclaration(leftOriginalRef.declaration) ? leftOriginalRef.declaration : undefined;
            leftType = this.typeUtils.resolveDeepIfReference(leftOriginalRef);
        }
        // Check if LEFT operand is a class/interface with operator overload
        // Operator overloading is left-associative: only LHS defines the operator
        // Note: Assignment operators are handled above, so we only deal with arithmetic/comparison here
        // Example: Vector + Vector → check if Vector has fn +(Vector)
        // Example: Vector + u32 → check if Vector has fn +(u32)
        // Example: Vector + string → error if no fn +(string) defined
        // Equality is built in and compares identity; it has no operator method (2.9.4).
        const equality = op === '==' || op === '!=';
        if (isClassType(leftType) && !equality) {
            // Find all methods with this operator name (including from impls)
            const allMethods: MethodType[] = [...leftType.methods];
            for (const implRef of leftType.implementations) {
                const resolvedImpl = this.typeUtils.resolveIfReference(implRef);
                if (isImplementationType(resolvedImpl)) {
                    allMethods.push(...resolvedImpl.methods);
                }
            }
            const operatorMethods = allMethods.filter(m => m.names.includes(op));
            
            if (operatorMethods.length > 0) {
                // Validate that there's a matching overload for the RHS type
                const hasMatchingOverload = operatorMethods.some(method => {
                    if (method.parameters.length !== 1) {
                        return false;
                    }
                    const paramType = this.typeUtils.argumentReceiver(rightType, method.parameters[0], method.parameters[0].type);
                    const compatResult = this.isTypeCompatible(rightType, paramType);
                    return compatResult.success;
                });
                
                if (this.checkGenericOperatorMethod(node, leftOriginalRef, op, [rightType], accept, [node.right])) return;
                if (!hasMatchingOverload) {
                    const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                    const availableOverloads = operatorMethods
                        .map(m => `${op}(${m.parameters.map(p => p.type.toString()).join(', ')})`)
                        .join(' or ');
                    accept('error',
                        `Binary operator '${op}' error: Class '${leftType.toString()}' has operator overloads, but none match the right operand type '${rightType.toString()}'. Available: ${availableOverloads}`,
                        {
                            node,
                            code: errorCode
                        }
                    );
                }
                
                return;
            }
            else {
                if (op === '+' && isStringConcatenationType(rightType)) {
                    accept('error', `String concatenation error: '${leftType.toString()}' has no text form and does not implement operator '+'.`,
                        { node, code: ErrorCode.TC_CONCATENATION_ERROR });
                    return;
                }
                const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                accept('error',
                    `Binary operator '${op}' error: Class '${leftType.toString()}' does not implement operator '${op}'`,
                    {
                        node,
                        code: errorCode
                    }
                );
                return;
            }
        }

        // Check if LEFT operand is an interface with operator methods
        const leftInterface = this.typeUtils.asInterfaceType(leftType);
        if (leftInterface) {
            const operatorMethods = this.typeUtils.collectAllInterfaceMethods(leftInterface).filter(m => m.names.includes(op));
            if (operatorMethods.length > 0) {
                const hasMatchingOverload = operatorMethods.some(method => {
                    if (method.parameters.length !== 1) {
                        return false;
                    }
                    // Self denotes the operand's own type; whether the call may use a Self
                    // parameter through an interface is interface.self-call (3.1.19).
                    const paramType = this.typeUtils.argumentReceiver(rightType, method.parameters[0],
                        this.typeUtils.specializeMethodSlot(method.parameters[0].type, leftInterface, method));
                    return this.isTypeCompatible(rightType, paramType).success;
                });

                if (!hasMatchingOverload) {
                    const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                    const availableOverloads = operatorMethods
                        .map(m => `${op}(${m.parameters.map(p => p.type.toString()).join(', ')})`)
                        .join(' or ');
                    accept('error',
                        `Binary operator '${op}' error: Interface '${leftType.toString()}' has operator overloads, but none match the right operand type '${rightType.toString()}'. Available: ${availableOverloads}`,
                        {
                            node,
                            code: errorCode
                        }
                    );
                }
                return;
            }
        }
        
        // Check if LEFT operand is a struct type with a prototype that defines this operator.
        // Use leftOriginalDecl (captured before resolveIfReference) so prototype lookup
        // respects alias identity: `prototype Z` is only found for `z: Z`, not `v: Vec2`.
        const deepLeftType = this.typeUtils.resolveDeepIfReference(leftType);
        const deepRightType = this.typeUtils.resolveDeepIfReference(rightType);
        if (isStructType(deepLeftType) && leftOriginalDecl) {
            const proto = this.typeProvider.getStructPrototypeMethods(leftOriginalDecl);
            if (proto) {
                const operatorMethods = proto.methods.filter(m => m.names.includes(op));
                if (operatorMethods.length > 0) {
                    if (this.checkGenericOperatorMethod(node, leftOriginalRef, op, [rightType], accept, [node.right])) return;
                    // Build generic substitutions from the original reference type
                    // e.g., GVec<f32> → {T: f32} so that +(GVec<T>) becomes +(GVec<f32>)
                    let structGenSubs: Map<string, TypeDescription> | undefined;
                    if (isReferenceType(leftOriginalRef) && leftOriginalRef.genericArgs.length > 0 &&
                        leftOriginalDecl.genericParameters?.length) {
                        structGenSubs = new Map();
                        const refArgs = leftOriginalRef.genericArgs;
                        leftOriginalDecl.genericParameters.forEach((param, i) => {
                            if (i < refArgs.length) {
                                structGenSubs!.set(param.name, refArgs[i]);
                            }
                        });
                    }

                    const hasMatchingOverload = operatorMethods.some(method => {
                        if (method.parameters.length !== 1) return false;
                        let paramType = method.parameters[0].type;
                        if (structGenSubs && structGenSubs.size > 0) {
                            paramType = this.typeUtils.substituteGenerics(paramType, structGenSubs);
                        }
                        return this.isTypeCompatible(deepRightType, this.typeUtils.argumentReceiver(rightType, method.parameters[0], paramType)).success;
                    });
                    if (!hasMatchingOverload) {
                        const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
                        const availableOverloads = operatorMethods
                            .map(m => {
                                let params = m.parameters.map(p => {
                                    let pt = p.type;
                                    if (structGenSubs && structGenSubs.size > 0) {
                                        pt = this.typeUtils.substituteGenerics(pt, structGenSubs);
                                    }
                                    return pt.toString();
                                }).join(', ');
                                return `${op}(${params})`;
                            })
                            .join(' or ');
                        accept('error',
                            `Binary operator '${op}' error: Struct prototype has operator overloads, but none match the right operand type '${rightType.toString()}'. Available: ${availableOverloads}`,
                            { node, code: errorCode }
                        );
                    }
                    return;
                }
            }
        }

        if (this.checkGenericBinaryOperator(node, op, leftType, rightType, accept)) {
            return;
        }

        // Skip validation if either side is an error type (already reported or placeholder)
        if (leftType.kind === TypeKind.Error || rightType.kind === TypeKind.Error) {
            return;
        }

        const leftNumeric = this.numericOperandType(leftType);
        const rightNumeric = this.numericOperandType(rightType);

        // Special handling for + operator (supports strings and numeric types)
        if (op === '+') {
            const leftIsStringLike = leftType.kind === TypeKind.String || leftType.kind === TypeKind.StringLiteral || leftType.kind === TypeKind.StringEnum;
            const rightIsStringLike = rightType.kind === TypeKind.String || rightType.kind === TypeKind.StringLiteral || rightType.kind === TypeKind.StringEnum;

            // String concatenation: string-like + anything
            if (leftIsStringLike || rightIsStringLike) {
                // Skip validation if either operand is a generic type
                // Generic types will be validated when instantiated with concrete types
                if (isGenericType(leftType) || isGenericType(rightType)) {
                    return;
                }

                const convertibleTypes = [
                    TypeKind.String, TypeKind.StringLiteral, TypeKind.StringEnum,
                    TypeKind.Bool,
                    TypeKind.Uint, TypeKind.Int, TypeKind.Byte,
                    TypeKind.F32, TypeKind.F64, TypeKind.Enum
                ];

                if (isOpaqueType(leftType) || isOpaqueType(rightType)) {
                    accept('error', `Operator '+' error: an opaque handle has no text form and takes no operator but '==' and '!='.`, {
                        node,
                        code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
                    });
                    return;
                }
                // a tuple operand is reported as a tuple not taken apart; nothing follows from it (Appendix A)
                if (isTupleType(leftType) || isTupleType(rightType)) return;
                if (!convertibleTypes.includes(leftType.kind) || !convertibleTypes.includes(rightType.kind)) {
                    const errorCode = ErrorCode.TC_CONCATENATION_ERROR;
                    accept('error', `String concatenation error: Cannot concatenate incompatible types '${leftType.toString()}' and '${rightType.toString()}'. Types must be convertible to string.`, {
                        node,
                        code: errorCode
                    });
                }
                return;
            }

            if (leftNumeric && rightNumeric) {
                this.reportMixedNumericOperands(node, op, leftNumeric, rightNumeric, accept);
                return;
            }

            if (this.isNonNumericScalar(leftType) || this.isNonNumericScalar(rightType)) {
                this.reportBadOperand(node, op, leftType, rightType, accept);
                return;
            }

            const errorCode = ErrorCode.TC_BINARY_OP_INCOMPATIBLE_TYPES;
            accept('error', `Binary operator '+' error: Requires numeric or string operands, but got '${leftType.toString()}' and '${rightType.toString()}'`, {
                node,
                code: errorCode
            });
            return;
        }

        // Arithmetic, bitwise and shift operators (excluding +): both sides take one numeric type
        const arithmeticOps = ['-', '*', '/', '%', '<<', '>>', '&', '|', '^'];
        if (arithmeticOps.includes(op)) {
            if (!leftNumeric || !rightNumeric) {
                this.reportBadOperand(node, op, leftType, rightType, accept);
                return;
            }

            // `%` on floats is the floating-point remainder; the bitwise operators take integers only.
            const bitwiseOps = ['<<', '>>', '&', '|', '^'];
            if (bitwiseOps.includes(op) && (isFloatType(leftNumeric) || isFloatType(rightNumeric))) {
                const floatType = isFloatType(leftNumeric) ? leftType : rightType;
                accept('error', `Bitwise operator '${op}' takes integers only, but got the floating-point type '${floatType.toString()}'.`, {
                    node,
                    code: ErrorCode.TC_BITWISE_FLOAT
                });
                return;
            }

            this.reportMixedNumericOperands(node, op, leftNumeric, rightNumeric, accept);
            return;
        }

        // Ordering operators: two numbers of one type, or two values of the same enum
        const orderingOps = ['<', '>', '<=', '>='];
        if (orderingOps.includes(op)) {
            const leftEnum = isEnumType(leftType);
            const rightEnum = isEnumType(rightType);
            if (leftEnum && rightEnum) {
                if (!this.typeUtils.areTypesEqual(leftType, rightType).success) {
                    accept('error', `Comparison error: Cannot order values of two different enums '${leftType.toString()}' and '${rightType.toString()}'.`, {
                        node,
                        code: ErrorCode.TC_COMPARISON_INCOMPATIBLE_TYPES
                    });
                }
                return;
            }
            if (this.isNumberType(leftType) && this.isNumberType(rightType)) {
                this.reportMixedNumericOperands(node, op, leftType, rightType, accept);
                return;
            }
            this.reportBadOperand(node, op, leftType, rightType, accept);
            return;
        }

        // Equality operators: operands must be related
        if (op === '==' || op === '!=') {
            if (this.isNumberType(leftType) && this.isNumberType(rightType)) {
                this.reportMixedNumericOperands(node, op, leftType, rightType, accept);
                return;
            }
            if (valUtils.isNumericType(leftType) && valUtils.isNumericType(rightType) &&
                !isEnumType(leftType) && !isEnumType(rightType)) {
                return;
            }

            // Otherwise, require exact type compatibility
            const rightToLeft = this.isTypeCompatible(rightType, leftType);
            const leftToRight = this.isTypeCompatible(leftType, rightType);
            if (!rightToLeft.success && !leftToRight.success) {
                const errorCode = ErrorCode.TC_COMPARISON_INCOMPATIBLE_TYPES;
                if (isOpaqueType(leftType) && isOpaqueType(rightType)) {
                    accept('warning', `Comparison warning: Comparing potentially incompatible types '${leftType.toString()}' and '${rightType.toString()}'. This may not behave as expected.`, {
                        node,
                        code: errorCode
                    });
                    return;
                }
                accept('error', `Comparison error: Values of the unrelated types '${leftType.toString()}' and '${rightType.toString()}' can never be equal.`, {
                    node,
                    code: errorCode
                });
            }
        }
    }

    /**
     * `x == null` or `x != null` (either side `null`): true when it is such a test. It is
     * reported when neither side's type takes the other's, that is when `x` is never null
     * here. A type parameter, `any` or an error type is not judged.
     */
    private checkNullTest(node: ast.BinaryExpression, leftType: TypeDescription, rightType: TypeDescription, accept: ValidationAcceptor): boolean {
        const left = this.typeUtils.resolveDeepIfReference(leftType);
        const right = this.typeUtils.resolveDeepIfReference(rightType);
        if (left.kind !== TypeKind.Null && right.kind !== TypeKind.Null) return false;
        const open = (t: TypeDescription) => {
            const base = isNullableType(t) ? this.typeUtils.resolveDeepIfReference(t.baseType) : t;
            return isGenericType(base) || isErrorType(base) || base.kind === TypeKind.Any || isNeverType(base);
        };
        if (open(left) || open(right)) return true;
        if (!this.isTypeCompatible(leftType, rightType).success && !this.isTypeCompatible(rightType, leftType).success) {
            accept('warning', `Decided test: the value is never null here, so comparing it with null is always ${node.op === '!=' ? 'true' : 'false'}.`,
                { node, code: WarningCode.TC_IS_DECIDED });
        }
        return true;
    }

    /** A plain number type: int, uint, byte, f32 or f64. */
    private isNumberType(type: TypeDescription): boolean {
        return isIntegerType(type) || isFloatType(type);
    }

    /**
     * The numeric type an operand has for arithmetic, bitwise and ordering operators: the
     * number itself, or the backing integer of an enum declared with one. An enum without a
     * backing type, and every other type, is not a numeric operand.
     */
    private numericOperandType(type: TypeDescription): TypeDescription | undefined {
        if (this.isNumberType(type)) return type;
        if (isEnumType(type) && type.encoding) return type.encoding;
        return undefined;
    }

    /** Scalars that are not numbers here: bool, enums and opaque handles. */
    private isNonNumericScalar(type: TypeDescription): boolean {
        return type.kind === TypeKind.Bool || isEnumType(type) || isOpaqueType(type);
    }

    /** An unsuffixed numeric literal, possibly negated: it takes the other operand's numeric type. */
    private adaptableLiteral(expr: ast.Expression): 'integer' | 'float' | undefined {
        let e: ast.Expression = expr;
        while (ast.isUnaryExpression(e) && (e.op === '-' || e.op === '+') && !isParenthesized(e)) {
            e = e.expr;
        }
        if (isParenthesized(e)) return undefined;
        if (ast.isIntegerLiteral(e)) {
            return e.value.endsWith('u') || e.value.endsWith('i') ? undefined : 'integer';
        }
        if (ast.isFloatingPointLiteral(e) && !ast.isFloatLiteral(e)) return 'float';
        return undefined;
    }

    /** A literal operand adapts to a numeric type: an integer literal to any number, a float literal to a float. */
    private literalAdaptsTo(expr: ast.Expression, target: TypeDescription): boolean {
        const literal = this.adaptableLiteral(expr);
        if (literal === 'integer') return true;
        if (literal === 'float') return isFloatType(target);
        return false;
    }

    private reportMixedNumericOperands(node: ast.BinaryExpression, op: string, left: TypeDescription, right: TypeDescription, accept: ValidationAcceptor): void {
        if (left.kind === right.kind) return;
        if (this.literalAdaptsTo(node.left, right) || this.literalAdaptsTo(node.right, left)) return;
        accept('error',
            `Operator '${op}' mixes the numeric types '${left.toString()}' and '${right.toString()}'. ` +
            `Numbers never convert implicitly: convert one side with 'as'.`, {
            node,
            code: ErrorCode.TC_MIXED_NUMERIC_OPERANDS
        });
    }

    private reportBadOperand(node: ast.BinaryExpression, op: string, left: TypeDescription, right: TypeDescription, accept: ValidationAcceptor): void {
        const ordering = ['<', '>', '<=', '>='].includes(op);
        const kind = ordering ? 'Ordering' : 'Arithmetic';
        const takes = ordering ? 'two numbers or two values of the same enum' : 'numeric operands';
        const unbackedEnum = [left, right].find(t => isEnumType(t) && !t.encoding);
        const hint = unbackedEnum && !ordering
            ? ` An enum without a backing type is not a numeric operand: declare it 'enum as int' or convert with 'as'.`
            : '';
        accept('error', `${kind} operator '${op}' error: Requires ${takes}, but got '${left.toString()}' and '${right.toString()}'.${hint}`, {
            node,
            code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
        });
    }

    /**
     * Check function call arguments against parameter types.
     *
     * Note: Skip validation for variant constructor calls, as they perform
     * generic inference from arguments. The type provider handles this correctly.
     */
    checkExpandingInstantiation = (node: ast.FunctionCall | ast.NewExpression, accept: ValidationAcceptor): void => {
        const owner = AstUtils.getContainerOfType(node.$container, isFlowFunction);
        // an expanding chain starts at a type parameter of the function holding the call
        if (!owner || this.genericInstances.parameters(owner).length === 0) return;
        const expanding = this.genericInstances.analysisOf(owner).expanding;
        const message = expanding.get(node);
        // a method called on the new instance is refused at the call
        const call = ast.isNewExpression(node) && ast.isMemberAccess(node.$container) && ast.isFunctionCall(node.$container.$container) ? node.$container.$container : undefined;
        if (call && expanding.has(call)) return;
        if (message) accept('error', message, {node, code:ErrorCode.TC_GENERIC_EXPANDING_INSTANTIATION});
    };

    /**
     * `array.resize(length)` without a fill only shrinks or keeps the length; growth known
     * when compiling, a literal array to a larger literal length, is call.argument-count (2.9.16).
     */
    checkResizeGrowth = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        if (!ast.isMemberAccess(node.expr) || node.expr.element?.$refText !== 'resize' || node.args?.length !== 1) return;
        const receiver = node.expr.expr;
        const length = node.args[0];
        if (!ast.isArrayConstructionExpression(receiver) || !ast.isIntegerLiteral(length)) return;
        const values = receiver.values ?? [];
        if (values.some(v => !ast.isExpressionElement(v))) return;
        const target = integerLiteralValue(length.value);
        if (target === undefined || target <= BigInt(values.length)) return;
        accept('error', `resize grows this array from ${values.length} to ${target} elements; growing takes a fill value: resize(length, fill)`,
            { node, code: ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH });
    };

    checkFunctionCall = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        let fnType = this.typeProvider.getType(node.expr);

        // Resolve reference types first
        fnType = this.typeUtils.resolveIfReference(fnType);

        // Only unwrap nullable function types if they come from optional chaining
        // Check if ANY part of the expression chain uses optional chaining (?.)
        if (isNullableType(fnType)) {
            const isFromOptionalChaining = this.hasOptionalChaining(node.expr);
            
            if (isFromOptionalChaining) {
                // Unwrap for validation - arguments still need to be checked
                fnType = fnType.baseType;
            }
            // Otherwise, leave as nullable and validation will continue below
        }

        // A type parameter bounded by a function type is called as that function (2.6.2).
        if (isGenericType(fnType) && fnType.constraint && isFunctionType(this.typeUtils.resolveIfReference(fnType.constraint))) {
            fnType = this.typeUtils.resolveIfReference(fnType.constraint);
        }

        // A coroutine function is called through an instance made with `coro` (2.5.10).
        if (isFunctionType(fnType) && fnType.fnType === 'cfn' && !ast.isSpawnExpression(node.$container)) {
            accept('error', `A coroutine function is not called directly; make an instance with 'coro' and call it.`,
                { node, code: ErrorCode.TC_COROUTINE_DIRECT_CALL });
            return;
        }

        // Handle coroutine instance calls
        if (isCoroutineType(fnType)) {
            const coroutineType = fnType;
            const args = node.args || [];
            
            // Check argument count (accounts for default parameters)
            const coroMinArity = getMinArity(coroutineType.parameters);
            const coroMaxArity = coroutineType.parameters.length;
            if (args.length < coroMinArity || args.length > coroMaxArity) {
                const errorCode = ErrorCode.TC_COROUTINE_CALL_ARG_COUNT_MISMATCH;
                const expected = coroMinArity === coroMaxArity
                    ? `${coroMinArity}`
                    : `${coroMinArity} to ${coroMaxArity}`;
                accept('error', `Coroutine call argument count mismatch: Expected ${expected} argument(s), but got ${args.length}`, {
                    node,
                    code: errorCode
                });
                return;
            }
            
            // Check each argument type
            args.forEach((arg, index) => {
                const expectedType = coroutineType.parameters[index].type;
                const actualType = this.typeProvider.getType(arg);
                
                const compatResult = this.typeProvider.isValueAssignable(arg, expectedType, actualType);
                if (!compatResult.success) {
                    const errorCode = ErrorCode.TC_COROUTINE_CALL_ARG_TYPE_MISMATCH;
                    const errorMsg = compatResult.message
                        ? `Coroutine call argument ${index + 1} type mismatch: ${compatResult.message}`
                        : `Coroutine call argument ${index + 1} type mismatch: Expected '${expectedType.toString()}', but got '${actualType.toString()}'`;
                    accept('error', errorMsg, {
                        node: arg,
                        code: errorCode
                    });
                }
            });
            return;
        }

        if (!isFunctionType(fnType)) {
            // A class's call operator: generic, or with a union-bound argument picked per alternative
            const callee = this.typeProvider.getType(node.expr);
            if (this.checkGenericOperatorMethod(node, callee, '()', (node.args ?? []).map(a => this.typeProvider.getType(a)), accept, node.args ?? [])) return;
            this.unionArgumentDispatch(node, '()', this.receiverMethods(callee, '()'), node.args ?? [], accept);
            return;
        }

        // An overloaded call with a union-constrained generic argument dispatches per
        // union member, so the single linked overload is not the one to check against.
        const unionDispatch = this.typeProvider.resolveUnionOverloadDispatch(node);
        if (unionDispatch?.kind === 'resolved') return;
        if (this.instanceOverloads.deferredToInstances(node)) return;
        if (ast.isMemberAccess(node.expr) && node.expr.element?.$refText &&
            this.unionArgumentDispatch(node, node.expr.element.$refText,
                this.receiverMethods(this.typeProvider.getType(node.expr.expr), node.expr.element.$refText), node.args ?? [], accept) !== 'none') return;
        if (unionDispatch?.kind === 'unmatched') {
            accept('error',
                `No overload of '${unionDispatch.functionName}' accepts '${unionDispatch.member.toString()}', ` +
                `a member of the constraint of '${unionDispatch.generic.name}' (${unionDispatch.generic.constraint?.toString()}). ` +
                `Every member of the union needs a matching overload.`,
                { node, code: ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER });
            return;
        }

        // Validate variant constructor calls
        // Note: Variants do not support overload - each constructor name is unique
        if (isVariantConstructorType(fnType.returnType) && ast.isVariantConstructor(fnType.node)) {
            this.checkVariantConstructorCall(node, fnType, accept);
            return;
        }

        const args = node.args || [];
        const restParameters = this.typeProvider.restCallParameters(node, fnType.parameters);
        if (restParameters === 'argument-count') {
            accept('error', `Function call argument count mismatch: the arguments do not fill the fixed parameters and complete rest groups (got ${args.length})`,
                { node, code: ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH });
            return;
        }
        let paramTypes = restParameters ?? fnType.parameters;
        const genericParams = fnType.genericParameters || [];
        let substitutions: Map<string, TypeDescription> | undefined;

        // Handle explicit generic type arguments
        if (node.genericArgs && node.genericArgs.length > 0) {
            // Check generic argument count
            if (node.genericArgs.length !== genericParams.length) {
                const errorCode = genericParams.length === 0 ? ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS : ErrorCode.TC_FUNCTION_GENERIC_ARG_COUNT_MISMATCH;
                accept('error', `Generic type argument count mismatch: Expected ${genericParams.length} type argument(s), but got ${node.genericArgs.length}`, {
                    node,
                    code: errorCode
                });
                return;
            }

            // Build substitution map: generic parameter name -> concrete type
            substitutions = new Map<string, TypeDescription>();
            genericParams.forEach((param, index) => {
                const concreteType = this.typeProvider.getType(node.genericArgs[index]);
                substitutions!.set(param.name, concreteType);
            });
        }
        // Without explicit type arguments the call's instance is the one inference chose
        // (3.4.3); every argument is checked against it below, none on the strength of
        // another. A call with no instance is reported by inference.
        else if (genericParams.length > 0) {
            const instance = this.typeProvider.instantiateGenericCall(node, fnType);
            // No instance at all: inference reports it. An instance that breaks a bound is
            // still checked against its arguments and operator constraints.
            if (instance.pending || instance.error?.code === ErrorCode.TC_GENERIC_CANNOT_INFER) return;
            substitutions = instance.substitutions;
            const callee = ast.isQualifiedReference(node.expr) ? node.expr.reference?.$refText
                : ast.isMemberAccess(node.expr) ? node.expr.element?.$refText : undefined;
            if (!instance.error && this.reportConstTypeArgument(node, genericParams, paramTypes.map(p => p.type), args, substitutions,
                name => `'${name}'${callee ? ` of '${callee}'` : ''}`, accept)) return;
        }

        // Apply substitutions to parameter types if we have any
        if (substitutions && substitutions.size > 0) {
            const finalSubstitutions = substitutions;
            paramTypes = paramTypes.map(param => ({
                name: param.name,
                type: this.typeUtils.substituteGenerics(param.type, finalSubstitutions),
                isMut: param.isMut,
                hasDefault: param.hasDefault
            }));

            // Fast path: substitutions already built — validate constraints directly
            this.validateOperatorConstraintsAtCallSite(node, finalSubstitutions, accept);
        } else if (ast.isQualifiedReference(node.expr) && (node.expr.genericArgs?.length ?? 0) > 0) {
            // Only invoke fallback when explicit generic args exist but substitutions weren't built
            // (because the type provider already specialized the function type).
            this.validateOperatorConstraintsAtCallSite(node, undefined, accept);
        }

        // Check argument count (accounts for default parameters)
        const fnMinArity = getMinArity(paramTypes);
        const fnMaxArity = paramTypes.length;
        if (args.length < fnMinArity || args.length > fnMaxArity) {
            const errorCode = ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH;
            const expected = fnMinArity === fnMaxArity
                ? `${fnMinArity}`
                : `${fnMinArity} to ${fnMaxArity}`;
            accept('error', `Function call argument count mismatch: Expected ${expected} argument(s), but got ${args.length}`, {
                node,
                code: errorCode
            });
            return;
        }

        // An array's methods keep their arguments in it (`arg_fits_kept`).
        const holder = ast.isMemberAccess(node.expr) ? this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.expr.expr)) : undefined;
        const keptByArray = !!holder && isArrayType(isNullableType(holder) ? this.typeUtils.resolveDeepIfReference(holder.baseType) : holder);

        // Check each argument type (only for provided args)
        args.forEach((arg, index) => {
            const parameter = paramTypes[index];
            const expectedType = parameter.type;
            const actualType = this.heldConstType(arg) ?? this.typeProvider.getType(arg);
            let compatResult = this.valueFits(arg, expectedType, actualType);
            // Ordinary nonmutating invocation can borrow a qualified reference (`arg_receiver`).
            // Result provenance separately preserves the actual argument permission.
            const receiving = this.typeUtils.argumentReceiver(actualType, parameter, expectedType, keptByArray);
            if (!compatResult.success && receiving !== expectedType) compatResult = this.valueFits(arg, receiving, actualType);
            // An array reaches an extern function as a raw buffer: an integer-element array of
            // one width passes where the declaration names another (ffi-core, raw buffers); a
            // read-only one still does not reach a `mut` parameter of no const type.
            if (!compatResult.success && ast.isFFIMethodHeader(fnType.node) && this.rawBufferFit(actualType, expectedType)) {
                if (parameter.isMut && this.typeUtils.hasConstAlternative(actualType) && !this.typeUtils.hasConstAlternative(expectedType)) {
                    accept('error', this.constArgumentMessage(arg, parameter.name, index), { node: arg, code: ErrorCode.TC_CONST_ARGUMENT });
                }
                return;
            }
            if (!compatResult.success) {
                const errorCode = this.constArgumentCode(node, parameter.isMut, actualType, expectedType, compatResult.message) ?? ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH;
                const errorMsg = errorCode === ErrorCode.TC_CONST_ARGUMENT ? this.constArgumentMessage(arg, parameter.name, index)
                    : compatResult.message
                    ? `Function call argument ${index + 1} type mismatch: ${compatResult.message}`
                    : `Function call argument ${index + 1} type mismatch: Expected '${expectedType.toString()}', but got '${actualType.toString()}'`;
                accept('error', errorMsg, {
                    node: arg,
                    code: errorCode
                });
            }
        });
    }
    /** A read-only argument for a `mut` parameter (mutability.const-argument), named by where it is read from. */
    private constArgumentMessage(arg: ast.Expression, parameter: string, index: number): string {
        const source = this.readOnlySource(arg, undefined, 'argument');
        return source
            ? `Cannot pass ${source.description} to the mutable parameter '${parameter}': a 'mut' parameter needs a reference that may be mutated.${provenanceText(source)}`
            : `Function call argument ${index + 1} is const, and the parameter '${parameter}' is 'mut'.`;
    }

    /**
     * The code of an argument that does not fit only because the fit would drop a const, as the
     * compiler's `arg_code`: kept in an array by a built-in array method, mutability.const-escape;
     * a read-only value (not only read-only parts) for a `mut` parameter, mutability.const-argument;
     * otherwise the plain mismatch (undefined).
     */
    private constArgumentCode(call: ast.FunctionCall, isMut: boolean, actual: TypeDescription, expected: TypeDescription,
                              message: string | undefined): ErrorCode | undefined {
        if (mismatchCode(ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH, message) === ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH &&
            !this.typeUtils.discardsOnlyConst(actual, expected)) return undefined;
        const callee = call.expr;
        const stored = ast.isMemberAccess(callee) && ast.isBuiltinSymbolFn(callee.element?.ref) &&
            isArrayType(this.typeUtils.resolveIfReference(this.typeProvider.getType(callee.expr)));
        return stored ? ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE
            : isMut && this.typeUtils.hasConstAlternative(actual) ? ErrorCode.TC_CONST_ARGUMENT : undefined;
    }

    /**
     * Validates variant constructor calls for:
     * 1. Generic parameter count (if explicitly provided)
     * 2. Generic parameter types (if explicitly provided)
     * 3. Argument count
     * 4. Argument types
     * 
     * Note: Variants do NOT support overload - each constructor has a unique name.
     * 
     * Examples:
     * - Option.Some(42u32) → OK
     * - Option.Some<u32>(42u32) → OK (explicit generic)
     * - Option.Some(42u32, 1) → ERROR (wrong arg count)
     * - Option.Some<string>(42u32) → ERROR (explicit generic doesn't match arg type)
     */
    private checkVariantConstructorCall = (node: ast.FunctionCall, fnType: FunctionTypeDescription, accept: ValidationAcceptor): void => {
        const constructorType = fnType.returnType;
        if (!isVariantConstructorType(constructorType)) {
            return; // Should not happen
        }

        // Get the base variant and constructor definition
        const baseVariant = constructorType.baseVariant;
        const constructorDef = baseVariant.constructors.find(
            c => c.name === constructorType.constructorName
        );

        if (!constructorDef) {
            return; // Should not happen - constructor not found
        }

        const args = node.args || [];
        const constructorParams = constructorDef.parameters;

        // Step 1: Validate explicit generic arguments if provided
        if (node.genericArgs && node.genericArgs.length > 0) {
            // Get the variant declaration to check generic parameter count
            // The type the constructor is reached through takes the type arguments (2.5.5):
            // none when it takes no type arguments, as an alias that already gives them all.
            const variantDecl = constructorType.variantDeclaration;
            const written = (ast.isMemberAccess(node.expr) ? this.typeProvider.constructorQualifier(node.expr) : undefined) ?? variantDecl;
            if (!variantDecl || !variantDecl.genericParameters || !written || (written.genericParameters?.length ?? 0) === 0) {
                accept('error', `'${written?.name ?? constructorType.constructorName}' takes no type arguments: its constructor '${constructorType.constructorName}' takes none`, {
                    node,
                    code: ErrorCode.TC_NON_GENERIC_TYPE_WITH_ARGS
                });
                return;
            }

            const expectedGenericCount = written.genericParameters.length;
            const providedGenericCount = node.genericArgs.length;

            if (providedGenericCount !== expectedGenericCount) {
                const errorCode = ErrorCode.TC_VARIANT_CONSTRUCTOR_GENERIC_ARG_COUNT_MISMATCH;
                accept('error', `Variant constructor '${constructorType.constructorName}' expects ${expectedGenericCount} generic argument(s), but got ${providedGenericCount}`, {
                    node,
                    code: errorCode
                });
                return;
            }

            // Build substitution map from explicit generic arguments, which an alias gives in its
            // own parameters: `Reversed.Both<int, string>` with `Reversed<X, Y> = Pair<Y, X>`.
            const explicit = this.variantArguments(written, node.genericArgs.map(a => this.typeProvider.getType(a)), variantDecl);
            if (!explicit) return;
            const substitutions = new Map<string, TypeDescription>();
            variantDecl.genericParameters.forEach((param, i) => substitutions.set(param.name, explicit[i]));

            // Step 2: Validate explicit generic types against argument types
            // Apply substitutions to constructor parameters
            const substitutedParams = constructorParams.map(p => 
                this.typeUtils.substituteGenerics(p.type, substitutions)
            );

            // Check argument count
            if (args.length !== substitutedParams.length) {  // Variant constructors don't support defaults, so exact match
                const errorCode = ErrorCode.TC_VARIANT_CONSTRUCTOR_ARG_COUNT_MISMATCH;
                accept('error', `Variant constructor '${constructorType.constructorName}' expects ${substitutedParams.length} argument(s), but got ${args.length}`, {
                    node,
                    code: errorCode
                });
                return;
            }

            // Check each argument type against substituted parameter type
            args.forEach((arg, index) => {
                const expectedType = substitutedParams[index];
                const actualType = this.typeProvider.getType(arg);

                const compatResult = this.typeProvider.isValueAssignable(arg, expectedType, actualType);
                if (!compatResult.success) {
                    const errorCode = ErrorCode.TC_VARIANT_CONSTRUCTOR_ARG_TYPE_MISMATCH;
                    const errorMsg = compatResult.message
                        ? `Variant constructor '${constructorType.constructorName}' argument ${index + 1} type mismatch: ${compatResult.message}`
                        : `Variant constructor '${constructorType.constructorName}' argument ${index + 1} type mismatch: Expected '${expectedType.toString()}', but got '${actualType.toString()}'`;
                    accept('error', errorMsg, {
                        node: arg,
                        code: errorCode
                    });
                }
            });

            return;
        }

        // Step 3: No explicit generics - just validate argument count and types
        // The type provider will infer generics from arguments

        // Check argument count
        if (args.length !== constructorParams.length) {
            const errorCode = ErrorCode.TC_VARIANT_CONSTRUCTOR_ARG_COUNT_MISMATCH;
            accept('error', `Variant constructor '${constructorType.constructorName}' expects ${constructorParams.length} argument(s), but got ${args.length}`, {
                node,
                code: errorCode
            });
            return;
        }

        // Each argument fits the instance the call creates (3.4.3), none on the strength of another.
        const instance = this.typeProvider.getType(node);
        const variantParams = constructorType.variantDeclaration?.genericParameters ?? [];
        const substitutions = isVariantConstructorType(instance) && instance.genericArgs.length === variantParams.length
            ? new Map(variantParams.map((p, i) => [p.name, instance.genericArgs[i]]))
            : undefined;
        args.forEach((arg, index) => {
            const declared = fnType.parameters[index]?.type ?? constructorParams[index].type;
            const expectedType = substitutions ? this.typeUtils.substituteGenerics(declared, substitutions) : declared;
            const actualType = this.typeProvider.getType(arg);
            if (isErrorType(actualType) || (!substitutions && containsGenericType(expectedType))) return;
            if (this.typeProvider.constructorArgumentFits(arg, expectedType)) return;
            const compatResult = this.typeProvider.isValueAssignable(arg, expectedType, actualType);
            const errorMsg = compatResult.message
                ? `Variant constructor '${constructorType.constructorName}' argument ${index + 1} type mismatch: ${compatResult.message}`
                : `Variant constructor '${constructorType.constructorName}' argument ${index + 1} type mismatch: Expected '${expectedType.toString()}', but got '${actualType.toString()}'`;
            accept('error', errorMsg, { node: arg, code: ErrorCode.TC_VARIANT_CONSTRUCTOR_ARG_TYPE_MISMATCH });
        });
    }

    /**
     * Check return statements against function return type.
     *
     * IMPORTANT: Return statements inside do expressions should NOT be validated
     * against the function's return type. They return values from the do expression itself.
     */
    checkReturnStatement = (node: ast.ReturnStatement, accept: ValidationAcceptor): void => {
        // Check if we're in a do expression first (before checking functions)
        // Do expressions have their own return semantics - returns exit the do block, not the function
        const doExpr = valUtils.getContainingDoExpression(node);
        if (doExpr) {
            // A return leaves the do block, not the function. With an expected type each
            // returned value is checked against it here (2.9.22); without one the do's
            // common type is checked where the do is used.
            // A builder's block checks its message as a whole (2.9.29); a `??` fallback combines
            // with the left side (2.9.2)
            if (ast.isChannelBuilderExpression(doExpr.$container) || this.typeProvider.isCoalesceFallback(doExpr)) return;
            const expected = this.typeProvider.getExpectedType(doExpr);
            if (!node.expr || !expected || isErrorType(expected) || expected.kind === TypeKind.Any || expected.kind === TypeKind.Unset) return;
            // A return no path reaches gives no value; a value whose own error is reported inside it is not checked again
            const block = ast.isBlockStatement(node.$container) ? node.$container : undefined;
            if (block && block.statements.slice(0, block.statements.indexOf(node)).some(s => statementDefinitelyTerminates(s))) return;
            if (AstUtils.streamAst(node.expr).some(n => this.typeProvider.getTypeDiagnostics(n).some(d => d.severity === 'error'))) return;
            const actual = this.typeProvider.getType(node.expr);
            if (isErrorType(actual) || isNeverType(this.typeUtils.resolveIfReference(actual))) return;
            const fit = this.valueFits(node.expr, expected, actual);
            if (fit.success) return;
            accept('error', fit.message ? `Return type mismatch: ${fit.message}` : `Return type mismatch: Expected '${expected.toString()}', but got '${actual.toString()}'`,
                { node: node.expr, code: returnMismatchCode(ErrorCode.TC_RETURN_TYPE_MISMATCH, fit.message, this.typeUtils, this.heldConstType(node.expr) ?? actual, expected) });
            return;
        }
        
        const current = enclosing(node.$container, isFunctionOrMethod);

        const header = ast.isFunctionDeclaration(current) || ast.isLambdaExpression(current) ? current.header
            : ast.isClassMethod(current) || ast.isImplementationMethodDecl(current) ? current.method?.header
            : undefined;

        const contextual = !header?.returnType && ast.isLambdaExpression(current)
            ? this.typeProvider.lambdaContextResult(current) : undefined;
        if (!header || (!header.returnType && !contextual)) {
            return; // No explicit return type
        }

        const expectedReturnType = contextual ?? this.typeProvider.getType(header.returnType!);
        // A result type written without the type arguments its declaration takes is its own error
        // (generic.argument-count, 2.3.4): no value is judged against it.
        const written = header.returnType;
        if (!contextual && ast.isReferenceType(written) && (written.genericArgs?.length ?? 0) === 0) {
            const declared = written.field?.ref;
            if (ast.isTypeDeclaration(declared) && (declared.genericParameters?.length ?? 0) > 0) return;
        }

        if (isNeverType(this.typeUtils.resolveDeepIfReference(expectedReturnType))) {
            accept('error', 'A never function cannot return', {
                node,
                code: ErrorCode.TC_FUNCTION_NEVER_RETURNS
            });
            return;
        }

        if (node.expr) {
            const actualType = this.typeProvider.getType(node.expr);
            // a value whose type keeps the const of what it holds is compared by that type (2.10.2.2)
            const compatResult = this.valueFits(node.expr, expectedReturnType, actualType);
            if (!compatResult.success) {
                const errorCode = returnMismatchCode(ErrorCode.TC_RETURN_TYPE_MISMATCH, compatResult.message, this.typeUtils,
                    this.heldConstType(node.expr) ?? actualType, expectedReturnType);
                // const data read out of a `let const` binding or a global is named by that binding
                const held = errorCode === ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE && this.nonFlatConstSource(node.expr, false)
                    ? this.readOnlySource(node.expr, undefined, 'store') : undefined;
                const errorMsg = held ? this.constResultMessage(held, expectedReturnType)
                    : compatResult.message
                    ? `Return type mismatch: ${compatResult.message}`
                    : `Return type mismatch: Expected '${expectedReturnType.toString()}', but got '${actualType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.expr,
                    code: errorCode
                });
            }
        } else {
            // Return with no value
            if (expectedReturnType.kind !== TypeKind.Void) {
                const errorCode = ErrorCode.TC_RETURN_MISSING_VALUE;
                accept('error', `Missing return value: Function declared to return '${expectedReturnType.toString()}', but return statement has no value`, {
                    node,
                    code: errorCode
                });
            }
        }
    }

    /**
     * Result escape (3.7.1, mutability.const-escape): const data returned through a declared
     * result type that is not const, at the `return` or at the expression body. A `return`
     * inside a `do` expression gives the block's value, which is checked where it ends up.
     */
    checkConstResult = (node: ast.ReturnStatement | ast.FunctionDeclaration | ast.ClassMethod | ast.ImplementationMethodDecl | ast.LambdaExpression, accept: ValidationAcceptor): void => {
        const value = node.expr;
        if (!value) return;
        if (ast.isReturnStatement(node) && valUtils.getContainingDoExpression(node)) return;
        const owner = ast.isReturnStatement(node) ? enclosing(node.$container, isFunctionOrMethod) : node;
        const header = ast.isFunctionDeclaration(owner) || ast.isLambdaExpression(owner) ? owner.header
            : ast.isClassMethod(owner) || ast.isImplementationMethodDecl(owner) ? owner.method?.header
            : undefined;
        if (!header) return;
        const result = header.returnType ? this.typeProvider.getType(header.returnType)
            : ast.isLambdaExpression(owner) ? this.typeProvider.lambdaContextResult(owner) : undefined;
        if (!result || isErrorType(result)) return;
        const finding = this.constResult(value, result);
        if (!finding) return;
        accept('error', this.constResultMessage(finding, result), { node: value, code: ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE });
    }

    private constResultMessage(finding: ReadOnlyFinding, result: TypeDescription): string {
        return `Cannot return ${finding.description} through the result type '${result.toString()}': a result type that is not const ` +
            `does not make const data mutable. Declare the result 'const', or return a value that is not held by a 'let const' or a global.${provenanceText(finding)}`;
    }

    /**
     * Check yield expressions against coroutine yield type.
     */
    /** A yield whose result is several resume inputs is destructured, or stands as a statement (2.5.10). */
    checkYieldInputs = (node: ast.YieldExpression, accept: ValidationAcceptor): void => {
        if (!isTupleType(this.typeProvider.getType(node))) return;
        const parent = node.$container;
        if (ast.isExpressionStatement(parent)) return;
        if (ast.isVariableDeclTupleDestructuring(parent) && parent.initializer === node) return;
        accept('error', 'A yield that receives several inputs is taken apart where it stands: \'let (a, b) = yield x\', or used as a statement.',
            { node, code: ErrorCode.TC_TUPLE_NOT_DESTRUCTURED });
    }

    checkYieldExpression = (node: ast.YieldExpression, accept: ValidationAcceptor): void => {
        const current = enclosing(node.$container, isFunctionOrLambda);

        if (!current) {
            const errorCode = ErrorCode.TC_YIELD_OUTSIDE_COROUTINE;
            accept('error', `Yield outside coroutine: Yield expressions can only be used inside coroutine functions (cfn)`, {
                node,
                code: errorCode
            });
            return;
        }

        // Get fnType from either FunctionDeclaration or LambdaExpression
        const fnType = ast.isFunctionDeclaration(current) ? current.fnType :
                       ast.isLambdaExpression(current) ? current.fnType : undefined;

        if (!fnType) {
            const errorCode = ErrorCode.TC_YIELD_OUTSIDE_COROUTINE;
            accept('error', `Yield outside coroutine: Yield expressions can only be used inside coroutine functions (cfn)`, {
                node,
                code: errorCode
            });
            return;
        }

        // Check if this is a regular function - yield not allowed
        if (fnType !== 'cfn') {
            const errorCode = ErrorCode.TC_YIELD_IN_FUNCTION;
            accept('error', `Yield in regular function: Yield can only be used in coroutines (cfn). Use 'return' in regular functions instead.`, {
                node,
                code: errorCode
            });
            return;
        }

        // Get header from either FunctionDeclaration or LambdaExpression
        const header = ast.isFunctionDeclaration(current) ? current.header :
                       ast.isLambdaExpression(current) ? current.header : undefined;

        if (!header || !header.returnType) {
            return; // No explicit yield type to validate against
        }

        const expectedYieldType = this.typeProvider.getType(header.returnType);

        if (node.expr) {
            const actualType = this.typeProvider.getType(node.expr);
            const compatResult = this.typeProvider.isValueAssignable(node.expr, expectedYieldType, actualType);
            if (!compatResult.success) {
                const errorCode = ErrorCode.TC_YIELD_TYPE_MISMATCH;
                const errorMsg = compatResult.message
                    ? `Yield type mismatch: ${compatResult.message}`
                    : `Yield type mismatch: Expected '${expectedYieldType.toString()}', but got '${actualType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.expr,
                    code: errorCode
                });
            }
        } else {
            // Yield with no value
            if (expectedYieldType.kind !== TypeKind.Void) {
                const errorCode = ErrorCode.TC_YIELD_MISSING_VALUE;
                accept('error', `Coroutine must yield a value of type '${expectedYieldType.toString()}'`, {
                    node,
                    code: errorCode
                });
            }
        }
    }

    /**
     * An expression-bodied lambda with a declared result: the expression fits it (2.5.1).
     * In a block body each `return` and `yield` is checked where it is written.
     */
    checkLambdaExpression = (node: ast.LambdaExpression, accept: ValidationAcceptor): void => {
        if (!node.header.returnType || !node.expr) {
            return;
        }

        const isCoroutine = node.fnType === 'cfn';
        const inferredReturnType = this.typeProvider.getType(node.expr);
        if (isErrorType(inferredReturnType)) {
            return;
        }

        const declaredReturnType = this.typeProvider.getType(node.header.returnType);
        const compatResult = this.isCallableResultCompatible(node, inferredReturnType, declaredReturnType, isCoroutine);
        if (!compatResult.success) {
            const typeKind = isCoroutine ? 'yield' : 'return';
            const errorCode = isCoroutine
                ? mismatchCode(ErrorCode.TC_COROUTINE_YIELD_TYPE_MISMATCH, compatResult.message)
                : returnMismatchCode(ErrorCode.TC_FUNCTION_RETURN_TYPE_MISMATCH, compatResult.message, this.typeUtils, inferredReturnType, declaredReturnType);
            const errorMsg = compatResult.message
                ? `Lambda ${typeKind} type mismatch: ${compatResult.message}`
                : `Lambda ${typeKind} type mismatch: Declared '${declaredReturnType.toString()}', but inferred '${inferredReturnType.toString()}'`;
            accept('error', errorMsg, {
                node: node.expr,
                code: errorCode
            });
        }
    }

    /**
     * TCE177: Reject unary operators on unnarrowed BNT values.
     * `-x`, `~x`, `++x`, `--x` are not allowed when x is an unnarrowed nullable basic type.
     * `!x` and `#x` are exempt (logical not and length).
     */
    checkUnaryBNT = (node: ast.UnaryExpression, accept: ValidationAcceptor): void => {
        const exprType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (this.isNullableOperatorReceiver(exprType, node.op, node)) {
            accept('error',
                `Operator '${node.op}' cannot be applied to the nullable value of type '${exprType.toString()}'. ` +
                `Unwrap it first with '!', '??' or a null check.`,
                { node: node.expr, code: ErrorCode.TC_NULLABLE_BNT_UNNARROWED_OP }
            );
            return;
        }

        const exemptOps = ['!', '#', '+'];
        if (exemptOps.includes(node.op)) return;

        if (isNullableType(exprType) && this.typeUtils.isTypeBasic(exprType.baseType)) {
            accept('error',
                `Unary operator '${node.op}' cannot be applied to unnarrowed nullable basic type '${exprType.toString()}'. ` +
                `Use a null check (if x != null) or nullish coalescing (??) to narrow the type first.`,
                { node: node.expr, code: ErrorCode.TC_NULLABLE_BNT_UNNARROWED_OP }
            );
        }
    }

    /** An operator method is called on a value that is not null (2.9.3). */
    private isNullableOperatorReceiver(type: TypeDescription, op: string, node: AstNode): boolean {
        if (!isNullableType(type) || this.typeUtils.isTypeBasic(type.baseType)) return false;
        return this.typeProvider.resolveOperatorResultType(op, type.baseType, undefined, node) !== undefined;
    }

    /**
     * Operands of unary `-` and `~`: `-` takes a signed number, `~` an integer. An enum
     * without a backing type, an opaque handle, a bool and a string take neither.
     */
    checkUnaryOperand = (node: ast.UnaryExpression, accept: ValidationAcceptor): void => {
        if (this.reportMissingUnaryOperator(node, accept)) return;
        if (node.op !== '-' && node.op !== '~') return;
        // `a[-1u, 0u]`: a leading `-` among several indices is a misread reverse index,
        // reported by the index checks, not a negation.
        const container = node.$container;
        if (node.op === '-' && (ast.isIndexAccess(container) || ast.isIndexSet(container)) &&
            container.indexes.length > 1 && container.indexes[0] === node) return;
        const operandType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (isErrorType(operandType) || isNullableType(operandType)) return;

        const numeric = this.numericOperandType(operandType);
        if (!numeric) {
            if (this.isNonNumericScalar(operandType) || isStringType(operandType)) {
                accept('error', `Unary operator '${node.op}' error: Requires a numeric operand, but got '${operandType.toString()}'.`, {
                    node,
                    code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
                });
            }
            return;
        }
        if (node.op === '~' && isFloatType(numeric)) {
            accept('error', `Bitwise operator '~' takes integers only, but got the floating-point type '${operandType.toString()}'.`, {
                node,
                code: ErrorCode.TC_BITWISE_FLOAT
            });
            return;
        }
        if (node.op === '-' && isIntegerType(numeric) && !numeric.signed) {
            accept('error', `Cannot apply unary minus to unsigned type '${operandType.toString()}'. Convert to a signed type first: -(x as int)`, {
                node,
                code: ErrorCode.TC_UNSIGNED_NEGATION
            });
        }
    }

    /**
     * A unary or step operator on a class, an interface or a struct with a prototype calls
     * its zero-parameter method of that name; `!` without one is the truth test. On a
     * bool, a string, an enum without a backing type or an opaque handle, `+`, `++` and
     * `--` are not defined (2.9.3).
     */
    private reportMissingUnaryOperator(node: ast.UnaryExpression | ast.PostfixOp, accept: ValidationAcceptor): boolean {
        const op = node.op;
        if (!['-', '+', '~', '++', '--'].includes(op)) return false;
        if (ast.isUnaryExpression(node) && op === '-' && (ast.isIndexAccess(node.$container) || ast.isIndexSet(node.$container))) return false;
        const type = this.typeProvider.getType(node.expr);
        const resolved = this.typeUtils.resolveIfReference(type);
        if (isErrorType(resolved) || isNullableType(resolved) || isGenericType(resolved) || isNeverType(resolved)) return false;
        const nominal = isClassType(resolved) || !!this.typeUtils.asInterfaceType(resolved) ||
            (isStructType(this.typeUtils.resolveDeepIfReference(resolved)) && isReferenceType(type));
        const step = op === '++' || op === '--';
        // a step applies to a number or to a type with that operator: a struct without a name,
        // an array, a function value and a tuple have neither
        const scalar = this.isNonNumericScalar(resolved) || isStringType(resolved) ||
            (step && !nominal && (isStructType(resolved) || isArrayType(resolved) || isFunctionType(resolved) || isTupleType(resolved)));
        if (!nominal && !(scalar && (op === '+' || step))) return false;
        if (nominal && this.concreteSupportsUnary(op, type)) return false;
        if (!nominal && this.primitiveSupportsUnary(op, resolved)) return false;
        accept('error', `Operator '${op}' error: '${resolved.toString()}' does not define the operator '${op}'.`, {
            node,
            code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
        });
        return true;
    }

    checkPostfixOperand = (node: ast.PostfixOp, accept: ValidationAcceptor): void => {
        this.reportMissingUnaryOperator(node, accept);
    }

    /**
     * TCE177: Reject postfix operators (++, --) on unnarrowed BNT values.
     */
    checkPostfixBNT = (node: ast.PostfixOp, accept: ValidationAcceptor): void => {
        const exprType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (this.isNullableOperatorReceiver(exprType, node.op, node)) {
            accept('error',
                `Operator '${node.op}' cannot be applied to the nullable value of type '${exprType.toString()}'. ` +
                `Unwrap it first with '!', '??' or a null check.`,
                { node: node.expr, code: ErrorCode.TC_NULLABLE_BNT_UNNARROWED_OP }
            );
            return;
        }
        if (isNullableType(exprType) && this.typeUtils.isTypeBasic(exprType.baseType)) {
            accept('error',
                `Postfix operator '${node.op}' cannot be applied to unnarrowed nullable basic type '${exprType.toString()}'. ` +
                `Use a null check (if x != null) or nullish coalescing (??) to narrow the type first.`,
                { node: node.expr, code: ErrorCode.TC_NULLABLE_BNT_UNNARROWED_OP }
            );
        }
    }

    /**
     * `x++`, `--x` store into their operand like `x = x + 1` (2.9.24): the target rules of
     * `=` apply (assign.const, assign.immutable, mutability.const-write, assign.not-a-target),
     * and a step through an index of a class stores back with `[]=` (`reportStepThroughIndex`).
     * What a class's `++` or `--` method writes is the analysis of permissions'.
     */
    checkStepTarget = (node: ast.PostfixOp | ast.UnaryExpression, accept: ValidationAcceptor): void => {
        if (node.op !== '++' && node.op !== '--') return;
        if (this.reportStepThroughIndex(node, accept)) return;
        const error = this.checkLvalue(node.expr);
        if (error) accept('error', error.message, { node: node.expr, code: error.code });
    }

    /**
     * Const-ness must survive every route into existing mutable-reference storage that the types
     * show (3.7, mutability.const-escape): a read-only value (ConstSources) may not be assigned to a
     * local or `mut` parameter of a mutable type (`x = p`, TCE195), stored (`this.f = p`,
     * `a[i] = p`, pushed or inserted into an array; TCE195) or passed to a `mut` parameter
     * (mutability.const-argument, TCE480). A value typed by a type parameter is a reference
     * unless its constraint proves it basic, so storing one is checked like any other (3.7).
     * What a callee keeps or writes is the analysis of permissions'.
     */
    private reportConstEscape(source: ast.Expression | undefined, target: string, accept: ValidationAcceptor,
                              kind: 'binding' | 'store' | 'argument', fix = '', receivingType?: TypeDescription): void {
        const constSource = this.readOnlySource(source, receivingType, kind === 'argument' ? 'argument' : 'store');
        if (!source || !constSource) return;
        const reason = kind === 'argument' ? `a 'mut' parameter needs a reference that may be mutated.`
            : kind === 'store' ? `a read-only reference can not be stored where it could later be read as mutable.`
            : `a mutable binding needs a reference that may be held mutably.`;
        accept('error',
            `Cannot pass ${constSource.description} to ${target}: ${reason}${provenanceText(constSource)}${fix}`,
            { node: source, code: kind === 'argument' ? ErrorCode.TC_CONST_ARGUMENT : ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE });
    }

    checkConstEscapeByAssignment = (node: ast.BinaryExpression, accept: ValidationAcceptor): void => {
        if (node.op !== '=') return;
        // a `let const` local is never assigned: assign.const reports it. A const attribute
        // is checked: it fixes the field, and its interior stays writable.
        const ref = ast.isQualifiedReference(node.left) ? node.left.reference?.ref : undefined;
        if (ref && ast.isVariableDeclaration(ref) && ref.isConst) return;
        // a local whose type is inferred from a read-only value has that value's const type
        // (`let s = init(p)`), so it may hold another one
        if (ast.isVariableDeclSingle(ref) && !ref.annotation && ref.initializer && this.readOnlySource(ref.initializer, undefined, 'store')) return;
        // a store through a read-only target is refused as a write; its slot is read-only too
        if ((ast.isMemberAccess(node.left) || ast.isIndexAccess(node.left) || ast.isReverseIndexAccess(node.left)) &&
            this.readOnlyWriteError(node.left.expr)) return;
        // anything but a local or parameter outlives the call: `this.f = p`, or bare `f = p` in a method
        const local = ast.isQualifiedReference(node.left) && !ast.isClassAttributeDecl(ref);
        // a local with a `const` type may hold the reference and be assigned again (2.9.24.1);
        // a `mut` parameter has no such form
        const fitsAnnotation = this.typeUtils.isAssignable(this.typeProvider.getType(node.right), this.typeProvider.inferLHSType(node.left)).success;
        const fix = ast.isVariableDeclaration(ref) && fitsAnnotation ? ` Give '${ref.name}' a 'const' type to hold a read-only reference.` : '';
        this.reportConstEscape(node.right, `the mutable target '${node.left.$cstNode?.text ?? 'value'}'`, accept, local ? 'binding' : 'store', fix,
            this.receivingSlotType(node.left));
    }

    /**
     * A literal with an explicit receiving type (an annotation, a parameter, a field, a
     * result type): each value it stores must fit that type's permission (3.7.1, "A fresh
     * container does not imply fresh contents"). Without one the literal infers its type,
     * qualifiers of its parts included (2.10.2.2). A literal inside another literal is part of
     * the outer one's value: the outermost literal is the value that does not fit its receiving
     * type, and the error is reported once, there, as the compiler does.
     */
    checkConstStoreInLiteral = (node: ast.NamedStructConstructionExpression | ast.AnonymousStructConstructionExpression | ast.ArrayConstructionExpression, accept: ValidationAcceptor): void => {
        if (this.isLiteralPart(node)) return;
        const fault = this.literalStoreFault(node);
        if (fault) this.reportStoreFault(fault, node, accept);
    }

    /** Whether `node` is an element or a field value of an enclosing array or struct literal. */
    private isLiteralPart(node: AstNode): boolean {
        const holder = node.$container;
        return (ast.isExpressionElement(holder) && ast.isArrayConstructionExpression(holder.$container)) ||
            (ast.isStructFieldKeyValuePair(holder) && ast.isNamedStructConstructionExpression(holder.$container));
    }

    /** The first read-only part a literal, or a literal inside it, stores where a mutable reference is needed. */
    private literalStoreFault(node: ast.NamedStructConstructionExpression | ast.AnonymousStructConstructionExpression | ast.ArrayConstructionExpression): StoreFault | undefined {
        const parts = ast.isNamedStructConstructionExpression(node)
            ? (node.fields ?? []).filter(ast.isStructFieldKeyValuePair).map(f => ({ expr: f.expr, where: `field '${f.name}' of a new struct` }))
            : ast.isAnonymousStructConstructionExpression(node)
                ? []
                : (node.values ?? []).filter(ast.isExpressionElement).map(v => ({ expr: v.expr, where: 'an element of a new array' }));
        // a literal received as `const T` is read-only with everything it reaches (3.1.29): any part fits
        const holder = this.typeProvider.getExpectedType(node);
        if (holder && isConstType(this.typeUtils.resolveIfReference(holder))) return undefined;
        // an array literal given to a parameter without `mut` is taken in its const form (3.7)
        if (ast.isArrayConstructionExpression(node) && this.unmarkedArgument(node)) return undefined;
        for (const part of parts) {
            const fault = ast.isNamedStructConstructionExpression(part.expr) || ast.isAnonymousStructConstructionExpression(part.expr) ||
                ast.isArrayConstructionExpression(part.expr) ? this.literalStoreFault(part.expr) : this.partStoreFault(part.expr, part.where);
            if (fault) return fault;
        }
        return undefined;
    }

    /** An argument of a call whose parameter has no `mut`; an array's own methods keep their arguments, so not theirs. */
    private unmarkedArgument(arg: ast.Expression): boolean {
        const call = arg.$container;
        if (!ast.isFunctionCall(call)) return false;
        const index = call.args.indexOf(arg);
        if (index < 0) return false;
        if (ast.isMemberAccess(call.expr)) {
            let holder = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(call.expr.expr));
            if (isNullableType(holder)) holder = this.typeUtils.resolveDeepIfReference(holder.baseType);
            if (isArrayType(holder)) return false;
        }
        let fn = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr));
        if (isNullableType(fn)) fn = this.typeUtils.resolveIfReference(fn.baseType);
        const param = isFunctionType(fn) ? fn.parameters[index] : undefined;
        return !!param && !param.isMut;
    }

    private partStoreFault(part: ast.Expression | undefined, where: string): StoreFault | undefined {
        if (!part) return undefined;
        const expected = this.typeProvider.getExpectedType(part);
        if (!expected) return undefined;
        const found = this.readOnlyLiteralPart(part, expected);
        return found && { found, where };
    }

    private reportStoreFault(fault: StoreFault, node: AstNode, accept: ValidationAcceptor): void {
        accept('error',
            `Cannot store ${fault.found.description} in ${fault.where}: a new object holding a reference that may be read-only ` +
            `does not make that reference mutable, and it could later be read as mutable through the new object.${provenanceText(fault.found)}`,
            { node, code: ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE });
    }

    /** A variant constructor call stores its arguments in the new value's payload. */
    private checkConstStoreInVariant(node: ast.FunctionCall, accept: ValidationAcceptor): void {
        const callee = node.expr;
        const ctor = ast.isQualifiedReference(callee) ? callee.reference?.ref : ast.isMemberAccess(callee) ? callee.element?.ref : undefined;
        if (!ast.isVariantConstructor(ctor)) return;
        for (const arg of node.args ?? []) {
            const fault = this.partStoreFault(arg, `the payload of a new '${ctor.name}' value`);
            if (fault) this.reportStoreFault(fault, arg, accept);
        }
    }

    /** `a[i] = v`: the array is not read-only, and a read-only `v` is not stored in an element that allows writes. */
    checkConstEscapeByIndexSet = (node: ast.IndexSet | ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        const baseConstError = this.readOnlyWriteError(node.expr);
        if (baseConstError) {
            accept('error', baseConstError.message, { node: node.expr, code: baseConstError.code });
            return;
        }
        const base = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.expr));
        // the value of a user `[]=` goes to the setter's parameter, not into an element
        if (!isArrayType(base)) return;
        this.reportConstEscape(node.value, `an element of '${node.expr.$cstNode?.text ?? 'array'}'`, accept, 'store', '', base.elementType);
    }

    /** A read-only argument for a `mut` parameter of the callee's signature (mutability.const-argument). */
    checkConstEscapeByMutArgument = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        this.checkConstStoreInVariant(node, accept);
        this.checkConstEscapeByArrayStore(node, accept);
        let fnType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (isNullableType(fnType)) fnType = this.typeUtils.resolveIfReference(fnType.baseType);
        // a coroutine instance is resumed with its function's parameters (2.5.10)
        if (!isFunctionType(fnType) && !isCoroutineType(fnType)) return;
        const instance = isFunctionType(fnType) && fnType.genericParameters.length > 0
            ? this.typeProvider.instantiateGenericCall(node, fnType) : undefined;
        (node.args ?? []).forEach((arg, i) => {
            const param = fnType.parameters[i];
            // a value of a const type does not fit the parameter: the argument's own check reports it
            if (!param?.isMut || ast.isLambdaExpression(arg) || this.typeUtils.hasConstAlternative(this.typeProvider.getType(arg))) return;
            const parameterType = instance && !instance.error && !instance.pending
                ? this.typeUtils.substituteGenerics(param.type, instance.substitutions) : param.type;
            this.reportConstEscape(arg, `the mutable parameter '${param.name}'`, accept, 'argument', '', parameterType);
        });
    }

    /** `xs.push(p)` and `xs.insert(i, p)` keep their value in the array. */
    private checkConstEscapeByArrayStore(node: ast.FunctionCall, accept: ValidationAcceptor): void {
        if (!ast.isMemberAccess(node.expr)) return;
        const method = node.expr.element?.$refText;
        const stored = method === 'push' ? node.args?.[0] : method === 'insert' ? node.args?.[1] : undefined;
        if (!stored) return;
        const receiver = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr.expr));
        if (!isArrayType(receiver)) return;
        this.reportConstEscape(stored, `an element of '${node.expr.expr.$cstNode?.text ?? 'array'}'`, accept, 'store', '', receiver.elementType);
    }

    /** A read-only argument for a `mut` parameter that every `init` the call may run has (mutability.const-argument). */
    checkConstEscapeByMutInitArgument = (node: ast.NewExpression, accept: ValidationAcceptor): void => {
        if (!node.instanceType || !node.args || node.args.length === 0) return;
        const classType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.instanceType));
        if (!isClassType(classType)) return;
        const argCount = node.args.length;
        const inits = classType.methods.filter(m =>
            m.names.includes('init') && argCount >= getMinArity(m.parameters) && argCount <= m.parameters.length);
        if (inits.length === 0) return;
        node.args.forEach((arg, i) => {
            // a value of a const type does not fit the parameter: the selection of the init reports it
            if (ast.isLambdaExpression(arg) || this.typeUtils.hasConstAlternative(this.typeProvider.getType(arg))) return;
            if (inits.every(m => m.parameters[i]?.isMut && this.readOnlySource(arg, m.parameters[i].type, 'argument'))) {
                this.reportConstEscape(arg, `the mutable 'init' parameter '${inits[0].parameters[i].name}'`, accept, 'argument', '', inits[0].parameters[i].type);
            }
        });
    }

    /**
     * `void` has no value (TCE334): a void expression may only be a statement. Returns true
     * when it reported, so the caller can skip checks that would repeat the complaint.
     */
    private reportVoidValue(expr: ast.Expression | undefined, type: TypeDescription | undefined,
                            position: string, accept: ValidationAcceptor): boolean {
        if (!expr || !type || type.kind !== TypeKind.Void) return false;
        // a name, a field or an array element is reported as a read, by checkVoidRead
        if (!this.voidValues.isReadForm(expr)) {
            accept('error', `'void' has no value - ${position}.`, { node: expr, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
        }
        return true;
    }

    /**
     * expr.void-value (2.9, 3.1.5): a name, a field or an array element of type `void` is read
     * anywhere but as the target of `=`; `pop`, `remove`, `indexOf`, `contains` and a foreach
     * read an element of a `void[]`.
     */
    checkVoidRead = (node: ast.QualifiedReference | ast.MemberAccess | ast.IndexAccess | ast.ReverseIndexAccess | ast.FunctionCall | ast.ForEachIterator,
                     accept: ValidationAcceptor): void => {
        const reason = this.voidValues.readReason(node, n => this.typeProvider.getType(n));
        if (!reason) return;
        accept('error', `'void' has no value - ${reason}.`, { node: ast.isForEachIterator(node) ? node.collection : node, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
    }

    /**
     * A void value is no argument (expr.void-value): reported where the parameter is `void`,
     * also through a type argument; for another parameter type the argument does not fit it.
     * A `void[]`'s own methods take void values.
     */
    checkVoidArgument = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        if (ast.isMemberAccess(node.expr) && this.voidValues.isVoidArray(this.typeProvider.getType(node.expr.expr))) return;
        let fnType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (isNullableType(fnType)) fnType = this.typeUtils.resolveIfReference(fnType.baseType);
        if (!isFunctionType(fnType)) return;
        const callee = fnType;
        const instance = callee.genericParameters.length > 0 ? this.typeProvider.instantiateGenericCall(node, callee) : undefined;
        (node.args ?? []).forEach((arg, i) => {
            const param = callee.parameters[i];
            if (!param || this.voidValues.isReadForm(arg) || !this.voidValues.isVoid(this.typeProvider.getType(arg))) return;
            const parameterType = instance && !instance.error && !instance.pending
                ? this.typeUtils.substituteGenerics(param.type, instance.substitutions) : param.type;
            if (!this.voidValues.isVoid(parameterType)) return;
            accept('error', `'void' has no value - it cannot be an argument.`, { node: arg, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
        });
    }

    /**
     * An instance with `void` as a type argument (2.6.5, 3.1.5) does not read a void value:
     * a read the generic code makes of a value of the type parameter, or the value as an
     * operand, an argument or a tuple element, is reported at the call or `new` that creates
     * the instance, naming it and the line of the read.
     */
    checkVoidInstanceRead = (node: ast.FunctionCall | ast.NewExpression, accept: ValidationAcceptor): void => {
        const found = this.voidValues.instanceRead(node);
        if (!found) return;
        accept('error', `In the instance ${found.instance}, 'void' has no value on line ${found.line}: ${found.reason}.`,
            { node, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
    }

    /** A matched value and an array element are values: a void expression is neither. */
    checkVoidPart = (node: ast.MatchExpression | ast.MatchStatement | ast.ArrayConstructionExpression, accept: ValidationAcceptor): void => {
        if (ast.isArrayConstructionExpression(node)) {
            for (const element of (node.values ?? []).filter(ast.isExpressionElement)) {
                this.reportVoidValue(element.expr, this.typeProvider.getType(element.expr), 'it cannot be an array element', accept);
            }
            return;
        }
        const subject = node.target;
        this.reportVoidValue(subject, subject ? this.typeProvider.getType(subject) : undefined, 'it cannot be matched', accept);
    }

    checkVoidStructFieldValue = (node: ast.StructFieldKeyValuePair, accept: ValidationAcceptor): void => {
        this.reportVoidValue(node.expr, node.expr ? this.typeProvider.getType(node.expr) : undefined,
            'it cannot initialize a struct field', accept);
    }

    /** A struct destructuring names fields of the struct (member.unknown, 2.9.13), a discarded one (`f: _`) too. */
    checkDestructuredFields = (node: ast.VariableDeclaration, accept: ValidationAcceptor): void => {
        if (!ast.isVariableDeclStructDestructuring(node)) return;
        for (const element of node.elements) {
            if (!(element.name || element.originalName) || element.isSpread) continue;
            this.typeProvider.getType(element);
            for (const diag of this.typeProvider.getTypeDiagnostics(element)) {
                accept('error', diag.message, { node: element, code: diag.code ?? ErrorCode.TC_EXPRESSION_TYPE_ERROR });
            }
        }
    }

    checkVoidBinding = (node: ast.VariableDeclaration, accept: ValidationAcceptor): void => {
        // `let {f} = s` and `let [x] = xs` read a void field or element; `...rest` is an array
        if ((ast.isVariableDeclStructDestructuring(node) || ast.isVariableDeclArrayDestructuring(node)) &&
            node.elements.some(e => !e.isSpread && this.voidValues.isVoid(this.typeProvider.getType(e)))) {
            accept('error', `'void' has no value - it cannot be read.`, { node, code: ErrorCode.TC_VOID_IS_NOT_A_VALUE });
            return;
        }
        if (node.annotation || !node.initializer) return;   // an annotation already rejects void by assignability
        this.reportVoidValue(node.initializer, this.typeProvider.getType(node.initializer),
            'it cannot be bound to a name', accept);
    }

    /**
     * A condition — and an operand of `!`, `&&`, `||` — is a bool, an object or a nullable
     * object, nothing else (2.9.8). A condition asks "is this true, or is this present"; a
     * number answers neither.
     *
     * - a number, an int-enum, an integer-backed opaque or a bare type parameter (which may be
     *   a number): TCE094 (`if count` → write `count != 0`)
     * - a `void` expression: TCE334, it has no value to ask about
     * - a nullable basic (`int?`, `bool?`, a nullable enum, a nullable integer-backed opaque)
     *   or a nullable type parameter `U?`: TCE179, also under `!` — null and a present zero
     *   would take the same branch
     *
     * Objects (strings, arrays, classes, interfaces, variants, structs, functions, pointer-
     * backed opaques) are content-blind: only null is falsy, so `if ""` is true. Whether the
     * outcome is known before the condition runs is checked for `if` and loop conditions only
     * (checkStaticCondition).
     */
    private checkConditionOperand(
        expr: ast.Expression | undefined,
        position: string,
        accept: ValidationAcceptor
    ): void {
        if (!expr) return;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(expr));
        if (type.kind === TypeKind.Any || type.kind === TypeKind.Unset || isErrorType(type) || isNeverType(type)) {
            return;
        }

        if (isNullableType(type)) {
            const base = this.typeUtils.resolveDeepIfReference(type.baseType);
            if (isGenericType(base)) {
                accept('error',
                    `A nullable type parameter '${type.toString()}' cannot be used as ${position}: whether null reads as ` +
                    `false depends on how the parameter is instantiated. Write 'x != null'.`,
                    { node: expr, code: ErrorCode.TC_NULLABLE_BNT_CONDITION });
            } else if (this.isContentValueType(base) || this.isIntegerOpaque(base)) {
                accept('error',
                    `A nullable basic '${type.toString()}' cannot be used as ${position}: null and a present zero would ` +
                    `take the same branch. Say which you mean: 'x != null' to test presence, 'x!' to assert it, ` +
                    `or 'x ?? <default>'.`,
                    { node: expr, code: ErrorCode.TC_NULLABLE_BNT_CONDITION });
            }
            return;
        }

        if (isGenericType(type)) {
            accept('error',
                `${position.charAt(0).toUpperCase()}${position.slice(1)} must be a bool or an object - ` +
                `the type parameter '${type.toString()}' may be a number; compare it explicitly.`,
                { node: expr, code: ErrorCode.TC_CONDITION_IS_A_VALUE });
            return;
        }

        if (type.kind === TypeKind.Void) {
            // an operand of `&&` or `||` is reported with the operator's operands
            const logical = ast.isBinaryExpression(expr.$container) && (expr.$container.op === '&&' || expr.$container.op === '||');
            if (!logical) this.reportVoidValue(expr, type, `it cannot be ${position}`, accept);
            return;
        }

        if ((this.isContentValueType(type) && type.kind !== TypeKind.Bool) || this.isIntegerOpaque(type)) {
            accept('error',
                `${position.charAt(0).toUpperCase()}${position.slice(1)} must be a bool or an object - ` +
                `'${type.toString()}' is a value; compare it explicitly, e.g. 'x != 0'.`,
                { node: expr, code: ErrorCode.TC_CONDITION_IS_A_VALUE });
            return;
        }
    }

    /**
     * The value of a condition known when compiling, as reachability reads it (3.5.3; the
     * compiler's `cond_constant`): a `true` or `false` literal, `!` of a known condition, `&&`
     * and `||` of known conditions, and a local that is never assigned again and whose
     * initializer decides it.
     */
    knownCondition(e: ast.Expression): boolean | undefined {
        if (ast.isTrueBooleanLiteral(e) || ast.isFalseBooleanLiteral(e)) return ast.isTrueBooleanLiteral(e);
        if (ast.isUnaryExpression(e) && e.op === '!') {
            if (this.isCustomNot(e)) return undefined;
            const inner = this.knownCondition(e.expr);
            return inner === undefined ? undefined : !inner;
        }
        if (ast.isBinaryExpression(e) && (e.op === '&&' || e.op === '||')) {
            const left = this.knownCondition(e.left);
            const right = this.knownCondition(e.right);
            if (e.op === '&&') return left === false || right === false ? false : left === true && right === true ? true : undefined;
            return left === true || right === true ? true : left === false && right === false ? false : undefined;
        }
        if (ast.isQualifiedReference(e)) {
            const decl = e.reference?.ref;
            if (!ast.isVariableDeclSingle(decl) || !decl.initializer || !AstUtils.getContainerOfType(decl, ast.isBlockStatement)) return undefined;
            if (!decl.isConst && !isNeverReassigned(decl)) return undefined;
            return this.staticTruth(decl.initializer)?.value;
        }
        return undefined;
    }

    /** A number, a bool or an int-enum: a type whose zero value is falsy. */
    private isContentValueType(type: TypeDescription): boolean {
        return isIntegerType(type) || isFloatType(type) || isEnumType(type) || type.kind === TypeKind.Bool;
    }

    /** An integer-backed (bare) opaque handle: a number to the language, never a presence. */
    private isIntegerOpaque(type: TypeDescription): boolean {
        return isOpaqueType(type) && !type.isPtr;
    }

    /**
     * The outcome of an `if` or loop condition, when it is known before the condition runs
     * (2.9.8): expr.constant-condition (TCW021) when the condition's own literals and types
     * decide it, expr.known-condition (TCW040) when the value a local holds decides it. A loop
     * is reported only when its condition is always false: an always-true loop is the
     * infinite loop of 3.6.
     */
    private checkStaticCondition(condition: ast.Expression | undefined, isLoop: boolean, accept: ValidationAcceptor): void {
        if (!condition) return;
        const truth = this.staticTruth(condition);
        if (!truth || (isLoop && truth.value)) return;
        const outcome = truth.value ? 'true' : 'false';
        if (truth.known) {
            accept('warning', `Known condition: the values it reads are fixed, so it is always ${outcome}.`,
                { node: condition, code: WarningCode.TC_KNOWN_CONDITION });
        } else {
            accept('warning', `Constant condition: it is always ${outcome}.`,
                { node: condition, code: WarningCode.TC_CONSTANT_CONDITION });
        }
    }

    /**
     * The truth of a condition, when it is decided before it runs; `known` when deciding it
     * needed the value a local holds. As the compiler decides it: literals (a string is true,
     * `null` false), `!`, unary `-` and `+`, `&&` and `||` by short circuit, a number compared
     * with `0`, a local whose initializer decides it and that is never assigned again, an `is`
     * the types decide, and a value whose type is never falsy.
     */
    private staticTruth(e: ast.Expression): { value: boolean; known: boolean } | undefined {
        if (ast.isDecimalIntegerLiteral(e) || ast.isHexadecimalIntegerLiteral(e) || ast.isBinaryIntegerLiteral(e) || ast.isOctalIntegerLiteral(e)) {
            const value = integerLiteralValue(e.value);
            return value === undefined ? undefined : { value: value !== 0n, known: false };
        }
        if (ast.isFloatLiteral(e) || ast.isDoubleLiteral(e)) return { value: parseFloat(e.value) !== 0, known: false };
        if (ast.isTrueBooleanLiteral(e) || ast.isFalseBooleanLiteral(e)) return { value: ast.isTrueBooleanLiteral(e), known: false };
        if (ast.isStringLiteralExpression(e)) return { value: true, known: false };
        if (ast.isNullLiteralExpression(e)) return { value: false, known: false };
        if (ast.isUnaryExpression(e)) {
            if (e.op === '!') {
                if (this.isCustomNot(e)) return undefined;
                const inner = this.staticTruth(e.expr);
                return inner && { value: !inner.value, known: inner.known };
            }
            return e.op === '-' || e.op === '+' ? this.staticTruth(e.expr) : undefined;
        }
        if (ast.isBinaryExpression(e)) return this.staticBinaryTruth(e);
        if (ast.isQualifiedReference(e) && !this.neverFalsy(this.typeProvider.getType(e))) {
            const decl = e.reference?.ref;
            if (!ast.isVariableDeclSingle(decl) || !decl.initializer || !AstUtils.getContainerOfType(decl, ast.isBlockStatement)) return undefined;
            if (!decl.isConst && !isNeverReassigned(decl)) return undefined;
            const held = this.staticTruth(decl.initializer);
            return held && { value: held.value, known: true };
        }
        if (ast.isInstanceCheckExpression(e)) return this.staticInstanceTruth(e);
        return this.neverFalsy(this.typeProvider.getType(e)) ? { value: true, known: false } : undefined;
    }

    /** `&&` and `||` by short circuit; `x == 0` and `x != 0` for a number `x` whose truth is decided. */
    private staticBinaryTruth(e: ast.BinaryExpression): { value: boolean; known: boolean } | undefined {
        if (e.op === '&&' || e.op === '||') {
            const left = this.staticTruth(e.left);
            if (!left) return undefined;
            if (left.value === (e.op === '||')) return left;
            const right = this.staticTruth(e.right);
            return right && { value: right.value, known: left.known || right.known };
        }
        if (e.op !== '==' && e.op !== '!=') return undefined;
        const isZero = (x: ast.Expression) => (ast.isDecimalIntegerLiteral(x) || ast.isHexadecimalIntegerLiteral(x) ||
            ast.isBinaryIntegerLiteral(x) || ast.isOctalIntegerLiteral(x)) && integerLiteralValue(x.value) === 0n;
        const other = isZero(e.right) ? e.left : isZero(e.left) ? e.right : undefined;
        if (!other) return undefined;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(other));
        if (!isIntegerType(type) && !isFloatType(type)) return undefined;
        const truth = this.staticTruth(other);
        return truth && { value: e.op === '!=' ? truth.value : !truth.value, known: truth.known };
    }

    /**
     * An `is` the types decide: the tested type is the value's own type, or both are classes
     * without type arguments; for a variant value, the constructor the flow proves or the
     * constructor a never-reassigned local was made with.
     */
    private staticInstanceTruth(e: ast.InstanceCheckExpression): { value: boolean; known: boolean } | undefined {
        const unconst = (t: TypeDescription): TypeDescription => {
            let r = this.typeUtils.resolveDeepIfReference(t);
            while (isConstType(r)) r = this.typeUtils.resolveDeepIfReference(r.baseType);
            return r;
        };
        // `is` tests the run-time type: `const` restricts writes and takes no part
        const left = unconst(this.typeProvider.getType(e.left));
        const right = unconst(this.typeProvider.getType(e.destType));
        const undecided = (t: TypeDescription) => isNullableType(t) || isGenericType(t) || isErrorType(t) || t.kind === TypeKind.Any || t.kind === TypeKind.Unset;
        if (undecided(left) || undecided(right)) return undefined;
        if (isVariantType(left) || isVariantConstructorType(left)) {
            if (!isVariantConstructorType(right) || !ast.isQualifiedReference(e.left)) return undefined;
            // One variant: the same declaration, or the same type when there is none (a generic
            // variant's constructor is written without its arguments: `m is Maybe.Just`).
            const sameVariant = (a: VariantConstructorTypeDescription) => a.variantDeclaration
                ? a.variantDeclaration === right.variantDeclaration
                : this.typeUtils.areTypesEqual(a.baseVariant, right.baseVariant).success;
            if (isVariantConstructorType(left)) {
                if (!sameVariant(left)) return undefined;
                return { value: left.constructorName === right.constructorName, known: false };
            }
            const decl = e.left.reference?.ref;
            if (!ast.isVariableDeclSingle(decl) || !decl.initializer || (!decl.isConst && !isNeverReassigned(decl))) return undefined;
            const held = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(decl.initializer));
            if (!isVariantConstructorType(held) || !sameVariant(held)) return undefined;
            return { value: held.constructorName === right.constructorName, known: true };
        }
        if (this.typeUtils.areTypesEqual(left, right).success) return { value: true, known: false };
        if (isClassType(left) && isClassType(right) && !left.genericArgs?.length && !right.genericArgs?.length) {
            return { value: false, known: false };
        }
        return undefined;
    }

    /**
     * A type whose values are never falsy: a string, an array, a struct, a function, a class,
     * an interface, a variant, a string union, a built-in handle, a pointer-backed opaque.
     * Truthiness is content-blind: only null is falsy for an object.
     */
    private neverFalsy(type: TypeDescription): boolean {
        let t = this.typeUtils.resolveDeepIfReference(type);
        while (isConstType(t)) t = this.typeUtils.resolveDeepIfReference(t.baseType);
        switch (t.kind) {
            case TypeKind.String: case TypeKind.StringLiteral: case TypeKind.Array: case TypeKind.Struct:
            case TypeKind.Function: case TypeKind.Class: case TypeKind.Interface: case TypeKind.Variant:
            case TypeKind.VariantConstructor: case TypeKind.StringEnum: case TypeKind.Coroutine:
            case TypeKind.Process: case TypeKind.Channel: case TypeKind.Sender: case TypeKind.Receiver:
                return true;
            case TypeKind.Opaque:
                return isOpaqueType(t) && t.isPtr;
            default:
                return false;
        }
    }

    /**
     * A `!` selected from a class or interface operator method (an implementation's or an
     * inherited one too), a struct prototype's `!`, or a type parameter's `!T -> R` constraint
     * or bound, is a call: its operand is not a condition (2.6.4, 2.9.8).
     */
    /** A `!` that calls an operator method (a prototype's, a class's, an interface's, a bound's). */
    isCustomNot(node: ast.UnaryExpression): boolean {
        const operand = this.typeProvider.getType(node.expr);
        const type = this.typeUtils.resolveIfReference(operand);
        if (isGenericType(type)) {
            return this.typeProvider.findOperatorConstraint('!', type, undefined, node) !== undefined || this.genericProvidesUnary('!', type);
        }
        if (this.prototypeOperatorFits('!', this.typeUtils.accessType(operand), [])) return true;
        return (isClassType(type) || isInterfaceType(type)) && this.operatorMethodsOf(type, '!').some(m => m.parameters.length === 0);
    }

    /** A variable declared in a function, method, lambda or static block, and never assigned again. */
    /**
     * call.unnecessary-optional (2.9.15): `f?(…)` on a function value that cannot be null acts
     * as `f(…)`. A type parameter is exempt.
     */
    checkOptionalCall = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        if (!node.isNullable) return;
        const calleeType = this.typeProvider.getType(node.expr);
        const callee = this.typeUtils.resolveIfReference(calleeType);
        if (isNullableType(callee) || isGenericType(callee) || isErrorType(callee) || callee.kind === TypeKind.Any) return;
        // a call inside an optional chain is reached only when the chain is present
        if (this.hasOptionalChaining(node.expr)) return;
        accept('warning',
            `Unnecessary optional call: '${calleeType.toString()}' cannot be null. Call it with '()'.`,
            { node, code: WarningCode.TC_UNNECESSARY_OPTIONAL_CALL });
    }

    /** A for initializer is a local declaration or an expression (2.10.6). */
    checkForInitializer = (node: ast.ForStatement, accept: ValidationAcceptor): void => {
        if (!node.init || ast.isVariableDeclarationStatement(node.init) || ast.isExpressionStatement(node.init)) return;
        accept('error', 'A for initializer is a local declaration or an expression.', { node: node.init, code: ErrorCode.TC_FOR_INVALID_INITIALIZER });
    }

    /** An `if` expression gives a value on every path: it ends with `else` (2.9.20). */
    checkIfExpressionElse = (node: ast.ConditionalExpression, accept: ValidationAcceptor): void => {
        if (node.elseExpr) return;
        accept('error', "An 'if' expression ends with 'else': without it, a false condition gives no value.", { node, code: ErrorCode.TC_IF_MISSING_ELSE });
    }

    checkIfCondition = (node: ast.IfStatement, accept: ValidationAcceptor): void => {
        this.checkConditionOperand(node.condition, "an 'if' condition", accept);
        this.checkStaticCondition(node.condition, false, accept);
    }

    checkLoopCondition = (node: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement, accept: ValidationAcceptor): void => {
        const keyword = ast.isForStatement(node) ? 'for' : 'while';
        this.checkConditionOperand(node.condition, `a '${keyword}' condition`, accept);
        this.checkStaticCondition(node.condition, true, accept);
    }

    checkIfExpressionConditions = (node: ast.ConditionalExpression, accept: ValidationAcceptor): void => {
        for (const condition of node.conditions ?? []) {
            this.checkConditionOperand(condition, "an 'if' condition", accept);
        }
    }

    checkMatchGuard = (node: ast.MatchCaseExpression | ast.MatchCaseStatement, accept: ValidationAcceptor): void => {
        this.checkConditionOperand(node.guard, 'a match guard', accept);
    }

    checkLogicalNotOperand = (node: ast.UnaryExpression, accept: ValidationAcceptor): void => {
        if (node.op !== '!' || this.isCustomNot(node)) return;
        if (this.reportVoidValue(node.expr, this.typeProvider.getType(node.expr), "it cannot be an operand of '!'", accept)) return;
        this.checkConditionOperand(node.expr, "an operand of '!'", accept);
    }

    checkLogicalOperands = (node: ast.BinaryExpression, accept: ValidationAcceptor): void => {
        if (node.op !== '&&' && node.op !== '||') return;
        const position = `an operand of '${node.op}'`;
        for (const operand of [node.left, node.right]) {
            // `s ?? t || b` is reported as a mix (TCE360); its `??` side is not judged as a condition.
            if (this.isUnparenthesizedOp(operand, ['??'])) continue;
            this.checkConditionOperand(operand, position, accept);
        }
    }

    /** A binary expression with one of these operators, not wrapped in parentheses. */
    private isUnparenthesizedOp(expr: ast.Expression | undefined, ops: string[]): boolean {
        return !!expr && ast.isBinaryExpression(expr) && ops.includes(expr.op) && !this.isParenthesized(expr);
    }

    /**
     * TCE176 (LIFTED in Phase 7): closure capture of BNT (nullable basic type)
     * locals is now supported. The runtime threads the source register's null
     * bit through the closure's `upbm` bitmap (set in CLOSURE_PUSH_ENV, restored
     * in FS_CALL_CL when injecting upvalues into the callee's regfile).
     *
     * The TCE176 error code is retained in the catalog for backward
     * compatibility (older bytecode could surface it) but this validator no
     * longer fires it. Hook is kept in place so the language pipeline doesn't
     * need re-registering — it just no-ops.
     */
    checkBNTClosureCapture = (_node: ast.QualifiedReference, _accept: ValidationAcceptor): void => {
        /* Phase 7 / TCE176 lift: no validation. Runtime now supports nullable
         * basic-type closure captures via the closure->upbm bitmap. */
    }

    /**
     * Check index set operations (e.g., arr[0] = value).
     * Validates that the assigned value is compatible with the array/container element type.
     */
    checkIndexSet = (node: ast.IndexSet, accept: ValidationAcceptor): void => {
        let baseType = this.typeProvider.getType(node.expr);
        if (this.reportMissingSetter(node, baseType, '[]=', accept)) return;

        // Resolve reference types
        baseType = this.typeUtils.resolveIfReference(baseType);

        const valueType = this.typeProvider.getType(node.value);

        // For arrays: check element type compatibility
        if (isArrayType(baseType)) {
            const arrayType = baseType;
            const compatResult = this.isTypeCompatible(valueType, arrayType.elementType);
            if (!compatResult.success) {
                const errorCode = mismatchCode(ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH, compatResult.message);
                const errorMsg = compatResult.message
                    ? `Array index assignment type mismatch: ${compatResult.message}`
                    : `Array index assignment type mismatch: Cannot assign '${valueType.toString()}' to array of '${arrayType.elementType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.value,
                    code: errorCode
                });
            }
            return;
        }

        // The indices and the value are the arguments of a `[]=` call (3.4.2, 3.9)
        const failure = this.typeProvider.operatorFailure(node);
        if (failure) {
            accept('error', failure.message, { node, code: failure.code });
            return;
        }
        const selection = this.typeProvider.operatorSelection(node);
        if (selection?.outcome.kind === 'resolved' && selection.methods.length > 1) return;

        // For classes with []= operator: validate against the operator's parameter type; one
        // with type parameters of its own is instantiated by its arguments (checkGenericIndexOperator)
        if (isClassType(baseType)) {
            const indexSetMethod = baseType.methods.find(m => m.names.includes('[]='));
            if (indexSetMethod && !indexSetMethod.genericParameters?.length) {
                // The value parameter is typically the last parameter
                const valueParam = indexSetMethod.parameters[indexSetMethod.parameters.length - 1];
                if (valueParam) {
                    const compatResult = this.isTypeCompatible(valueType, this.typeUtils.argumentReceiver(valueType, valueParam, valueParam.type));
                    if (!compatResult.success) {
                        const errorCode = ErrorCode.TC_INDEX_SET_TYPE_MISMATCH;
                        const errorMsg = compatResult.message
                            ? `Index operator assignment type mismatch: ${compatResult.message}`
                            : `Index operator assignment type mismatch: Cannot assign '${valueType.toString()}' to '${valueParam.type.toString()}'`;
                        accept('error', errorMsg, {
                            node: node.value,
                            code: errorCode
                        });
                    }
                }
            }
            return;
        }

        // An interface, a join or a struct prototype: the `[]=` overloads that take the
        // indices and the value (3.9); none of several is call.no-matching-overload. A
        // prototype's parameters are seen with the struct's type arguments (2.8).
        if (isGenericType(baseType)) return;
        const receiver = this.typeProvider.getType(node.expr);
        const args = [...(node.indexes ?? []), node.value];
        const all = this.operatorMethodsOf(receiver, '[]=');
        const setters = all.filter(m => args.length >= getMinArity(m.parameters) && args.length <= m.parameters.length);
        if (all.length > 0 && setters.length === 0) {
            accept('error', `Index operator '[]=' of '${baseType.toString()}' does not take ${node.indexes.length} index(es)`,
                { node, code: ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC });
            return;
        }
        if (setters.length === 0) return;
        const substitutions = this.receiverSubstitutions(receiver);
        const parameterType = (type: TypeDescription) => substitutions.size > 0 ? this.typeUtils.substituteGenerics(type, substitutions) : type;
        const fits = setters.some(m => args.every((arg, i) => this.typeProvider.isValueAssignable(arg,
            this.typeUtils.argumentReceiver(this.typeProvider.getType(arg), m.parameters[i], parameterType(m.parameters[i].type))).success));
        if (fits) return;
        accept('error', `No index operator '[]=' of '${baseType.toString()}' takes (${args.map(a => this.typeProvider.getType(a).toString()).join(', ')})`,
            { node, code: setters.length > 1 ? ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD : ErrorCode.TC_INDEX_SET_TYPE_MISMATCH });
    }

    /** A class, interface or struct prototype is written through an index only by its setter method (2.9.14). */
    private reportMissingSetter(node: ast.IndexSet | ast.ReverseIndexSet, receiver: TypeDescription, setter: string, accept: ValidationAcceptor): boolean {
        const resolved = this.typeUtils.resolveIfReference(receiver);
        const nominal = isClassType(resolved) || !!this.typeUtils.asInterfaceType(resolved) ||
            (isReferenceType(receiver) && isStructType(this.typeUtils.resolveDeepIfReference(resolved)));
        if (!nominal || this.operatorMethodsOf(receiver, setter).length > 0) return false;
        accept('error', `'${resolved.toString()}' does not define the index setter '${setter}': it cannot be written through an index.`, {
            node,
            code: ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC
        });
        return true;
    }

    /**
     * Check reverse index set operations (e.g., arr[-1] = value).
     */
    checkReverseIndexSet = (node: ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        let baseType = this.typeProvider.getType(node.expr);
        if (this.reportMissingSetter(node, baseType, '[-]=', accept)) return;

        // Resolve reference types
        baseType = this.typeUtils.resolveIfReference(baseType);

        const valueType = this.typeProvider.getType(node.value);

        // For arrays: check element type compatibility
        if (isArrayType(baseType)) {
            const arrayType = baseType;
            // a literal value takes the element type (`r[-1] = 25`)
            const compatResult = this.typeProvider.isValueAssignable(node.value, arrayType.elementType, valueType);
            if (!compatResult.success) {
                const errorCode = ErrorCode.TC_REVERSE_INDEX_SET_TYPE_MISMATCH;
                const errorMsg = compatResult.message
                    ? `Reverse array index assignment type mismatch: ${compatResult.message}`
                    : `Reverse array index assignment type mismatch: Cannot assign '${valueType.toString()}' to array of '${arrayType.elementType.toString()}'`;
                accept('error', errorMsg, {
                    node: node.value,
                    code: errorCode
                });
            }
            return;
        }

        // For classes with [-]= operator: validate against the operator's parameter type; one
        // with type parameters of its own is instantiated by its arguments (checkGenericReverseIndexOperator)
        if (isClassType(baseType)) {
            const reverseIndexSetMethod = baseType.methods.find(m => m.names.includes('[-]='));
            if (reverseIndexSetMethod && !reverseIndexSetMethod.genericParameters?.length) {
                // The value parameter is typically the last parameter
                const valueParam = reverseIndexSetMethod.parameters[reverseIndexSetMethod.parameters.length - 1];
                if (valueParam) {
                    const compatResult = this.typeProvider.isValueAssignable(node.value, this.typeUtils.argumentReceiver(valueType, valueParam, valueParam.type), valueType);
                    if (!compatResult.success) {
                        const errorCode = ErrorCode.TC_REVERSE_INDEX_SET_TYPE_MISMATCH;
                        const errorMsg = compatResult.message
                            ? `Reverse index operator assignment type mismatch: ${compatResult.message}`
                            : `Reverse index operator assignment type mismatch: Cannot assign '${valueType.toString()}' to '${valueParam.type.toString()}'`;
                        accept('error', errorMsg, {
                            node: node.value,
                            code: errorCode
                        });
                    }
                }
            }
        }
    }

    /**
     * The number of indices the built-in index operator takes on a base type:
     * one for an array, one or two for a string; undefined for any other type.
     */
    private builtinIndexLimit(baseType: TypeDescription): number | undefined {
        const resolved = this.typeUtils.resolveIfGeneric(this.typeUtils.resolveIfReference(baseType));
        if (isArrayType(resolved)) return 1;
        if (resolved.kind === TypeKind.String || resolved.kind === TypeKind.StringLiteral) return 2;
        return undefined;
    }

    /**
     * index.too-many (2.9.14): an index gives more indices than the indexed type takes,
     * one for an array, two for a string, the operator method's parameters for a class.
     * A class call with too few indices is reported under the same code.
     *
     * ```tc
     * let a = x[1, 2]        // error: an array takes one index
     * let d = s[1u, 2u, 3u]  // error: a string takes one or two
     * let e = m[1u]          // error when Matrix's `[]` takes (row, col)
     * ```
     */
    checkIndexAccessMultipleIndices = (node: ast.IndexAccess | ast.IndexSet, accept: ValidationAcceptor): void => {
        const declaredType = this.typeProvider.getType(node.expr);
        const baseType = this.typeUtils.resolveIfReference(declaredType);
        const indexCount = node.indexes.length;

        if (isArrayType(baseType)) {
            if (indexCount > 1) {
                accept('error',
                    `Array index access error: Arrays only support single index access, but ${indexCount} indices were provided. ` +
                    `Use separate accesses like arr[${node.indexes[0].$cstNode?.text}][${node.indexes[1].$cstNode?.text}] for multidimensional arrays.`,
                    { node, code: ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC }
                );
            }
            return;
        }

        if (baseType.kind === TypeKind.String || baseType.kind === TypeKind.StringLiteral) {
            if (indexCount > 2) {
                accept('error',
                    `String index access error: Strings take one index or two (a slice), but ${indexCount} indices were provided.`,
                    { node, code: ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC }
                );
            }
            return;
        }

        // A class's [] / []= operator: the call supplies the declared index count.
        if (isClassType(baseType)) {
            const operatorName = ast.isIndexSet(node) ? '[]=' : '[]';
            const indexMethods = baseType.methods.filter(m => m.names.includes(operatorName));
            if (indexMethods.length === 0) return;
            // For []= the last parameter is the assigned value; indices after the first may have defaults (2.5.3)
            // and a rest group takes any number of them (2.5.2.1).
            const operands = ast.isIndexSet(node) ? indexCount + 1 : indexCount;
            if (indexMethods.some(m => this.typeProvider.operatorParametersFor(m, operands) !== undefined)) return;
            const ranges = indexMethods.map(m => {
                const indices = ast.isIndexSet(node) ? m.parameters.slice(0, -1) : m.parameters;
                return { min: getMinArity(indices), max: indices.length };
            });
            {
                const expected = [...new Set(ranges.map(r => r.min === r.max ? `${r.max}` : `${r.min} to ${r.max}`))].join(' or ');
                accept('error',
                    `Index operator '${operatorName}' error: Class '${declaredType.toString()}' expects ${expected} index parameter(s), but got ${indexCount}.`,
                    { node, code: ErrorCode.TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC }
                );
            }
        }
    }

    /**
     * index.not-uint (2.9.14.1): an array or string index is a `uint`. A literal index
     * takes `uint` from this context; a signed or floating-point index is converted
     * explicitly (`a[k as uint]`).
     */
    checkIndexIsUint = (node: ast.IndexAccess | ast.IndexSet | ast.ReverseIndexAccess | ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        const limit = this.builtinIndexLimit(this.typeProvider.getType(node.expr));
        if (limit === undefined) return;
        let indexes = (ast.isIndexAccess(node) || ast.isIndexSet(node)) ? node.indexes : [node.index];
        // Too many indices is reported as index.too-many; the index types are not checked further.
        if (indexes.length > limit) return;
        // A string slice takes two forward positions (2.9.14.2); a reverse distance is one index.
        if (indexes.length === 2 && reverseMarkerIndex(indexes[0]) === node) {
            accept('error',
                `A slice takes two forward 'uint' positions; a reverse index '-i' is one index on its own.`,
                { node: indexes[0], code: ErrorCode.TC_INDEX_NOT_UINT });
            indexes = indexes.slice(1);
        }
        for (const index of indexes) {
            const indexType = this.typeUtils.resolveIfReference(this.typeProvider.getType(index));
            if (isErrorType(indexType) || indexType.kind === TypeKind.Uint) continue;
            accept('error',
                `Index must be 'uint', but got '${indexType.toString()}'. Convert it explicitly: ${index.$cstNode?.text ?? 'i'} as uint`,
                { node: index, code: ErrorCode.TC_INDEX_NOT_UINT }
            );
        }
    }

    /**
     * index.immutable-string (2.9.14.2): a string is immutable and is never written
     * through an index. Reported on the assignment target `s[i]`.
     */
    checkImmutableString = (node: ast.IndexSet | ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        const baseType = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (baseType.kind !== TypeKind.String && baseType.kind !== TypeKind.StringLiteral) return;
        const start = node.$cstNode?.range.start;
        const close = GrammarUtils.findNodeForKeyword(node.$cstNode, ']');
        const range = start && close ? { start, end: close.range.end } : undefined;
        accept('error',
            'A string is immutable and cannot be written through an index; build a new string instead.',
            range ? { node, range, code: ErrorCode.TC_INDEX_IMMUTABLE_STRING } : { node, code: ErrorCode.TC_INDEX_IMMUTABLE_STRING }
        );
    }

    /**
     * index.ambiguous-reverse (2.9.14.1): the `-` of a reverse index applies to the whole
     * index, so an index with a binary operator at its top level is written in
     * parentheses: `a[-x + 1]` is written `a[-(x + 1)]`.
     */
    checkAmbiguousReverseIndex = (node: ast.ReverseIndexAccess | ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        const index = node.index;
        if (!ast.isBinaryExpression(index) || this.isParenthesized(index)) return;
        accept('error',
            `Ambiguous reverse index: the '-' applies to the whole index. Write it in parentheses: [-(${index.$cstNode?.text ?? '...'})]`,
            { node: index, code: ErrorCode.TC_INDEX_AMBIGUOUS_REVERSE }
        );
    }

    /**
     * Whether an expression's source text is one parenthesised group, `( ... )`.
     */
    private isParenthesized(expr: AstNode): boolean {
        return isParenthesized(expr);
    }

    /**
     * Check denull expression for unnecessary usage on non-nullable types.
     *
     * Rules:
     * 1. Using `!` on a non-nullable type → warning (unnecessary)
     * 2. Using `!` on a nullable type → ✅ OK
     *
     * Examples:
     * - `e!` where `e: Entity?` → ✅ OK (unwraps nullable)
     * - `e!` where `e: Entity` → ⚠️ Warning (unnecessary)
     */
    checkDenullExpression = (node: ast.DenullExpression, accept: ValidationAcceptor): void => {
        const exprType = this.typeProvider.getType(node.expr);
        
        // If the expression is not nullable, the denull operator is unnecessary. A type
        // parameter is exempt: it may be nullable in some instances.
        // An alias may name a nullable type through its arguments (`Opt<P>` for `type Opt<T> = T?`).
        const resolved = this.typeUtils.resolveDeepIfReference(exprType);
        if (!isNullableType(exprType) && !isNullableType(resolved) && !isGenericType(this.typeUtils.resolveIfReference(exprType))) {
            const errorCode = ErrorCode.TC_DENULL_ON_NON_NULLABLE;
            accept('warning',
                `Unnecessary denull operator: Type '${exprType.toString()}' is not nullable. The '!' operator has no effect here.`,
                {
                    node,
                    property: 'expr',
                    code: errorCode
                }
            );
        }
    }

    /** Check coalescing syntax and unreachable fallbacks; value compatibility is inferred. */
    checkNullishCoalescing = (node: ast.BinaryExpression, accept: ValidationAcceptor): void => {
        // expr.mixed-coalesce (2.9.2.1): `??` tests for null, `&&`/`||` test truth; mixing them
        // without parentheses leaves unsaid which test applies first.
        const otherOps = node.op === '??' ? ['&&', '||'] : node.op === '&&' || node.op === '||' ? ['??'] : undefined;
        if (!otherOps) return;
        if (this.isUnparenthesizedOp(node.left, otherOps) || this.isUnparenthesizedOp(node.right, otherOps)) {
            accept('error',
                `'??' is mixed with '&&' or '||' without parentheses: write which applies first, ` +
                `e.g. '(a ?? b) || c' or 'a ?? (b || c)'.`,
                { node, code: ErrorCode.TC_MIXED_COALESCE });
        }
        if (node.op !== '??') return;

        const leftType = this.typeProvider.getType(node.left);
        // The provider uses the common-value rule and owns expr.no-common-type.
        // Checking assignability in one direction would reject useful common contracts
        // and could accept a result type that only the fallback satisfies.
        if (isErrorType(this.typeProvider.getType(node))) return;

        // expr.unnecessary-coalesce (2.9.2): a left side that cannot be null makes the fallback
        // unreachable. A type parameter is exempt: it may be nullable in some instances.
        const left = this.typeUtils.resolveDeepIfReference(leftType);
        if (this.typeUtils.coalescingSide(leftType) !== 'left' || isNeverType(left) ||
            left.kind === TypeKind.Any || left.kind === TypeKind.Unset || left.kind === TypeKind.Void) {
            return;
        }
        const opNode = GrammarUtils.findNodeForProperty(node.$cstNode, 'op');
        accept('warning',
            `Unnecessary '??': the left side, a '${leftType.toString()}', cannot be null, so the fallback is never used.`,
            opNode && node.$cstNode
                ? { node, range: { start: opNode.range.start, end: node.$cstNode.range.end }, code: WarningCode.TC_UNNECESSARY_COALESCE }
                : { node: node.right, code: WarningCode.TC_UNNECESSARY_COALESCE });
    }

    // ========================================================================
    // Helper Methods
    // ========================================================================

    /**
     * Check struct construction expressions for spread field type compatibility.
     *
     * When spreading an object and overriding its fields, the override must have
     * a compatible type with the original field.
     *
     * Examples:
     * ```tc
     * let p = {x: 1, y: 2}              // x: u32, y: u32
     * let z = {...p, x: 10}             // ✅ OK - x: u32 matches
     * let w = {...p, x: "hello"}        // ❌ Error - x: string doesn't match u32
     * let q = {...p, z: 3}              // ✅ OK - z is new, not overriding
     * ```
     */
    checkStructSpreadFieldTypes = (node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void => {
        // Collect all fields from spread expressions
        const spreadFields = new Map<string, TypeDescription>();

        for (const field of node.fields) {
            if (ast.isStructSpreadExpression(field)) {
                // Get the type of the spread expression
                const spreadType = this.typeProvider.getType(field.expression);

                // Resolve reference types (through alias chains) and struct joins
                const resolvedType = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(spreadType));

                // If it's a struct type, collect its fields
                if (resolvedType) {
                    for (const structField of resolvedType.fields) {
                        spreadFields.set(structField.name, structField.type);
                    }
                }
            }
        }

        // Now check all regular fields against spread fields
        for (const field of node.fields) {
            if (ast.isStructFieldKeyValuePair(field)) {
                const fieldName = field.name;
                const spreadFieldType = spreadFields.get(fieldName);

                // If this field overrides a spread field, check type compatibility
                if (spreadFieldType) {
                    const overrideType = this.typeProvider.getType(field.expr);

                    const compatResult = this.isTypeCompatible(overrideType, spreadFieldType);
                    if (!compatResult.success) {
                        const errorCode = ErrorCode.TC_STRUCT_SPREAD_FIELD_TYPE_MISMATCH;
                        const errorMsg = compatResult.message
                            ? `Struct spread field type mismatch: Field '${fieldName}' override - ${compatResult.message}`
                            : `Struct spread field type mismatch: Field '${fieldName}' override has type '${overrideType.toString()}', but spread expects '${spreadFieldType.toString()}'`;
                        accept('error', errorMsg, {
                            node: field.expr,
                            code: errorCode
                        });
                    }
                }
            }
        }

        // Check const-to-mutable spreading: when spreading from a const source
        // into a mutable context, all non-overridden spread fields must be flat types.
        // Flat types (primitives, string, enum) are copied by value so no aliasing occurs.
        this.checkStructSpreadConstness(node, accept);
    }

    /**
     * Only a struct can be spread into a struct literal (spec 2.9.11). A nullable
     * struct, an array, a string, a class instance or a number is rejected at
     * the spread's source expression.
     */
    checkStructSpreadSources = (node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void => {
        for (const field of node.fields) {
            if (!ast.isStructSpreadExpression(field) || !field.expression) continue;
            const sourceType = this.typeProvider.getType(field.expression);
            const spreadType = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(sourceType));
            if (isErrorType(spreadType) || isGenericType(spreadType)) continue;
            if (this.typeUtils.asStructType(spreadType)) continue;
            accept('error',
                `Struct spread requires a struct type, but got '${sourceType.toString()}'. Only structs can be spread in struct literals.`,
                {
                    node: field,
                    property: 'expression',
                    code: ErrorCode.TC_ARRAY_SPREAD_REQUIRES_ARRAY
                }
            );
        }
    }

    /**
     * A struct literal checked against a target struct type gives no field the
     * target does not have (spec 2.9.11). The target is the literal's contextual
     * type: an annotation, a parameter, a return type, an enclosing field or
     * element. A cast is a conversion, not a target. Without a target the
     * literal declares its own struct type and any field is fine.
     *
     * ```tc
     * type P = struct { x: int }
     * let b: P = { x: 1, z: 3 }       // ✗ z
     * let e: P = { ...p, z: 2 }       // ✗ z
     * let q = { x: 1, z: 2 }          // fine: no target
     * ```
     */
    checkStructLiteralUnknownFields = (node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void => {
        for (const field of node.fields.filter(ast.isStructFieldKeyValuePair).filter(f => !f.name)) {
            accept('error', 'A struct literal item is `name: value` or a bare name: fields are never filled by position.',
                { node: field, code: ErrorCode.TC_LITERAL_UNNAMED_FIELD });
        }
        if (ast.isTypeCastExpression(node.$container)) return;
        const targetStruct = this.getStructLiteralTarget(node);
        if (!targetStruct) return;
        const known = new Set(targetStruct.fields.map(f => f.name));
        const targetName = this.describeStructLiteralTarget(node);
        const given = new Set<string>();
        for (const field of node.fields) {
            if (ast.isStructFieldKeyValuePair(field) && field.name) given.add(field.name);
            if (ast.isStructSpreadExpression(field) && field.expression) {
                const spread = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(this.typeProvider.getType(field.expression))));
                if (!spread) return;
                spread.fields.forEach(f => given.add(f.name));
            }
        }
        const missing = targetStruct.fields.map(f => f.name).filter(name => !given.has(name));
        if (missing.length > 0 && node.fields.every(f => !ast.isStructFieldKeyValuePair(f) || f.name)) {
            accept('error', `Missing field${missing.length > 1 ? 's' : ''} '${missing.join("', '")}': ${targetName} has ${missing.length > 1 ? 'them' : 'it'}, and a struct literal gives every field of its target.`,
                { node, code: ErrorCode.TC_LITERAL_MISSING_FIELD });
        }

        for (const field of node.fields) {
            if (ast.isStructFieldKeyValuePair(field)) {
                if (field.name && !known.has(field.name)) {
                    accept('error',
                        `Unknown field '${field.name}': ${targetName} has no field '${field.name}'.`,
                        { node: field, property: 'name', code: ErrorCode.TC_STRUCT_LITERAL_UNKNOWN_FIELD }
                    );
                }
                continue;
            }
            if (ast.isStructSpreadExpression(field) && field.expression) {
                const spreadType = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(field.expression));
                const spreadStruct = this.typeUtils.asStructType(spreadType);
                if (!spreadStruct) continue;
                const extra = spreadStruct.fields.map(f => f.name).filter(name => !known.has(name));
                if (extra.length > 0) {
                    accept('error',
                        `Unknown field${extra.length > 1 ? 's' : ''} '${extra.join("', '")}': the spread copies ` +
                        `${extra.length > 1 ? 'fields' : 'a field'} ${targetName} does not have.`,
                        { node: field, property: 'expression', code: ErrorCode.TC_STRUCT_LITERAL_UNKNOWN_FIELD }
                    );
                }
            }
        }
    }

    private getStructLiteralTarget(node: ast.NamedStructConstructionExpression) {
        let expected = this.typeProvider.getExpectedType(node);
        for (let i = 0; expected && i < 4; i++) {
            if (isNullableType(expected)) {
                expected = expected.baseType;
            } else if (isReferenceType(expected)) {
                expected = this.typeUtils.resolveDeepIfReference(expected);
            } else {
                break;
            }
        }
        if (!expected || isErrorType(expected)) return undefined;
        return this.typeUtils.asStructType(expected);
    }

    private describeStructLiteralTarget(node: ast.NamedStructConstructionExpression): string {
        const expected = this.typeProvider.getExpectedType(node);
        if (!expected) return 'the target type';
        const base = isNullableType(expected) ? expected.baseType : expected;
        return `'${base.toString()}'`;
    }

    /**
     * Check that spreading a const source into a mutable receiving type only copies flat fields.
     *
     * When spreading from a `let const` variable, the spread copies field values into a
     * new struct. Reference-type fields would alias the const source through a mutable
     * type (3.7). Flat types (primitives, string, enum) are copied by value. Without an
     * explicit receiving type the new struct infers its type (2.10.2.2).
     *
     * Uses `isInMutableContext` to walk up the parent chain and find the receiving type
     * (an annotated variable declaration, a mut function parameter, etc.).
     *
     * Examples:
     * ```tc
     * let const point = {x: 1u32, y: 2u32}
     * let p: P = {...point, x: 3u32}        // ✅ OK - all fields are flat (u32)
     *
     * let const data = {name: "hello", items: [1, 2, 3]}
     * let d: D = {...data, name: "world"}   // ❌ Error - 'items' is non-flat (array)
     * let e = {...data, name: "world"}      // ✅ OK - no receiving type
     *
     * fn modify(mut s: struct {x: u32}) { }
     * modify({...point})                    // ✅ OK - all flat, mut param is fine
     * ```
     */
    private checkStructSpreadConstness(node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void {
        // If the struct construction is NOT in a mutable context, no aliasing concern
        if (!this.isInMutableContext(node)) {
            return;
        }
        const receiving = this.typeProvider.getExpectedType(node);
        if (receiving && this.typeUtils.hasConstAlternative(receiving)) return;

        // Collect override field names (explicit fields that replace spread fields)
        const overrideFields = new Set<string>();
        for (const field of node.fields) {
            if (ast.isStructFieldKeyValuePair(field)) {
                overrideFields.add(field.name);
            }
        }

        // Check each spread expression
        for (const field of node.fields) {
            if (!ast.isStructSpreadExpression(field)) continue;

            const constSource = this.getConstSource(field.expression);
            if (!constSource) continue; // not from a const source, no issue

            // Get the struct type of the spread source
            const spreadType = this.typeProvider.getType(field.expression);
            const resolvedType = this.typeUtils.resolveIfReference(spreadType);
            if (!isStructType(resolvedType)) continue;

            // Check non-overridden fields for flatness
            const nonFlatFields: string[] = [];
            for (const structField of resolvedType.fields) {
                if (overrideFields.has(structField.name)) continue; // overridden, safe
                const fieldType = this.typeUtils.resolveIfReference(structField.type);
                if (!this.typeUtils.isTypeFlatValue(fieldType)) {
                    nonFlatFields.push(structField.name);
                }
            }

            if (nonFlatFields.length > 0) {
                accept('error',
                    `Cannot spread ${constSource.description} into mutable context: ` +
                    `field${nonFlatFields.length > 1 ? 's' : ''} '${nonFlatFields.join("', '")}' ` +
                    `${nonFlatFields.length > 1 ? 'are' : 'is'} not a flat type and would create aliasing. ` +
                    `Declare the variable 'let const' or override the non-flat fields.`,
                    {
                        node: field,
                        property: 'expression',
                        code: ErrorCode.TC_SPREAD_CONST_NON_FLAT_FIELD
                    }
                );
            }
        }
    }

    /**
     * Check array spread expression to ensure it's spreading an array type.
     *
     * Rules:
     * 1. The expression being spread must be an array type
     * 2. Cannot spread non-array types like primitives, structs, etc.
     *
     * Examples:
     * ```tc
     * let arr: u32[] = [1, 2, 3]
     * let arr2 = [...arr, 4, 5]          // ✅ OK - spreading array
     * let x = 10
     * let bad = [...x, 1, 2]             // ❌ Error - spreading non-array
     * ```
     */
    checkArraySpreadExpression = (node: ast.ArraySpreadExpression, accept: ValidationAcceptor): void => {
        // Get the type of the expression being spread
        const spreadType = this.typeProvider.getType(node.expr);

        // Resolve reference types
        let resolvedType = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(spreadType));

        // Check if it's an array type
        if (!isArrayType(resolvedType)) {
            const errorCode = ErrorCode.TC_ARRAY_SPREAD_REQUIRES_ARRAY;
            accept('error',
                `Array spread requires an array type, but got '${resolvedType.toString()}'. Only arrays can be spread in array literals.`,
                {
                    node: node.expr,
                    code: errorCode
                }
            );
            return;
        }

        // Check const-to-mutable: spreading a const array into a mutable context
        // is only safe when the element type is flat (no aliasing).
        this.checkArraySpreadConstness(node, resolvedType, accept);
    }

    /**
     * Check that spreading a const array into a mutable receiving type only copies flat elements.
     *
     * When spreading from a const array, the element values are copied into a new array.
     * If the element type is a reference type (struct, class, etc.), the references alias
     * the const source through a mutable element type (3.7). Flat element types
     * (primitives, string, enum) are copied by value. Without an explicit receiving type
     * the new array infers its type (2.10.2.2).
     *
     * Examples:
     * ```tc
     * let const nums = [1u32, 2u32, 3u32]
     * let arr: u32[] = [...nums, 4u32]               // ✅ OK - u32 is flat
     *
     * let const structs = [{x: 1u32}, {x: 2u32}]
     * let arr: P[] = [...structs, {x: 3u32}]          // ❌ Error - struct elements are non-flat
     * let view: const P[] = [...structs]              // ✅ OK - const element type
     * let copy = [...structs]                         // ✅ OK - no receiving type
     * ```
     */
    private checkArraySpreadConstness(
        node: ast.ArraySpreadExpression,
        arrayType: { elementType: TypeDescription },
        accept: ValidationAcceptor
    ): void {
        // Check if the array construction is in a mutable context
        // node → ArrayExpressionList (container) → walk up
        const arrayConstruction = node.$container;
        if (!arrayConstruction) return;
        if (!this.isInMutableContext(arrayConstruction)) return;

        // Check if the spread source is const; a source of a const type gives const elements,
        // which the literal's own fit reports
        if (this.typeUtils.hasConstAlternative(this.typeProvider.getType(node.expr))) return;
        const constSource = this.getConstSource(node.expr);
        if (!constSource) return;

        // Check if the element type is flat, or the receiving element type is const
        const elementType = this.typeUtils.resolveIfReference(arrayType.elementType);
        const receiving = this.typeProvider.getExpectedType(arrayConstruction);
        const receivingArray = receiving ? this.typeUtils.resolveDeepIfReference(receiving) : undefined;
        if (receivingArray && isArrayType(receivingArray) &&
            this.typeUtils.canReceiveReadOnly(elementType, receivingArray.elementType, true)) return;
        if (!this.typeUtils.isTypeFlatValue(elementType)) {
            accept('error',
                `Cannot spread ${constSource.description} into mutable context: ` +
                `element type '${elementType.toString()}' is not a flat type and would create aliasing. ` +
                `Declare the variable 'let const'.`,
                {
                    node: node,
                    property: 'expr',
                    code: ErrorCode.TC_SPREAD_CONST_NON_FLAT_FIELD
                }
            );
        }
    }

    /**
     * Check new expression for proper class instantiation.
     *
     * Rules:
     * 1. `new` can only be used with class types
     * 2. Cannot use `new` with interfaces, structs, primitives, or other types
     * 3. Generic classes must have explicit generic arguments provided
     *
     * Examples:
     * ```tc
     * class Person { let name: string }
     * let p = new Person("Alice")           // ✅ OK
     * let x = new u32()                     // ❌ Error - cannot instantiate primitive
     * let s = new {x: u32}()                // ❌ Error - cannot instantiate struct type
     * interface I { fn foo() }
     * let i = new I()                       // ❌ Error - cannot instantiate interface
     *
     * class Box<T> { let value: T }
     * let b = new Box<u32>(42)              // ✅ OK - explicit generic
     * let c = new Box(42)                   // ❌ Error - missing generic arguments
     * ```
     */
    checkNewExpression = (node: ast.NewExpression, accept: ValidationAcceptor): void => {
        // If no instance type is specified, we can't validate it here
        // The type provider will handle implicit type inference
        if (!node.instanceType) {
            return;
        }

        // Get the type that's being instantiated
        const instanceType = this.typeProvider.getType(node.instanceType);

        // Resolve reference types to get the actual type
        let resolvedType = this.typeUtils.resolveIfReference(instanceType);

        // `new T[](length, fill)` (2.9.16): two arguments, a length of an integer type and a fill that fits T.
        if (ast.isArrayType(node.instanceType)) {
            if (node.args.length !== 2) {
                accept('error', `'new T[]' takes a length and a fill value, as in 'new int[](n, 0)', but got ${node.args.length} argument(s).`,
                    { node, code: ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH });
                return;
            }
            const element = this.typeProvider.getType(node.instanceType.arrayOf);
            const [length, fill] = node.args;
            // any integer type counts, as in the compiler: `new int[](n + 1, 0)` with `n: int`
            const lengthType = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(length));
            if (!isErrorType(lengthType) && !isIntegerType(lengthType)) {
                accept('error', `An array length is of an integer type, not '${lengthType.toString()}'`, { node: length, code: ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH });
            }
            const fillFit = this.typeProvider.isValueAssignable(fill, element);
            if (!fillFit.success) {
                accept('error', `The fill does not fit the element type '${element.toString()}': ${fillFit.message ?? ''}`,
                    { node: fill, code: mismatchCode(ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH, fillFit.message) });
                return;
            }
            const fault = this.partStoreFault(fill, 'the fill of a new array');
            if (fault) this.reportStoreFault(fault, fill, accept);
            return;
        }

        // `new Self(…)` inside a class creates that class.
        if (ast.isSelfType(node.instanceType)) {
            const owner = AstUtils.getContainerOfType(node.instanceType, n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isInterfaceType(n));
            if (ast.isClassType(owner)) resolvedType = this.typeProvider.getType(owner);
        }

        // Check if it's a class type (the only valid type for `new`)
        if (!isClassType(resolvedType) && !isMetaClassType(resolvedType)) {
            const errorCode = ErrorCode.TC_NEW_EXPRESSION_REQUIRES_CLASS;
            const typeKindName = this.getTypeKindName(resolvedType);
            accept('error',
                `Invalid use of 'new': Can only instantiate classes, but got ${typeKindName} '${resolvedType.toString()}'. Use appropriate construction syntax for this type.`,
                {
                    node: node.instanceType,
                    code: errorCode
                }
            );
            return;
        }

        // Check if the reference type requires generic arguments
        // When no explicit generics are provided, attempt inference via the type provider
        if (ast.isReferenceType(node.instanceType)) {
            const ref = node.instanceType.field?.ref;
            if (ref && ast.isTypeDeclaration(ref)) {
                const expectedGenericCount = ref.genericParameters?.length ?? 0;
                const providedGenericArgs = node.instanceType.genericArgs ?? [];
                const providedGenericCount = providedGenericArgs.length;

                if (expectedGenericCount > 0 && providedGenericCount === 0) {
                    // Ask the type provider to infer generic args from constructor arguments
                    const inferredExprType = this.typeProvider.getType(node);

                    if (isErrorType(inferredExprType)) {
                        // Inference reports an argument that breaks a bound or a type argument left open
                        if (this.typeProvider.getTypeDiagnostics(node).length > 0) return;
                        accept('error', inferredExprType.toString(), {
                            node: node.instanceType,
                            code: ErrorCode.TC_NEW_EXPRESSION_REQUIRES_GENERIC_ARGS
                        });
                        return;
                    }

                    if (isReferenceType(inferredExprType) && inferredExprType.genericArgs.length > 0) {
                        // Inference succeeded — resolve with inferred generics
                        resolvedType = this.typeUtils.resolveIfReference(inferredExprType);

                        // Validate operator constraints with the inferred substitutions
                        if (ref.operatorConstraints?.length) {
                            const genericParamNames = ref.genericParameters?.map(p => p.name) ?? [];
                            const substitutions = new Map<string, TypeDescription>();
                            genericParamNames.forEach((name, i) => {
                                if (i < inferredExprType.genericArgs.length) {
                                    substitutions.set(name, inferredExprType.genericArgs[i]);
                                }
                            });
                            this.validateOperatorConstraints(
                                ref.operatorConstraints, substitutions, node, accept
                            );
                        }
                    } else {
                        // Neither the arguments nor the context determine the type arguments (2.3.4)
                        const errorCode = ErrorCode.TC_GENERIC_CANNOT_INFER;
                        accept('error',
                            `Generic class '${ref.name}' requires ${expectedGenericCount} generic argument(s) in 'new' expression. Example: new ${ref.name}<T>(...)`,
                            {
                                node: node.instanceType,
                                code: errorCode
                            }
                        );
                        return;
                    }
                }
            }
        }

        // Extract the actual class type (handle MetaClassType wrapper)
        const classType = isMetaClassType(resolvedType) ? resolvedType.baseClass : resolvedType;
        
        if (!isClassType(classType)) {
            return; // Shouldn't happen, but be safe
        }

        // Find all init methods in the class
        const initMethods = classType.methods.filter(m => m.names.includes('init'));
        if (initMethods.length > 0 && initMethods.every(m => m.isLocal) &&
            AstUtils.getContainerOfType(node, ast.isClassType) !== classType.node) {
            const className = ast.isTypeDeclaration(classType.node?.$container) ? classType.node.$container.name : 'the class';
            accept('error', `The 'init' of '${className}' is local: only code of the class creates its instances`,
                { node, code: ErrorCode.TC_LOCAL_METHOD_ACCESS_OUTSIDE_CLASS });
            return;
        }
        
        // Get argument types and count
        const args = node.args || [];
        const argCount = args.length;
        
        // Filter init methods by argument count (accounts for default parameters)
        const matchingArityMethods = initMethods.filter(m => {
            const minArity = getMinArity(m.parameters);
            return argCount >= minArity && argCount <= m.parameters.length;
        });
        
        // If no init methods match the argument count, report error
        if (initMethods.length > 0 && matchingArityMethods.length === 0) {
            // no `init` overload accepts this many arguments (2.9.16)
            const errorCode = ErrorCode.TC_NEW_EXPRESSION_BAD_ARGS;
            const availableSignatures = initMethods.map(m =>
                `init(${m.parameters.map(p => p.type.toString()).join(', ')})`
            ).join(' or ');
            accept('error',
                `No matching 'init' method found: Expected ${availableSignatures}, but got ${argCount} argument(s)`,
                {
                    node,
                    code: errorCode
                }
            );
            return;
        }
        
        // If we have matching methods, select one (3.9) and validate the arguments against it.
        // The resolved class type already has the class's type arguments substituted.
        if (matchingArityMethods.length > 0) {
            // each argument is typed in its place first: a lambda takes its context from the init it selects (3.9 step 3)
            args.forEach(arg => this.typeProvider.getType(arg));
            const outcome = this.typeProvider.resolveOverload(args, matchingArityMethods);
            const signatures = (methods: readonly MethodType[]) => methods.map(m =>
                `init(${m.parameters.map(p => p.type.toString()).join(', ')})`
            ).join(' or ');
            if (outcome.kind === 'literal-ambiguous') {
                accept('error',
                    `ambiguous literal - the argument could be ${outcome.options.join(' or ')}; give it a suffix or a cast to choose an overload`,
                    { node, code: ErrorCode.TC_LITERAL_AMBIGUOUS });
                return;
            }
            if (outcome.kind === 'ambiguous') {
                accept('error',
                    `ambiguous 'new': ${signatures(outcome.candidates.map(i => matchingArityMethods[i]))} accept these arguments equally well; ` +
                    `give an argument a suffix, an annotation or a cast to choose one`,
                    { node, code: ErrorCode.TC_CALL_AMBIGUOUS });
                return;
            }
            if (outcome.kind === 'unknown-argument') return;
            if (outcome.kind === 'no-match') {
                const providedTypes = args.map(arg => this.typeProvider.getType(arg).toString()).join(', ');
                accept('error',
                    `No matching 'init' method found for argument types (${providedTypes}). Available: ${signatures(matchingArityMethods)}`,
                    { node, code: ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD });
                return;
            }

            // The selected init (or, per member of a union bound, any init) must accept every argument.
            const selected = outcome.kind === 'resolved' ? [matchingArityMethods[outcome.index]] : matchingArityMethods;
            const argumentTypes = args.map(arg => this.typeProvider.getType(arg));
            // an unmarked parameter takes a const-qualified actual as its const form (3.7)
            const fitsParameter = (argType: TypeDescription, parameter: { type: TypeDescription; isMut: boolean }) =>
                this.isTypeCompatible(argType, parameter.type).success ||
                (!parameter.isMut && (this.typeUtils.hasConstAlternative(argType) || this.typeUtils.holdsReadOnly(argType)) &&
                    this.isTypeCompatible(argType, this.typeFactory.createConstType(parameter.type)).success);
            const foundMatch = selected.some(initMethod =>
                argumentTypes.every((argType, i) => fitsParameter(argType, initMethod.parameters[i])));

            // If no compatible init method found, report error with details; when only a const for a
            // `mut` parameter stops the one selected init, it is mutability.const-argument
            if (!foundMatch) {
                const onlyConst = selected.length === 1 && argumentTypes.every((argType, i) => fitsParameter(argType, selected[0].parameters[i]) ||
                    (selected[0].parameters[i].isMut && this.typeUtils.hasConstAlternative(argType) &&
                        this.typeUtils.discardsOnlyConst(argType, selected[0].parameters[i].type)));
                const errorCode = onlyConst ? ErrorCode.TC_CONST_ARGUMENT : ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH;
                const providedTypes = argumentTypes.map(t => t.toString()).join(', ');
                accept('error',
                    `No matching 'init' method found for argument types (${providedTypes}). Available: ${signatures(matchingArityMethods)}`,
                    {
                        node,
                        code: errorCode
                    }
                );
            }
        }

        // If we have no init method, it is fine as long we have 0 args
        if((initMethods.length == 0) && (argCount > 0)){
            accept('error',
                `Class has no \`init\` method, therefor \`new\` cannot accept any arguments`,
                {
                    node,
                    code: ErrorCode.TC_NEW_EXPRESSION_BAD_ARGS
                }
            );
        }
    }


    /**
     * Helper method to get a user-friendly name for a type kind.
     */
    private getTypeKindName(type: TypeDescription): string {
        if (isInterfaceType(type)) return 'interface';
        if (isStructType(type)) return 'struct';
        if (isEnumType(type)) return 'enum';
        if (isVariantType(type)) return 'variant';
        if (isFunctionType(type)) return 'function';
        if (isCoroutineType(type)) return 'coroutine';
        if (isArrayType(type)) return 'array type';
        if (isNullableType(type)) return 'nullable type';
        if (isUnionType(type)) return 'union type';
        if (isJoinType(type)) return 'join type';
        if (isTupleType(type)) return 'tuple type';
        if (isIntegerType(type) || isFloatType(type)) return 'primitive type';
        if (type.kind === TypeKind.Bool) return 'primitive type';
        if (type.kind === TypeKind.String) return 'primitive type';
        if (type.kind === TypeKind.Void) return 'primitive type';
        return 'type';
    }

    /**
     * Check array pattern for type compatibility.
     *
     * Validates that the matched expression type is actually an array.
     * This prevents errors like matching a u32 with an array pattern [first, second].
     *
     * Examples:
     * - match val: u32 { [x, y] => ... }  // ❌ Error on array pattern
     * - match arr: u32[] { [x, y] => ... } // ✅ OK
     */
    /**
     * Check pattern nodes for validation errors cached during type inference.
     *
     * During pattern type inference, the type provider detects mismatches
     * (e.g., array pattern on non-array type) and caches validation errors.
     * This method simply retrieves and reports those cached errors.
     *
     * IMPORTANT: We must trigger type inference first by getting the type of
     * a child variable pattern, which will cause the entire pattern tree to be inferred.
     */
    checkPatternErrors(node: AstNode, accept: ValidationAcceptor): void {
        
        // Trigger type inference by finding and inferring a child variable pattern
        // This ensures the pattern validation errors are cached before we check them
        if (ast.isArrayPattern(node) || ast.isStructPattern(node) || ast.isTypePattern(node)) {
            this.triggerPatternInference(node);
        }
        
        const error = this.typeProvider.getPatternValidationError(node);
        if (error) {
            accept('error', error.message, {
                node,
                code: error.code ?? ErrorCode.TC_PATTERN_TYPE_MISMATCH
            });
        }
    }

    /**
     * Triggers type inference for a pattern tree by finding a variable pattern
     * child and calling getType on it. This causes the entire pattern tree to
     * be inferred, including caching any validation errors.
     */
    private triggerPatternInference(pattern: AstNode): void {
        // Find a lowercase variable pattern in the tree (actual variable binding)
        const varPattern = this.findVariablePattern(pattern);
        if (varPattern) {
            // Calling getType on a variable pattern triggers inferMatchCasePattern
            // which infers the entire pattern tree and caches validation errors
            this.typeProvider.getType(varPattern);
        } else if (ast.isMatchCasePattern(pattern)) {
            // No lowercase variable patterns found (e.g., only uppercase type references).
            // Trigger pattern inference directly to cache validation errors.
            this.typeProvider.triggerMatchCasePatternInference(pattern);
        }
    }

    /**
     * Recursively finds the first lowercase variable pattern in a pattern tree.
     * Skips uppercase-starting patterns since those are type references, not variable bindings.
     */
    private findVariablePattern(node: AstNode): ast.VariablePattern | undefined {
        if (ast.isVariablePattern(node) && !this.typeProvider.isTypePattern(node)) {
            return node;
        }

        // Recursively search children
        for (const child of AstUtils.streamContents(node)) {
            const found = this.findVariablePattern(child);
            if (found) {
                return found;
            }
        }

        return undefined;
    }


    /** Qualifier normalization permits readonly element views, never shape widening. */
    private incompatibleArrayCast(source: TypeDescription, target: TypeDescription, seen = new Set<TypeDescription>()): boolean {
        const base = (type: TypeDescription) => {
            const resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(type));
            return isNullableType(resolved) ? this.typeUtils.resolveDeepIfReference(resolved.baseType) : resolved;
        };
        const from = base(source);
        const to = base(target);
        if (isUnionType(from)) {
            // A union is not a route around the invariant element check. A cyclic
            // source does not establish that every alternative permits the view.
            if (seen.has(from)) return true;
            const next = new Set(seen).add(from);
            return from.types.some(member => this.incompatibleArrayCast(member, target, next));
        }
        if (!isArrayType(from) || !isArrayType(to)) return false;
        const readonly = this.typeUtils.isConstQualified(source) || this.typeUtils.isConstQualified(target);
        return !this.typeUtils.areTypesEqual(
            readonly ? this.typeFactory.createConstType(from.elementType) : from.elementType,
            readonly ? this.typeFactory.createConstType(to.elementType) : to.elementType
        ).success;
    }

    /** Validate ordinary conversions and checked casts; null unwrapping is a separate operation. */
    checkTypeCastExpression = (node: ast.TypeCastExpression, accept: ValidationAcceptor): void => {
        // Get source and target types
        const sourceType = this.typeProvider.getType(node.left);
        const targetType = this.typeUtils.contextualizeConstructorType(sourceType, this.typeProvider.getType(node.destType));

        // Resolve reference types
        const resolvedSource = this.typeUtils.resolveIfReference(sourceType);
        const resolvedTarget = this.typeUtils.resolveIfReference(targetType);

        // Skip validation if either is an error type
        if (isErrorType(resolvedSource) || isErrorType(resolvedTarget)) {
            return;
        }

        const castType = node.castType;

        if (this.reportVoidValue(node.left, sourceType, 'it cannot be cast', accept)) return;

        // Each generic instance answers membership for its own types. This precedes
        // concrete view restrictions: a mismatching instance returns null, no view.
        if (castType === 'as?' && (containsGenericType(resolvedSource) || containsGenericType(resolvedTarget))) return;

        // Runtime shape checks cannot create an unapproved array view.
        if (this.incompatibleArrayCast(resolvedSource, resolvedTarget)) {
            accept('error', 'Invalid cast: Array casts require identical element types; unchecked array views are not permitted.', {
                node: node.destType, code: ErrorCode.TC_CAST_INVALID_REGULAR_CAST
            });
            return;
        }

        // REGULAR CAST (as): Must be trivially safe. A type parameter is checked per instance.
        const bare = (t: TypeDescription) => {
            const r = this.typeUtils.resolveDeepIfReference(t);
            return isGenericType(isNullableType(r) ? this.typeUtils.resolveDeepIfReference(r.baseType) : r);
        };
        if (castType === 'as' && (bare(resolvedSource) || bare(resolvedTarget))) return;
        if (castType === 'as') {
            // the target as written: a generic variant's arguments are read from its reference
            const castResult = this.typeUtils.canCastOrdinary(resolvedSource, targetType);
            // A number may not be one of an enum's cases: it converts with `as?`.
            const numberSource = this.typeUtils.resolveDeepIfReference(resolvedSource);
            const enumTarget = this.typeUtils.resolveDeepIfReference(resolvedTarget);
            if (this.isNumberType(numberSource) && isEnumType(enumTarget)) {
                accept('error', `Invalid cast from '${sourceType.toString()}' to '${targetType.toString()}': a number may not be one of the enum's cases; convert it with 'as?'.`, {
                    node: node.destType,
                    code: ErrorCode.TC_CAST_INVALID_REGULAR_CAST
                });
                return;
            }
            if (!castResult.success) {
                const errorCode = ErrorCode.TC_CAST_INVALID_REGULAR_CAST;
                const errorMsg = castResult.message
                    ? `Invalid cast from '${sourceType.toString()}' to '${targetType.toString()}': ${castResult.message}.`
                    : `Invalid cast from '${sourceType.toString()}' to '${targetType.toString()}'.`;
                accept('error', errorMsg, {
                    node: node.destType,
                    code: errorCode
                });
            }
            return;
        }

        // Checked casts retain their own runtime-test restrictions.
        const checkedCastError = this.checkedCastError(resolvedSource, resolvedTarget);
        if (checkedCastError) {
            accept('error', `Invalid '${castType}' from '${sourceType.toString()}' to '${targetType.toString()}': ${checkedCastError}.`, {
                node: node.destType,
                code: ErrorCode.TC_CAST_INVALID_REGULAR_CAST
            });
            return;
        }

        // Number-to-enum casts inspect the numeric value, a distinct operation from
        // type membership. Keep that contract separate from type-only decisions.
        const presentSource = isNullableType(resolvedSource) ? this.typeUtils.resolveIfReference(resolvedSource.baseType) : resolvedSource;
        if (this.isNumberType(presentSource) && isEnumType(resolvedTarget)) return;
        if (this.namesGenericValue(node.left)) return;
        const decision = this.typeUtils.decideTypeTest(sourceType, targetType);
        if (decision.kind !== 'decided') return;
        accept('warning', decision.value
            ? `Unnecessary safe cast from '${sourceType.toString()}' to '${targetType.toString()}': Cast is guaranteed to succeed. Use regular cast 'as' instead.`
            : `Safe cast guaranteed to fail from '${sourceType.toString()}' to '${targetType.toString()}': the result is always null.`, {
            node: node.destType,
            code: decision.value ? WarningCode.TC_CAST_UNNECESSARY_SAFE_CAST : WarningCode.TC_CAST_SAFE_CAST_ALWAYS_NULL
        });


    }










    /**
     * The reason a cast between two concrete types can never be made (cast.impossible),
     * or undefined. Used for the casts of a generic body, once per instance.
     */
    private concreteCastError(sourceType: TypeDescription, targetType: TypeDescription, castType: string): string | undefined {
        const source = this.typeUtils.resolveIfReference(sourceType);
        const target = this.typeUtils.resolveIfReference(targetType);
        if (isErrorType(source) || isErrorType(target) || source.kind === TypeKind.Void) return undefined;
        if (castType === 'as?') {
            const shape = (type: TypeDescription): TypeDescription => {
                const value = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(type));
                return isNullableType(value) ? shape(value.baseType) : value;
            };
            // Generic membership can be false without making the operation illegal.
            // Opaque casts are explicitly forbidden, including identity casts.
            return isOpaqueType(shape(source)) || isOpaqueType(shape(target)) ? 'opaque types do not permit casts' : undefined;
        }
        if (this.incompatibleArrayCast(source, target)) {
            return 'array casts require identical element types; unchecked array views are not permitted';
        }
        if (castType === 'as') {
            if (this.isNumberType(this.typeUtils.resolveDeepIfReference(source)) && isEnumType(this.typeUtils.resolveDeepIfReference(target))) {
                return `a number may not be one of the enum's cases; convert it with 'as?'`;
            }
            const castResult = this.typeUtils.canCastOrdinary(source, target);
            return castResult.success ? undefined : (castResult.message ?? 'the types are unrelated');
        }
        return undefined;
    }

    /**
     * Casts in a generic function's body are checked again for each instance a call
     * creates (2.6.5, 2.9.18.2): a cast the template leaves to its instances, or one whose
     * concrete types can never be related, is reported at the call that creates the
     * instance, naming the cast.
     */
    private checkInstanceCasts = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const instances = this.genericInstances.specializedTargets(node);
        // Incomplete target sets remain unresolved in GenericInstances; this local
        // validation checks known bodies and is not a proof about unknown targets.
        for (const {fn,bindings} of instances.targets) {
            if (!bindings.size) continue;
            const body = fn.body ?? fn.expr;
            if (!body) continue;
            const name = ast.isFunctionDeclaration(fn) ? fn.name : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
            const instanceName = `${name}<${[...bindings.values()].map(t => t.toString()).join(', ')}>`;
            for (const cast of this.genericInstances.reachableEvents(fn,bindings).casts) {
                const source = this.typeProvider.getType(cast.left);
                const target = this.typeProvider.getType(cast.destType);
                if (!containsGenericType(source) && !containsGenericType(target)) continue;
                const concreteSource = this.typeUtils.substituteGenericBindings(source, bindings);
                const concreteTarget = this.typeUtils.substituteGenericBindings(target, bindings);
                if (containsGenericType(concreteSource) || containsGenericType(concreteTarget)) continue;
                const error = this.concreteCastError(concreteSource, concreteTarget, cast.castType);
                if (!error) continue;
                const line = (cast.$cstNode?.range.start.line ?? 0) + 1;
                accept('error',
                    `In the instance ${instanceName}, the cast '${cast.castType} ${concreteTarget.toString()}' on line ${line} relates '${concreteSource.toString()}' and '${concreteTarget.toString()}': ${error}.`,
                    { node, code: ErrorCode.TC_CAST_INVALID_REGULAR_CAST });
            }
        }
    };

    /**
     * A foreach over a value of a type parameter is checked for each instance (2.6.5,
     * 2.10.7): an instance whose source has no iteration contract is reported at the call
     * that creates it, naming the foreach.
     */
    private checkInstanceForeach = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const instances = this.genericInstances.specializedTargets(node);
        for (const { fn, bindings } of instances.targets) {
            if (!bindings.size) continue;
            const body = fn.body ?? fn.expr;
            if (!body) continue;
            const name = ast.isFunctionDeclaration(fn) ? fn.name : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
            const instanceName = `${name}<${[...bindings.values()].map(t => t.toString()).join(', ')}>`;
            for (const loop of this.genericInstances.reachableEvents(fn, bindings).foreachs) {
                const source = this.typeProvider.getType(loop.collection);
                if (!containsGenericType(source)) continue;
                const concrete = this.typeUtils.substituteGenericBindings(source, bindings);
                if (containsGenericType(concrete)) continue;
                const problem = this.typeProvider.foreachSourceProblem(concrete);
                if (!problem) continue;
                const line = (loop.$cstNode?.range.start.line ?? 0) + 1;
                accept('error',
                    `In the instance ${instanceName}, the foreach on line ${line} iterates a '${concrete.toString()}', which is not iterable: ${problem}.`,
                    { node, code: ErrorCode.TC_FOREACH_NOT_ITERABLE });
            }
        }
    };

    /**
     * call.no-overload-for-member (2.6.5): an instance created here has no overload for a
     * call its generic code makes with an argument of a type parameter. call.ambiguous: its
     * actual argument fits several overloads equally well. function.duplicate-overload (3.9
     * step 1): its type arguments give a type it names two methods with the same parameters.
     */
    private checkInstanceOverloads = (node: ast.FunctionCall | ast.NewExpression | ast.QualifiedReference | ast.MemberAccess | ast.BinaryExpression, accept: ValidationAcceptor): void => {
        const failure = this.instanceOverloads.failureAt(node);
        if (!failure) return;
        if (failure.duplicate !== undefined) {
            accept('error', `'${failure.argument.toString()}', named on line ${failure.line} in the instance ${failure.instance} created here, ` +
                `has two '${failure.callee}' methods with the same parameter types (${failure.duplicate}): its type arguments make two overloads one signature.`,
                { node, code: ErrorCode.TC_DUPLICATE_FUNCTION_OVERLOAD });
            return;
        }
        if (failure.awaitedHandle) {
            accept('error', `'${failure.callee}' on line ${failure.line} in the instance ${failure.instance} created here waits for processes whose result is ` +
                `'${failure.argument.toString()}': one that did not end with Ok would leave no handle in its slot - give the result a nullable type.`,
                { node, code: ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH });
            return;
        }
        if (failure.ambiguous) {
            accept('error', `ambiguous call to '${failure.callee}' on line ${failure.line} in the instance ${failure.instance} created here: ` +
                `${failure.ambiguous.join(', ')} accept '${failure.argument.toString()}' equally well.`,
                { node, code: ErrorCode.TC_CALL_AMBIGUOUS });
            return;
        }
        accept('error', `No overload of '${failure.callee}' accepts '${failure.argument.toString()}', needed by the instance ${failure.instance} created here.`,
            { node, code: ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER });
    };

    private checkedCastError(source: TypeDescription, target: TypeDescription): string | undefined {
        const shape = (type: TypeDescription) => this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(type));
        const src = shape(source);
        const tgt = shape(target);
        const strip = (t: TypeDescription) => isNullableType(t) ? shape(t.baseType) : t;
        const s = strip(src);
        const t = strip(tgt);

        const isNum = (x: TypeDescription) => isIntegerType(x) || isFloatType(x);
        const isTaglessValue = (x: TypeDescription) => isNum(x) || x.kind === TypeKind.Bool || isEnumType(x);
        const isObject = (x: TypeDescription) => isClassType(x) || !!this.typeUtils.asInterfaceType(x) ||
            isVariantType(x) || isVariantConstructorType(x);
        const isUnknown = (x: TypeDescription) => x.kind === TypeKind.Any || x.kind === TypeKind.Unset ||
            isGenericType(x) || isErrorType(x);

        if (isOpaqueType(s) || isOpaqueType(t)) {
            return `opaque types do not permit casts`;
        }
        // `n as? E` gives the case of E whose value is n, or null; `11.0 as? E` too (2.9.18.2).
        if (isNum(s) && isEnumType(t)) {
            return undefined;
        }
        if (this.typeUtils.areTypesEqual(s, t).success) return undefined;
        // A function value carries no run-time type that a test could inspect (2.9.18.2).
        if (isFunctionType(s) && isFunctionType(t) && !this.typeUtils.isAssignable(s, t).success) {
            return 'a function value carries no run-time type to test; its type does not fit the target';
        }
        // A variant value is tested by its constructor: one of the target's constructors of the
        // same name must take the same payload (3.3.3).
        const ctorPayload = (c: { parameters: readonly { name: string; type: TypeDescription }[] }) => c.parameters;
        const sourceCtors = isVariantConstructorType(s) ? s.baseVariant.constructors.filter(c => c.name === s.constructorName)
            : isVariantType(s) ? s.constructors : undefined;
        const targetCtors = isVariantConstructorType(t) ? t.baseVariant.constructors.filter(c => c.name === t.constructorName)
            : isVariantType(t) ? t.constructors : undefined;
        const generic = (cs: readonly { parameters: readonly { type: TypeDescription }[] }[]) => cs.some(c => c.parameters.some(f => containsGenericType(f.type)));
        if (sourceCtors && targetCtors && !generic(sourceCtors) && !generic(targetCtors)) {
            const samePayload = (a: typeof sourceCtors[number], b: typeof targetCtors[number]) => {
                const pa = ctorPayload(a), pb = ctorPayload(b);
                return pa.length === pb.length && pa.every((f, i) => f.name === pb[i].name &&
                    this.typeUtils.areTypesEqual(f.type, pb[i].type).success && this.typeUtils.isAssignable(f.type, pb[i].type).success &&
                    this.typeUtils.isAssignable(pb[i].type, f.type).success);
            };
            const named = targetCtors.filter(tc => sourceCtors.some(sc => sc.name === tc.name));
            if (named.length > 0 && !named.some(tc => sourceCtors.some(sc => sc.name === tc.name && samePayload(sc, tc)))) {
                return 'no constructor of the target has the payload of the value\'s constructor of that name';
            }
        }
        if (isStructType(s) && isStructType(t)) {
            // A checked cast tests the shape a literal has on its own (2.9.18.2): its fields
            // are compared as stored fields, not as a fresh literal's values.
            const stored = this.typeUtils.isFreshLiteral(s) ? this.typeFactory.createStructType(s.fields, s.isAnonymous, s.node) : s;
            const presentSource = this.typeUtils.isConstQualified(source) ? this.typeFactory.createConstType(stored) : stored;
            const view = this.typeUtils.preserveConstInView(presentSource, t, true);
            if (!this.typeUtils.isConversionFreeAssignable(presentSource, view).success) {
                return 'the struct view does not fit; no runtime shape test can establish missing or incompatible fields';
            }
        }
        if (isTaglessValue(s) && isTaglessValue(t) && (isNum(s) || isNum(t))) {
            return `different numeric/basic types convert with 'as', not 'as?'`;
        }
        if ((isObject(s) && isArrayType(t)) || (isArrayType(s) && isObject(t))) {
            return `cannot cast between an object type and an array`;
        }
        if ((isNum(s) && isObject(t)) || (isObject(s) && isNum(t))) {
            return `cannot cast between a numeric value and an object type`;
        }

        if (isNullableType(src) || src.kind === TypeKind.Null || isUnknown(s) || isUnknown(t) ||
            isObject(s) || isObject(t) || isEnumType(s) || isEnumType(t)) {
            return undefined;
        }
        const isStringLike = (x: TypeDescription) => x.kind === TypeKind.String || x.kind === TypeKind.StringLiteral ||
            x.kind === TypeKind.StringEnum;
        const isPointerLike = (x: TypeDescription) => isStructType(x) || isArrayType(x) || isStringLike(x);
        if ((isNum(s) && isPointerLike(t) && !isStringLike(t)) || (isPointerLike(s) && isNum(t))) {
            return `cannot cast between a numeric value and an object type`;
        }
        if (isArrayType(s) && isArrayType(t)) {
            const se = this.typeUtils.resolveDeepIfReference(s.elementType);
            const te = this.typeUtils.resolveDeepIfReference(t.elementType);
            if (isNum(se) && isNum(te) && se.kind !== te.kind) {
                return `a cast does not convert array elements; map them explicitly`;
            }
            if (isNum(se) !== isNum(te) && !isUnknown(se) && !isUnknown(te) && !isNeverType(se)) {
                return `cannot cast between arrays of unrelated element types`;
            }
        }
        return undefined;
    }

    /**
     * The arguments of a variant's own type parameters, given those written for `written`, the
     * variant or an alias of it: each alias passes its arguments on through its definition
     * (2.3.2). Undefined when the chain does not lead to the variant.
     */
    private variantArguments(written: ast.TypeDeclaration, args: TypeDescription[], variant: ast.TypeDeclaration): TypeDescription[] | undefined {
        let declaration = written;
        let current = args;
        for (let depth = 0; declaration !== variant && depth < 16; depth++) {
            const definition = declaration.definition;
            const next = ast.isReferenceType(definition) ? definition.field?.ref : undefined;
            if (!ast.isReferenceType(definition) || !ast.isTypeDeclaration(next)) return undefined;
            const bound = new Map(declaration.genericParameters.map((p, i) => [p.name, current[i]]));
            current = definition.genericArgs.map(a => this.typeUtils.substituteGenerics(this.typeProvider.getType(a), bound));
            declaration = next;
        }
        return declaration === variant ? current : undefined;
    }

    /**
     * A name whose declared type involves a type parameter: generic code answers its `is` and
     * `as?` tests per instance, even where a test has narrowed it (2.9.17, 2.9.18).
     */
    private namesGenericValue(e: ast.Expression): boolean {
        const declaration = ast.isQualifiedReference(e) ? e.reference.ref : undefined;
        if (!declaration) return false;
        try {
            return containsGenericType(this.typeProvider.getType(declaration));
        } catch {
            return false;
        }
    }

    /**
     * Check instance check expressions (`is` operator) for valid RHS types.
     *
     * The `is` operator checks if a value is an instance of a type at runtime.
     * Only certain types support runtime type checking:
     * - Class types (check if instance is of that class)
     * - Interface types (check if instance implements that interface)
     * - Variant types (check if value is any constructor of that variant)
     * - Variant constructor types (check if value is that specific constructor)
     * - null (check if value is null)
     *
     * Examples:
     * ```tc
     * let x: Animal = ...
     * if x is Cat { ... }                    // ✅ OK - Cat is a class
     *
     * let y: any = ...
     * if y is Drawable { ... }               // ✅ OK - Drawable is an interface
     *
     * let opt: Option<u32> = ...
     * if opt is Option.Some { ... }          // ✅ OK - Option.Some is a variant constructor
     * if opt is Option { ... }               // ✅ OK - Option is a variant
     *
     * let n: u32 = ...
     * if n is u32 { ... }                    // ❌ Error - u32 is a primitive type
     * if n is string { ... }                 // ❌ Error - string is a primitive type
     * ```
     */
    checkInstanceCheckExpression = (node: ast.InstanceCheckExpression, accept: ValidationAcceptor): void => {
        const sourceType = this.typeProvider.getType(node.left);
        if (this.reportVoidValue(node.left, sourceType, 'it cannot be tested with is', accept)) return;
        const destType = this.typeProvider.getType(node.destType);
        if (this.namesGenericValue(node.left)) return;
        const decision = this.typeUtils.decideTypeTest(sourceType, destType);
        if (decision.kind === 'decided') {
            accept('warning',
                `Constant 'is' check: '${sourceType.toString()}' tested against '${destType.toString()}' is always ${decision.value}.`,
                { node: node.destType, code: WarningCode.TC_CONSTANT_CONDITION }
            );
        }
    }


    /**
     * Check if a generic constraint defines a specific operator.
     *
     * This checks if the constraint (interface, union, or join type) has a method
     * that corresponds to the given operator. For example, checking if a constraint
     * defines the '+' operator by looking for a method named '+'.
     *
     * CRITICAL: This must check inherited methods too! If Numeric extends Addable,
     * and Addable defines '+', then Numeric also defines '+'.
     *
     * @param constraint The constraint type (interface, union, or join)
     * @param operatorName The operator to check for (e.g., '+', '-', '*')
     * @returns true if the constraint defines this operator
     */
    private constraintDefinesOperator(constraint: TypeDescription, operatorName: string): boolean {
        // Resolve the constraint if it's a reference
        const resolvedConstraint = this.typeUtils.resolveIfReference(constraint);
        
        // Handle union constraints: T: Interface1 | Interface2
        // The generic can use operators defined in ANY of the union members
        if (isUnionType(resolvedConstraint)) {
            return resolvedConstraint.types.some(t => this.constraintDefinesOperator(t, operatorName));
        }
        
        // Handle join constraints: T: Interface1 & Interface2
        // The generic can use operators defined in ANY of the joined types
        if (isJoinType(resolvedConstraint)) {
            return resolvedConstraint.types.some(t => this.constraintDefinesOperator(t, operatorName));
        }
        
        // Handle interface constraints: check if the interface defines the operator method
        // CRITICAL: Must check ALL methods including inherited ones!
        if (isInterfaceType(resolvedConstraint)) {
            // Collect all methods including inherited ones
            const allMethods = this.typeUtils.collectAllInterfaceMethods(resolvedConstraint);
            // Check if any method (direct or inherited) is named after this operator
            return allMethods.some(method =>
                method.names.includes(operatorName)
            );
        }
        
        // For other constraint types (classes, etc.), we don't support operator overloading
        // through constraints yet, so return false
        return false;
    }

    /** The bound of a type parameter value, or undefined for a value that is not one. */
    private genericBound(type: TypeDescription): { generic: GenericTypeDescription; bound?: TypeDescription } | undefined {
        if (!isGenericType(type)) return undefined;
        const bound = type.constraint
            ?? (type.declaration?.constraint ? this.typeProvider.getType(type.declaration.constraint) : undefined);
        return { generic: type, bound };
    }

    /**
     * The alternatives of a union bound, nested unions flattened, as written: alternatives
     * with one shape stay distinct. Undefined for another bound.
     */
    private unionAlternatives(operand: { generic: GenericTypeDescription; bound?: TypeDescription }): TypeDescription[] | undefined {
        const written = operand.generic.declaration?.constraint;
        if (written && ast.isUnionType(written)) {
            const flatten = (n: ast.DataType): ast.DataType[] => ast.isUnionType(n) ? [...flatten(n.left), ...flatten(n.right)] : [n];
            return flatten(written).flatMap(n => {
                const type = this.typeProvider.getType(n);
                return this.resolvedAlternatives(type) ?? [type];
            });
        }
        return this.resolvedAlternatives(operand.bound);
    }

    private resolvedAlternatives(bound: TypeDescription | undefined): TypeDescription[] | undefined {
        if (!bound) return undefined;
        const resolved = this.typeUtils.resolveIfReference(bound);
        if (!isUnionType(resolved)) return undefined;
        return resolved.types.flatMap(t => this.resolvedAlternatives(t) ?? [t]);
    }

    /** A class or interface: an alternative whose operators are its methods. */
    private isNominalAlternative(type: TypeDescription): boolean {
        const resolved = this.typeUtils.resolveIfReference(type);
        return isClassType(resolved) || isInterfaceType(resolved);
    }

    /** The operator methods of a class, an interface, a join of interfaces or a struct with a prototype. */
    private operatorMethodsOf(type: TypeDescription, op: string): MethodType[] {
        return this.typeProvider.operatorMethodsOf(type, op);
    }

    /** Whether an unsuffixed numeric literal adapts to every alternative of a union bound. */
    private literalFitsAlternatives(expr: ast.Expression | undefined, alternatives: TypeDescription[]): boolean {
        if (!expr) return false;
        const literal = this.adaptableLiteral(expr);
        if (!literal) return false;
        return alternatives.every(t => {
            const numeric = this.numericOperandType(this.typeUtils.resolveIfReference(t));
            return numeric !== undefined && (literal === 'integer' || isFloatType(numeric));
        });
    }

    /** A primitive alternative supports the built-in binary operator between two of its values. */
    private primitiveSupportsBinary(op: string, type: TypeDescription): boolean {
        const resolved = this.typeUtils.resolveIfReference(type);
        if (['&&', '||'].includes(op)) return false;
        if (['<<', '>>', '&', '|', '^'].includes(op)) {
            const numeric = this.numericOperandType(resolved);
            return numeric !== undefined && !isFloatType(numeric);
        }
        if (['<', '>', '<=', '>='].includes(op)) return this.numericOperandType(resolved) !== undefined || isEnumType(resolved);
        if (op === '+' && isStringConcatenationType(resolved)) return true;
        return this.numericOperandType(resolved) !== undefined;
    }

    /** A primitive alternative supports the built-in unary or postfix operator (2.6.4). */
    private primitiveSupportsUnary(op: string, type: TypeDescription): boolean {
        const resolved = this.typeUtils.resolveIfReference(type);
        const numeric = this.numericOperandType(resolved);
        if (op === '-') return numeric !== undefined && !(isIntegerType(numeric) && !numeric.signed);
        if (op === '+' || op === '++' || op === '--') return numeric !== undefined;
        if (op === '~') return numeric !== undefined && !isFloatType(numeric);
        if (op === '!') return resolved.kind === TypeKind.Bool;
        if (op === '#') return numeric !== undefined || resolved.kind === TypeKind.Bool || isStringConcatenationType(resolved);
        return false;
    }

    /** Whether a value of this type has a text form under string concatenation (2.9.6). */
    private concatenates(type: TypeDescription): boolean {
        const resolved = this.typeUtils.resolveIfReference(type);
        return isStringConcatenationType(resolved) || valUtils.isNumericType(resolved) || resolved.kind === TypeKind.Bool;
    }

    private reportMissingOperatorConstraint(node: AstNode, op: string, generic: GenericTypeDescription, accept: ValidationAcceptor): void {
        accept('error', `Operator '${op}' on the type parameter '${generic.name}' needs a bound or an operator constraint that provides it.`,
            { node, code: ErrorCode.TC_GENERIC_MISSING_OPERATOR_CONSTRAINT });
    }

    private reportUnionMember(node: AstNode, message: string, accept: ValidationAcceptor): void {
        accept('error', message, { node, code: ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER });
    }

    /**
     * A binary operator with a type parameter operand (2.6.4): it is universal (`==`, `!=`),
     * declared by an operator constraint, or provided by the left operand's bound. A union
     * bound provides what every alternative supports; a union of classes and interfaces is
     * called per alternative, and an alternative without a fitting operator is
     * call.no-overload-for-member (2.6.5). Returns true when the operator was judged.
     */
    private checkGenericBinaryOperator(node: ast.BinaryExpression, op: string, leftType: TypeDescription,
                                       rightType: TypeDescription, accept: ValidationAcceptor): boolean {
        if (['&&', '||', '??'].includes(op)) return false;
        const left = this.genericBound(leftType);
        const right = this.genericBound(rightType);
        if (!left && !right) return false;
        if (this.hasMatchingOperatorConstraint(op, leftType, rightType, node)) return true;
        if (op === '==' || op === '!=') return false;

        if (!left) {
            const alternatives = this.unionAlternatives(right!);
            if (alternatives) {
                if (op === '+' && isStringConcatenationType(leftType) && alternatives.every(t => this.concatenates(t))) return true;
                if (this.literalFitsAlternatives(node.left, alternatives) && alternatives.every(t => this.primitiveSupportsBinary(op, t))) return true;
            }
            this.reportMissingOperatorConstraint(node, op, right!.generic, accept);
            return true;
        }

        const sameParameter = !!right && right.generic.declaration === left.generic.declaration && right.generic.name === left.generic.name;
        const alternatives = this.unionAlternatives(left);
        if (alternatives) {
            if (op === '+' && isStringConcatenationType(rightType) && alternatives.every(t => this.concatenates(t))) return true;
            if (alternatives.every(t => this.isNominalAlternative(t))) {
                return this.checkUnionMemberOperator(node, op, left.generic, alternatives, [sameParameter ? undefined : rightType], [node.right], accept) || true;
            }
            const operandFits = sameParameter || this.literalFitsAlternatives(node.right, alternatives);
            const supported = operandFits && alternatives.every(t => this.isNominalAlternative(t)
                ? this.operatorMethodsOf(t, op).some(m => m.parameters.length === 1 &&
                    (isSelfType(m.parameters[0].type) || this.isTypeCompatible(t, m.parameters[0].type).success))
                : this.primitiveSupportsBinary(op, t));
            if (!supported) this.reportMissingOperatorConstraint(node, op, left.generic, accept);
            return true;
        }

        if (left.bound && this.operatorMethodsOf(left.bound, op).some(m => m.parameters.length === 1)) return true;
        this.reportMissingOperatorConstraint(node, op, left.generic, accept);
        return true;
    }

    /**
     * An operator called through a union bound of classes and interfaces: every alternative
     * declares it for these operands, taking one parameter list and giving results that
     * agree (2.6.5, 2.9.13). An `undefined` operand is the type parameter itself, which is
     * the alternative in each instance.
     */
    private checkUnionMemberOperator(node: AstNode, op: string, generic: GenericTypeDescription, alternatives: TypeDescription[],
                                     operands: (TypeDescription | undefined)[], operandExprs: (ast.Expression | undefined)[],
                                     accept: ValidationAcceptor): boolean {
        const chosen: MethodType[] = [];
        for (const alternative of alternatives) {
            const all = this.operatorMethodsOf(alternative, op);
            const method = all.filter(m => m.parameters.length === operands.length).find(m => m.parameters.every((p, i) => {
                const operand = operands[i];
                if (!operand) return isSelfType(p.type) || this.isTypeCompatible(alternative, p.type).success;
                const expr = operandExprs[i];
                return this.isTypeCompatible(operand, p.type).success ||
                    (!!expr && this.literalAdaptsTo(expr, this.typeUtils.resolveIfReference(p.type)));
            }));
            if (!method) {
                this.reportUnionMember(node, all.length
                    ? `Operator '${op}' of '${alternative.toString()}', an alternative of the bound of '${generic.name}', does not accept these operands.`
                    : `Operator '${op}' is not defined by '${alternative.toString()}', an alternative of the bound of '${generic.name}'.`, accept);
                return false;
            }
            chosen.push(method);
        }
        const same = (a: TypeDescription, b: TypeDescription) => isSelfType(a) === isSelfType(b) &&
            (isSelfType(a) || this.typeUtils.areTypesEqual(a, b).success);
        const first = chosen[0];
        if (!chosen.every(m => m.parameters.every((p, i) => same(p.type, first.parameters[i].type)))) {
            this.reportUnionMember(node, `Operator '${op}' takes different operands across the alternatives of the bound of '${generic.name}'.`, accept);
            return false;
        }
        const fits = (a: TypeDescription, b: TypeDescription) => same(a, b) ||
            this.isTypeCompatible(a, b).success || this.isTypeCompatible(b, a).success;
        if (!chosen.every(m => fits(m.returnType, first.returnType))) {
            this.reportUnionMember(node, `Operator '${op}' gives incompatible results across the alternatives of the bound of '${generic.name}'.`, accept);
            return false;
        }
        return true;
    }

    /**
     * `x[i]` and `x[i] = v` with `x` of a type parameter call its bound's index operator
     * (2.6.4, 2.9.14): a bound without it, a union of primitives or a bare parameter provides
     * none; under a union of classes and interfaces every alternative declares it.
     */
    checkGenericIndexOperator = (node: ast.IndexAccess | ast.IndexSet, accept: ValidationAcceptor): void => {
        let base = this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr));
        if (isNullableType(base) && ast.isIndexAccess(node)) base = this.typeUtils.resolveIfReference(base.baseType);
        const operand = this.genericBound(base);
        const op = ast.isIndexSet(node) ? '[]=' : '[]';
        if (!operand) {
            const args = ast.isIndexSet(node) ? [...node.indexes, node.value] : node.indexes ?? [];
            const receiver = this.typeProvider.getType(node.expr);
            if (this.checkGenericOperatorMethod(node, receiver, op, args.map(a => this.typeProvider.getType(a)), accept, args)) return;
            this.unionArgumentDispatch(node, op, this.receiverMethods(receiver, op), args, accept);
            return;
        }
        const arity = (node.indexes?.length ?? 0) + (ast.isIndexSet(node) ? 1 : 0);
        const alternatives = this.unionAlternatives(operand);
        if (alternatives && alternatives.every(t => this.isNominalAlternative(t))) {
            for (const alternative of alternatives) {
                const methods = this.operatorMethodsOf(alternative, op);
                if (methods.some(m => m.parameters.length === arity)) continue;
                this.reportUnionMember(node, methods.length
                    ? `Operator '${op}' of '${alternative.toString()}', an alternative of the bound of '${operand.generic.name}', does not accept these operands.`
                    : `Operator '${op}' is not defined by '${alternative.toString()}', an alternative of the bound of '${operand.generic.name}'.`, accept);
                return;
            }
            return;
        }
        if (!alternatives && operand.bound && this.operatorMethodsOf(operand.bound, op).length > 0) return;
        this.reportMissingOperatorConstraint(node, op, operand.generic, accept);
    }

    /**
     * `x[-i]` and `x[-i] = v` call the receiver's `[-]` and `[-]=` (2.9.14): a method with type
     * parameters of its own is instantiated by the index and the value (2.6.5).
     */
    checkGenericReverseIndexOperator = (node: ast.ReverseIndexAccess | ast.ReverseIndexSet, accept: ValidationAcceptor): void => {
        const args = ast.isReverseIndexSet(node) ? [node.index, node.value] : [node.index];
        this.checkGenericOperatorMethod(node, this.typeProvider.getType(node.expr), ast.isReverseIndexSet(node) ? '[-]=' : '[-]',
            args.map(a => this.typeProvider.getType(a)), accept, args);
    }

    /**
     * `f(x)` with `f` of a type parameter bounded by a union of classes and interfaces calls
     * the `()` operator every alternative declares for the arguments (2.6.5, 2.9.13).
     */
    checkGenericCallOperator = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const callee = this.genericBound(this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr)));
        if (!callee) return;
        const args = node.args ?? [];
        const alternatives = this.unionAlternatives(callee);
        if (alternatives && alternatives.every(t => this.isNominalAlternative(t))) {
            this.checkUnionMemberOperator(node, '()', callee.generic, alternatives, args.map(a => this.typeProvider.getType(a)), args, accept);
        }
    }

    /**
     * A member of a value whose type parameter is bounded by a union exists only when every
     * alternative declares it with one signature (2.9.13, call.no-overload-for-member).
     */
    /** member.instance-through-type (2.9.13): a struct field, a prototype method or an array or string member read through the type's name. */
    checkTypeNameMember = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        if (!node.element?.ref) return;
        const typeName = this.typeProvider.typeNameReceiver(node.expr);
        if (!typeName) return;
        const wrongSide = this.typeProvider.wrongSideMember(node, node.element.$refText);
        if (wrongSide) accept('error', wrongSide.message, { node, property: 'element', code: wrongSide.code });
    }

    checkUnionBoundMember = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        if (node.element?.ref || !node.element?.$refText) return;
        const receiver = this.genericBound(this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr)));
        if (!receiver || !this.unionAlternatives(receiver)) return;
        accept('error', `Member '${node.element.$refText}' is not declared with one signature by every alternative of the bound of '${receiver.generic.name}'.`,
            { node, property: 'element', code: ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER });
    }

    /**
     * A generic type's operator constraints are checked wherever the type is written with
     * concrete type arguments (2.3.4, 2.6.4): `Num<bool>` with `(T + T) -> T` is
     * generic.operator-not-satisfied.
     */
    checkTypeOperatorConstraints = (node: ast.ReferenceType, accept: ValidationAcceptor): void => {
        const decl = node.field?.ref;
        if (!ast.isTypeDeclaration(decl) || !decl.operatorConstraints?.length) return;
        const args = node.genericArgs ?? [];
        if (args.length === 0 || args.length !== decl.genericParameters.length) return;
        const substitutions = new Map<string, TypeDescription>();
        decl.genericParameters.forEach((p, i) => substitutions.set(p.name, this.typeProvider.getType(args[i])));
        if ([...substitutions.values()].some(t => containsGenericType(t))) return;
        this.validateOperatorConstraints(decl.operatorConstraints, substitutions, node, accept);
    }

    /**
     * A call of an overloaded method or operator whose argument's type parameter is bounded
     * by a union picks an overload for every alternative (2.6.5, 3.9): one that reaches none
     * is call.no-overload-for-member. 'none' when no argument has such a bound.
     */
    private unionArgumentDispatch(node: AstNode, name: string, candidates: readonly MethodType[],
                                  args: readonly ast.Expression[], accept: ValidationAcceptor): 'none' | 'ok' | 'reported' {
        const types = args.map(arg => this.typeUtils.resolveIfReference(this.typeProvider.getType(arg)));
        const index = types.findIndex(t => { const g = this.genericBound(t); return !!g && !!this.unionAlternatives(g); });
        if (index < 0 || candidates.length === 0) return 'none';
        // A method that takes the arguments as they are needs no choice per alternative.
        const direct = candidates.some(c => args.length <= c.parameters.length &&
            c.parameters.slice(args.length).every(p => p.hasDefault) &&
            args.every((arg, i) => this.typeProvider.isValueAssignable(arg, c.parameters[i].type).success));
        if (direct) return 'none';
        const operand = this.genericBound(types[index])!;
        for (const alternative of this.unionAlternatives(operand)!) {
            const substitutions = new Map([[operand.generic.name, alternative]]);
            const fits = candidates.some(c => args.length <= c.parameters.length &&
                c.parameters.slice(args.length).every(p => p.hasDefault) &&
                args.every((arg, i) => containsGenericType(types[i])
                    ? this.isTypeCompatible(this.typeUtils.substituteGenerics(types[i], substitutions), c.parameters[i].type).success
                    : this.typeProvider.isValueAssignable(arg, c.parameters[i].type).success));
            if (fits) continue;
            this.reportUnionMember(node, `No overload of '${name}' accepts '${alternative.toString()}', an alternative of the bound of '${operand.generic.name}'.`, accept);
            return 'reported';
        }
        return 'ok';
    }

    /** The methods of a class or interface receiver that carry a name. */
    private receiverMethods(receiver: TypeDescription, name: string): MethodType[] {
        let type = receiver;
        if (isNullableType(type)) type = type.baseType;
        const resolved = this.typeUtils.resolveIfReference(type);
        if (isGenericType(resolved)) return [];
        // a class named as a value offers its static methods: `Dispatch.dispatch(v)`
        if (isMetaClassType(resolved)) return resolved.baseClass.methods.filter(m => m.isStatic && m.names.includes(name));
        return this.operatorMethodsOf(type, name);
    }

    /**
     * An operator method with its own type parameters is instantiated by its operands
     * (2.6.5, 3.1.16): the inferred type arguments satisfy the method's bounds
     * (generic.bound-not-satisfied) and operator constraints (generic.operator-not-satisfied),
     * with the receiver's type arguments in place. True when such a method takes these operands.
     */
    private checkGenericOperatorMethod(node: AstNode, receiver: TypeDescription, op: string, operands: TypeDescription[],
                                       accept: ValidationAcceptor, operandNodes?: readonly (ast.Expression | undefined)[]): boolean {
        const method = this.receiverMethods(receiver, op)
            .find(m => (m.genericParameters?.length ?? 0) > 0 && m.parameters.length === operands.length);
        if (!method) return false;
        let owner = isNullableType(receiver) ? receiver.baseType : receiver;
        const substitutions = new Map<string, TypeDescription>();
        if (isReferenceType(owner) && ast.isTypeDeclaration(owner.declaration)) {
            const args = owner.genericArgs;
            owner.declaration.genericParameters.forEach((p, i) => { if (args[i]) substitutions.set(p.name, args[i]); });
        }
        const own = method.genericParameters.map(g => g.name);
        const params = method.parameters.map(p => substitutions.size ? this.typeUtils.substituteGenerics(p.type, substitutions) : p.type);
        const inferred = this.typeProvider.inferGenericsFromArguments(own, params, operands);
        inferred.forEach((type, name) => substitutions.set(name, type));
        for (const g of method.genericParameters) {
            const argument = inferred.get(g.name);
            if (!g.constraint || !argument || isNeverType(argument) || isErrorType(argument)) continue;
            const check = this.typeUtils.validateGenericConstraint(argument, this.typeUtils.substituteGenerics(g.constraint, substitutions));
            if (!check.success) {
                accept('error', `Type argument '${argument.toString()}' for '${g.name}' of operator '${op}' does not satisfy its bound: ${check.message ?? g.constraint.toString()}`,
                    { node, code: ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED });
                return true;
            }
        }
        if (operandNodes && this.reportConstTypeArgument(node, method.genericParameters, params, operandNodes, substitutions,
            name => `'${name}' of operator '${op}'`, accept)) return true;
        const constraints = method.node?.operatorConstraints;
        if (constraints?.length) this.validateOperatorConstraints(constraints, substitutions, node, accept);
        // Every operand fits the instance the operands chose (3.4.3), none on the strength of another
        if (operandNodes && !operands.some(t => isErrorType(t)) && ![...inferred.values()].some(t => isErrorType(t))) {
            const instantiated = params.map(p => this.typeUtils.substituteGenerics(p, substitutions));
            operandNodes.forEach((operand, i) => {
                if (!operand || i >= instantiated.length || containsGenericType(instantiated[i])) return;
                const fit = this.typeProvider.isValueAssignable(operand, instantiated[i], operands[i]);
                if (fit.success) return;
                accept('error', `Operator '${op}' argument ${i + 1} type mismatch: ${fit.message ?? `'${operands[i].toString()}' does not fit '${instantiated[i].toString()}'`}`,
                    { node: operand, code: ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH });
            });
        }
        return true;
    }

    /**
     * A read-only value that gives the evidence for a type parameter makes that type argument
     * const (2.6.2, 3.7): with `let const GC = new Cnt()`, `f(GC)` for `fn f<U: Cnt>(v: U)`
     * instantiates `U` as `const Cnt`, which the bound `Cnt` does not take
     * (generic.bound-not-satisfied); so do `v: U?` and `xs: U[]` with a read-only array. Only an
     * inferred type argument of reference kind is read so. True when reported.
     */
    private reportConstTypeArgument(node: AstNode, generics: readonly GenericTypeDescription[], params: readonly TypeDescription[],
                                    args: readonly (ast.Expression | undefined)[], substitutions: Map<string, TypeDescription>,
                                    describe: (name: string) => string, accept: ValidationAcceptor): boolean {
        for (const g of generics) {
            const argument = substitutions.get(g.name);
            if (!g.constraint || !argument || isConstType(argument) || isNeverType(argument) || isErrorType(argument) ||
                !this.isConstGuardedType(argument)) continue;
            const readOnly = args.some((arg, i) => {
                const param = params[i];
                if (!arg || !param || this.nonFlatConstSource(arg, false) === undefined) return false;
                const evidence = this.typeProvider.inferGenericsFromArguments([g.name], [param], [this.typeProvider.getType(arg)]).get(g.name);
                return !!evidence && !isNeverType(evidence);
            });
            if (!readOnly) continue;
            const constArgument = this.typeFactory.createConstType(argument);
            const check = this.typeUtils.validateGenericConstraint(constArgument, this.typeUtils.substituteGenerics(g.constraint, substitutions));
            if (check.success) continue;
            accept('error', `Type argument '${constArgument.toString()}' for ${describe(g.name)} does not satisfy its bound: a read-only value gives a const type argument. ` +
                (check.message ?? g.constraint.toString()), { node, code: ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED });
            return true;
        }
        return false;
    }

    /**
     * A unary or postfix operator on a type parameter value (2.6.4): declared by an operator
     * constraint or provided by the bound; under a union bound every alternative supports it,
     * and one that does not is call.no-overload-for-member.
     */
    checkGenericUnaryOperator = (node: ast.UnaryExpression | ast.PostfixOp, accept: ValidationAcceptor): void => {
        const operand = this.genericBound(this.typeUtils.resolveIfReference(this.typeProvider.getType(node.expr)));
        if (!operand) return;
        const op = node.op;
        if (this.hasMatchingOperatorConstraint(op, operand.generic, undefined, node)) return;
        const alternatives = this.unionAlternatives(operand);
        if (alternatives) {
            for (const alternative of alternatives) {
                if (this.isNominalAlternative(alternative)) {
                    if (op === '!' || this.operatorMethodsOf(alternative, op).some(m => m.parameters.length === 0)) continue;
                } else if (this.primitiveSupportsUnary(op, alternative)) continue;
                this.reportUnionMember(node, `Operator '${op}' is not defined by '${alternative.toString()}', an alternative of the bound of '${operand.generic.name}'.`, accept);
                return;
            }
            return;
        }
        if (operand.bound) {
            if (this.operatorMethodsOf(operand.bound, op).some(m => m.parameters.length === 0)) return;
            if (op === '!' && this.isNominalAlternative(operand.bound)) return;
        }
        this.reportMissingOperatorConstraint(node, op, operand.generic, accept);
    }

    /**
     * Validates operator constraints at the call site of a generic function.
     * Self-sufficient: builds its own substitutions from QualifiedReference.genericArgs
     * when the caller's substitutions are unavailable (e.g., the type provider already
     * specialized the function type from the QualifiedReference).
     */
    private validateOperatorConstraintsAtCallSite(
        node: ast.FunctionCall,
        substitutions: Map<string, TypeDescription> | undefined,
        accept: ValidationAcceptor
    ): void {
        // Find the function declaration and its operator constraints
        let constraints: ast.OperatorConstraint[] | undefined;
        let genericParams: ast.GenericType[] | undefined;

        if (ast.isQualifiedReference(node.expr)) {
            const ref = node.expr.reference?.ref;
            if (ast.isFunctionDeclaration(ref)) {
                constraints = ref.operatorConstraints;
                genericParams = ref.genericParameters;
            }
        } else if (ast.isMemberAccess(node.expr)) {
            const ref = node.expr.element?.ref;
            if (ast.isClassMethod(ref)) {
                constraints = ref.method?.operatorConstraints;
                genericParams = ref.method?.genericParameters;
            }
        }

        if (!constraints || constraints.length === 0) return;

        // Build substitutions from QualifiedReference.genericArgs if not provided.
        // This handles the case where the type provider already specialized the function
        // (e.g., `addVars<string, i32, i32>("hi", 1)` — generic args are on the reference,
        // so fnType.genericParameters is empty and the caller didn't build substitutions).
        if ((!substitutions || substitutions.size === 0) && genericParams && genericParams.length > 0) {
            if (ast.isQualifiedReference(node.expr)) {
                const qualRef = node.expr;
                if (qualRef.genericArgs?.length === genericParams.length) {
                    substitutions = new Map<string, TypeDescription>();
                    genericParams.forEach((param, index) => {
                        substitutions!.set(param.name, this.typeProvider.getType(qualRef.genericArgs[index]));
                    });
                }
            }
        }

        if (!substitutions || substitutions.size === 0) return;

        if (ast.isMemberAccess(node.expr)) {
            const owner = AstUtils.getContainerOfType(node.expr.element?.ref, ast.isTypeDeclaration);
            let receiver = this.typeProvider.getType(node.expr.expr);
            if (isNullableType(receiver)) receiver = receiver.baseType;
            if (owner && isReferenceType(receiver) && receiver.declaration === owner) {
                const withReceiver = new Map<string, TypeDescription>();
                owner.genericParameters.forEach((p, i) => { if (receiver.genericArgs[i]) withReceiver.set(p.name, receiver.genericArgs[i]); });
                substitutions.forEach((type, name) => withReceiver.set(name, type));
                substitutions = withReceiver;
            }
        }

        this.validateOperatorConstraints(constraints, substitutions, node, accept);
    }

    /**
     * Validates operator constraints against concrete substitutions.
     * Shared implementation used by both FunctionCall and NewExpression validation.
     */
    private validateOperatorConstraints(
        constraints: ast.OperatorConstraint[],
        substitutions: Map<string, TypeDescription>,
        node: AstNode,
        accept: ValidationAcceptor
    ): void {
        for (const constraint of constraints) {
            if (constraint.isBinary && constraint.leftType && constraint.rightType) {
                let leftConcreteType = this.typeProvider.getType(constraint.leftType);
                let rightConcreteType = this.typeProvider.getType(constraint.rightType);

                leftConcreteType = this.typeUtils.substituteGenerics(leftConcreteType, substitutions);
                rightConcreteType = this.typeUtils.substituteGenerics(rightConcreteType, substitutions);

                // If after substitution an operand is still generic, the caller is forwarding
                // its own generic type parameter. Check if the caller's enclosing context
                // already guarantees this operator constraint (via || or : syntax).
                if (isGenericType(leftConcreteType) || isGenericType(rightConcreteType)) {
                    const genericType = isGenericType(leftConcreteType) ? leftConcreteType : rightConcreteType as GenericTypeDescription;
                    if (genericType.declaration &&
                        this.hasMatchingOperatorConstraint(constraint.op, leftConcreteType, rightConcreteType, genericType.declaration)) {
                        continue;
                    }
                    if (this.genericProvidesBinary(constraint.op, leftConcreteType, rightConcreteType)) continue;
                }

                if (!this.concreteSupportsBinary(constraint.op, leftConcreteType, rightConcreteType)) {
                    accept('error',
                        `Operator constraint not satisfied: Type '${leftConcreteType.toString()}' does not support binary operator '${constraint.op}' with '${rightConcreteType.toString()}'`,
                        {
                            node,
                            code: ErrorCode.TC_OPERATOR_CONSTRAINT_NOT_SATISFIED
                        }
                    );
                } else {
                    // Operator is valid — now check that the actual result type matches the declared constraint result type.
                    // Skip if expectedResultType is `never`: this means the result type param was inferred from the
                    // operator constraint itself (not from explicit type args), so it matches by construction.
                    let expectedResultType = this.typeProvider.getType(constraint.resultType);
                    expectedResultType = this.typeUtils.substituteGenerics(expectedResultType, substitutions);
                    if (!isNeverType(expectedResultType)) {
                        const actualResultType = this.typeProvider.resolveOperatorResultType(constraint.op, leftConcreteType, rightConcreteType, node);
                        if (actualResultType && !this.isTypeCompatible(actualResultType, expectedResultType).success) {
                            accept('error',
                                `Operator constraint result type mismatch: '${leftConcreteType.toString()}' ${constraint.op} '${rightConcreteType.toString()}' produces '${actualResultType.toString()}', but constraint declares '${expectedResultType.toString()}'`,
                                {
                                    node,
                                    code: ErrorCode.TC_OPERATOR_CONSTRAINT_NOT_SATISFIED
                                }
                            );
                        }
                    }
                }
            } else if (!constraint.isBinary && constraint.operandType) {
                let operandConcreteType = this.typeProvider.getType(constraint.operandType);

                operandConcreteType = this.typeUtils.substituteGenerics(operandConcreteType, substitutions);

                // Same as binary: if the operand is still generic, check caller's context
                if (isGenericType(operandConcreteType)) {
                    if (operandConcreteType.declaration &&
                        this.hasMatchingOperatorConstraint(constraint.op, operandConcreteType, undefined, operandConcreteType.declaration)) {
                        continue;
                    }
                    if (this.genericProvidesUnary(constraint.op, operandConcreteType)) continue;
                }

                if (!this.concreteSupportsUnary(constraint.op, operandConcreteType)) {
                    accept('error',
                        `Operator constraint not satisfied: Type '${operandConcreteType.toString()}' does not support unary operator '${constraint.op}'`,
                        {
                            node,
                            code: ErrorCode.TC_OPERATOR_CONSTRAINT_NOT_SATISFIED
                        }
                    );
                } else {
                    let expectedResultType = this.typeProvider.getType(constraint.resultType);
                    expectedResultType = this.typeUtils.substituteGenerics(expectedResultType, substitutions);
                    if (!isNeverType(expectedResultType)) {
                        const actualResultType = this.typeProvider.resolveOperatorResultType(constraint.op, operandConcreteType, undefined, node);
                        if (actualResultType && !this.isTypeCompatible(actualResultType, expectedResultType).success) {
                            accept('error',
                                `Operator constraint result type mismatch: ${constraint.op}'${operandConcreteType.toString()}' produces '${actualResultType.toString()}', but constraint declares '${expectedResultType.toString()}'`,
                                {
                                    node,
                                    code: ErrorCode.TC_OPERATOR_CONSTRAINT_NOT_SATISFIED
                                }
                            );
                        }
                    }
                }
            }
        }
    }

    /**
     * A caller's type parameter passed where a constraint declares an operator: its bound
     * provides it, every alternative of a union bound supporting it between two of its values.
     */
    private genericProvidesBinary(op: string, left: TypeDescription, right: TypeDescription): boolean {
        const operand = this.genericBound(left);
        if (!operand) return false;
        const same = isGenericType(right) && right.declaration === operand.generic.declaration && right.name === operand.generic.name;
        const alternatives = this.unionAlternatives(operand);
        if (alternatives) {
            return same && alternatives.every(t => this.isNominalAlternative(t)
                ? this.operatorMethodsOf(t, op).some(m => m.parameters.length === 1)
                : this.primitiveSupportsBinary(op, t));
        }
        return !!operand.bound && this.operatorMethodsOf(operand.bound, op).some(m => m.parameters.length === 1);
    }

    private genericProvidesUnary(op: string, type: TypeDescription): boolean {
        const operand = this.genericBound(type);
        if (!operand) return false;
        const alternatives = this.unionAlternatives(operand);
        if (alternatives) {
            return alternatives.every(t => this.isNominalAlternative(t)
                ? this.operatorMethodsOf(t, op).some(m => m.parameters.length === 0)
                : this.primitiveSupportsUnary(op, t));
        }
        return !!operand.bound && this.operatorMethodsOf(operand.bound, op).some(m => m.parameters.length === 0);
    }

    /**
     * A type argument supports a constraint's binary operator (2.6.4): built in for it, as
     * `+` is for two numbers of one type or a string and a value with a text form, or an
     * operator method of a class, an interface or a struct prototype.
     */
    private concreteSupportsBinary(op: string, left: TypeDescription, right: TypeDescription): boolean {
        if (this.prototypeOperatorFits(op, left, [right])) return true;
        const l = this.typeUtils.resolveIfReference(left);
        const r = this.typeUtils.resolveIfReference(right);
        if (isClassType(l) || this.typeUtils.asInterfaceType(l)) return this.isBinaryOperatorValid(op, l, r);
        if (op === '==' || op === '!=') return true;
        if (op === '+' && (isStringConcatenationType(l) || isStringConcatenationType(r))) return this.concatenates(l) && this.concatenates(r);
        if (!this.primitiveSupportsBinary(op, l)) return false;
        const ln = this.numericOperandType(l), rn = this.numericOperandType(r);
        if (ln && rn) return ln.kind === rn.kind;
        return this.typeUtils.areTypesEqual(l, r).success;
    }

    private concreteSupportsUnary(op: string, type: TypeDescription): boolean {
        if (this.prototypeOperatorFits(op, type, [])) return true;
        const resolved = this.typeUtils.resolveIfReference(type);
        // a class's own methods and its implementations', an interface's with the inherited ones
        if (isClassType(resolved) || this.typeUtils.asInterfaceType(resolved)) return this.operatorMethodsOf(resolved, op).some(m => m.parameters.length === 0);
        return this.primitiveSupportsUnary(op, resolved) || (op === '#' && resolved.kind === TypeKind.Null);
    }

    /**
     * Checks if a binary operator is valid for the given concrete types.
     */
    private isBinaryOperatorValid(op: string, leftType: TypeDescription, rightType: TypeDescription): boolean {
        return isBinaryOpValid(op, leftType, rightType, this.typeUtils, valUtils.isNumericType);
    }

    /** The type arguments of a named receiver by its declaration's parameter names: a prototype's methods see them (2.8). */
    private receiverSubstitutions(receiver: TypeDescription): Map<string, TypeDescription> {
        const substitutions = new Map<string, TypeDescription>();
        if (!isReferenceType(receiver) || !ast.isTypeDeclaration(receiver.declaration)) return substitutions;
        receiver.declaration.genericParameters.forEach((g, i) => {
            const arg = receiver.genericArgs?.[i];
            if (arg) substitutions.set(g.name, arg);
        });
        return substitutions;
    }

    /**
     * Whether the prototype of a named struct type declares the operator for these operand
     * types (2.8.1): `fn +(other: Vec2) -> Vec2` satisfies `(T + T) -> T` with T = Vec2.
     */
    private prototypeOperatorFits(op: string, left: TypeDescription, operands: TypeDescription[]): boolean {
        if (!isReferenceType(left) || !ast.isTypeDeclaration(left.declaration)) return false;
        if (!isStructType(this.typeUtils.resolveDeepIfReference(left))) return false;
        const proto = this.typeProvider.getStructPrototypeMethods(left.declaration);
        if (!proto) return false;
        const substitutions = this.receiverSubstitutions(left);
        return proto.methods.some(method => method.names.includes(op) &&
            method.parameters.length === operands.length &&
            method.parameters.every((p, i) => this.typeUtils.isAssignable(operands[i],
                substitutions.size > 0 ? this.typeUtils.substituteGenerics(p.type, substitutions) : p.type).success));
    }

    /**
     * Gets operator constraints from the enclosing function/method/type declaration.
     */
    /**
     * The operator constraints in scope at `node`: those of every enclosing function, method,
     * type and prototype target, so a method with constraints of its own still sees its
     * class's (`fn pair<U || (string + U) -> string>` inside `Box<T || (string + T) -> string>`).
     */
    private getOperatorConstraints(node: AstNode): ast.OperatorConstraint[] | undefined {
        const found: ast.OperatorConstraint[] = [];
        for (let current: AstNode | undefined = node; current; current = current.$container) {
            if (ast.isFunctionDeclaration(current)) {
                found.push(...(current.operatorConstraints ?? []));
            } else if (ast.isClassMethod(current)) {
                found.push(...(current.method?.operatorConstraints ?? []));
            } else if (ast.isTypeDeclaration(current)) {
                found.push(...(current.operatorConstraints ?? []));
            } else if (ast.isStructPrototypeDeclaration(current)) {
                // Prototypes are siblings of the TypeDeclaration, not children.
                // Follow the target reference to pick up the type's operator constraints.
                const targetDecl = current.target?.ref;
                if (targetDecl && ast.isTypeDeclaration(targetDecl)) found.push(...(targetDecl.operatorConstraints ?? []));
            }
        }
        return found;
    }

    /**
     * Checks if a matching operator constraint exists in the enclosing declaration.
     * Used for definition-site validation of binary/unary operations on generic types.
     */
    private hasMatchingOperatorConstraint(op: string, leftType: TypeDescription, rightType: TypeDescription | undefined, node: AstNode): boolean {
        const constraints = this.getOperatorConstraints(node);
        if (!constraints || constraints.length === 0) return false;

        for (const constraint of constraints) {
            if (constraint.op !== op) continue;

            if (rightType !== undefined) {
                // Binary check
                if (!constraint.isBinary || !constraint.leftType || !constraint.rightType) continue;

                const constraintLeftType = this.typeProvider.getType(constraint.leftType);
                const constraintRightType = this.typeProvider.getType(constraint.rightType);

                const leftMatch = this.typeUtils.areTypesEqual(leftType, constraintLeftType);
                const rightMatch = this.typeUtils.areTypesEqual(rightType, constraintRightType);

                if (leftMatch.success && rightMatch.success) {
                    return true;
                }
            } else {
                // Unary check
                if (constraint.isBinary || !constraint.operandType) continue;

                const constraintOperandType = this.typeProvider.getType(constraint.operandType);
                const match = this.typeUtils.areTypesEqual(leftType, constraintOperandType);

                if (match.success) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Returns true if `refNode` is a captured upvalue relative to `exprNode`.
     *
     * A variable is an upvalue when:
     * 1. `exprNode` is inside a lambda or nested function (the closure boundary), AND
     * 2. `refNode` is declared outside that closure boundary, but inside some enclosing
     *    function scope (not at module/global level).
     */
    private isUpvalueCapture(exprNode: AstNode, refNode: AstNode): boolean {
        // Find the innermost lambda/function that contains exprNode
        let innermostClosure: AstNode | undefined;
        let cur: AstNode | undefined = exprNode.$container;
        while (cur) {
            if (ast.isLambdaExpression(cur) || ast.isFunctionDeclaration(cur)) {
                innermostClosure = cur;
                break;
            }
            cur = cur.$container;
        }

        if (!innermostClosure) return false; // exprNode is not inside any closure

        // Check if refNode is declared inside the closure boundary
        cur = refNode.$container;
        while (cur) {
            if (cur === innermostClosure) return false; // declared in same closure scope, not a capture
            cur = cur.$container;
        }

        // refNode is outside the closure. Check if it lives inside an enclosing function
        // scope (making it a local upvalue) vs. at module/global level (not an upvalue).
        cur = refNode.$container;
        while (cur) {
            if (ast.isFunctionDeclaration(cur) || ast.isLambdaExpression(cur) ||
                ast.isClassMethod(cur) || ast.isImplementationMethodDecl(cur)) {
                return true; // declared in an outer function scope — it's a captured upvalue
            }
            if (ast.isModule(cur) || ast.isProgram(cur)) {
                return false; // global variable — not an upvalue
            }
            cur = cur.$container;
        }

        return false;
    }

    /**
     * Error info if `expr` cannot be assigned to (2.9.24): a literal, a call, a `let const`
     * local, a parameter not marked `mut`, a const attribute outside `init`, and so on.
     */
    private checkLvalue(expr: ast.Expression): { message: string; code: ErrorCode } | undefined {
        // Valid lvalue: Variable reference (must check for const)
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference?.ref;
            if (!ref) {
                // class.bare-member already names the target and how to reach it
                if (isBareClassMemberLinkingError(expr.reference?.error)) {
                    return undefined;
                }
                return {
                    message: `Cannot assign to unresolved reference`,
                    code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
                };
            }

            // Check if it's a const variable
            if (ast.isVariableDeclaration(ref)) {
                if (ref.isConst) {
                    return {
                        message: `Cannot assign to const variable '${ref.name}'`,
                        code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                    };
                }
                if (this.isUpvalueCapture(expr, ref)) {
                    return {
                        message: `Cannot assign to captured variable '${ref.name}'. Upvalues are immutable.`,
                        code: ErrorCode.TC_UPVALUE_ASSIGNMENT
                    };
                }
                return undefined; // Valid mutable variable
            }

            // Check if it's a function parameter
            if (ast.isFunctionParameter(ref)) {
                // Upvalue check first: even a 'mut' param cannot be written through a capture
                if (this.isUpvalueCapture(expr, ref)) {
                    return {
                        message: `Cannot assign to captured parameter '${ref.name}'. Upvalues are immutable.`,
                        code: ErrorCode.TC_UPVALUE_ASSIGNMENT
                    };
                }
                // Parameters are const by default unless marked with 'mut'
                if (!ref.isMut) {
                    return {
                        message: `Cannot assign to parameter '${ref.name}'. Parameters are immutable by default. Use 'mut' keyword to make it mutable.`,
                        code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                    };
                }
                return undefined; // Valid mutable parameter
            }

            // Check if it's a class attribute
            if (ast.isClassAttributeDecl(ref)) {
                // every static attribute is initialized once, const or a shared handle (3.1.17)
                if (ref.isStatic) {
                    if (this.isInFirstStaticBlock(expr, ref)) {
                        return undefined;
                    }
                    return {
                        message: this.staticAssignmentMessage(ref),
                        code: ErrorCode.TC_STATIC_CONST_NOT_FIRST_BLOCK
                    };
                }
                if (ref.isConst) {
                    if (this.isInConstructor(expr)) {
                        return undefined;
                    }
                    return {
                        message: `Cannot assign to const attribute '${ref.name}'. Const attributes can only be assigned in constructors (init methods).`,
                        code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                    };
                }
                return undefined; // Valid mutable attribute
            }

            // Check if it's an iterator variable (from foreach loops)
            if (ast.isIteratorVar(ref)) {
                return {
                    message: `Cannot assign to iterator variable '${ref.name || 'iterator'}'. Iterator variables are immutable.`,
                    code: ErrorCode.TC_ASSIGNMENT_TO_IMMUTABLE
                };
            }

            // A destructured name is assignable unless `let const` bound it (2.10.2.1)
            if (ast.isDestructuringElement(ref)) {
                const decl = AstUtils.getContainerOfType(ref, ast.isVariableDeclaration);
                if (decl?.isConst) {
                    return {
                        message: `Cannot assign to const variable '${ref.name}'`,
                        code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                    };
                }
                return undefined;
            }

            // A value received by a `select` arm is bound like a pattern variable
            if (ast.isSelectRecvVar(ref)) {
                return {
                    message: `Cannot assign to received variable '${ref.name || 'value'}'. Received variables are immutable.`,
                    code: ErrorCode.TC_ASSIGNMENT_TO_IMMUTABLE
                };
            }

            // Check if it's a variable pattern (from match expressions)
            if (ast.isVariablePattern(ref)) {
                return {
                    message: `Cannot assign to pattern variable '${ref.name || 'pattern'}'. Pattern variables are immutable.`,
                    code: ErrorCode.TC_ASSIGNMENT_TO_IMMUTABLE
                };
            }

            // Other references (functions, types, etc.) cannot be assigned to
            return {
                message: `Cannot assign to '${this.getReferenceName(ref)}'. This is not a valid assignment target.`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Valid lvalue: Member access (must check for const attributes and const base)
        if (ast.isMemberAccess(expr)) {
            // `n?.x = 6`: an optional chain is not a target (2.9.24)
            if (expr.isNullable) {
                return {
                    message: `Cannot assign through an optional chain '?.'. Check the value for null first.`,
                    code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
                };
            }
            // Built-in properties (array `length`, coroutine `alive`) are read-only (2.9.13)
            const property = expr.element?.ref;
            if (property && ast.isBuiltinSymbolID(property)) {
                return {
                    message: `'${property.name}' is a read-only built-in property and cannot be assigned`,
                    code: ErrorCode.TC_MEMBER_READ_ONLY
                };
            }

            // A const member is fixed whatever the base (assign.const); otherwise the base
            // must allow writes (mutability.const-write)
            const element = expr.element?.ref;
            // every static attribute is initialized once, const or a shared handle (3.1.17)
            if (element && ast.isClassAttributeDecl(element) && element.isStatic) {
                if (this.isInFirstStaticBlock(expr, element)) {
                    return undefined;
                }
                return {
                    message: this.staticAssignmentMessage(element),
                    code: ErrorCode.TC_STATIC_CONST_NOT_FIRST_BLOCK
                };
            }
            if (element && ast.isClassAttributeDecl(element) && element.isConst) {
                // only `init`, and only on the object being built — not on another instance
                if (this.isInConstructor(expr) && ast.isThisExpression(expr.expr)) {
                    return undefined;
                }
                return {
                    message: `Cannot assign to const attribute '${element.name}'. Const attributes can only be assigned in constructors (init methods). Only the object being built can be written, through 'this'.`,
                    code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                };
            }
            // A const implementation requirement is a read-only view of the bound field
            // (3.1.18.2): access through it stays const.
            const requirement: AstNode | undefined = expr.element?.ref;
            if (requirement && ast.isImplementationAttributeDecl(requirement) && requirement.isConst) {
                return {
                    message: `Cannot assign to const requirement '${requirement.name}'. A const implementation requirement is a read-only view of the bound host field.`,
                    code: ErrorCode.TC_ASSIGNMENT_TO_CONST
                };
            }
            return this.readOnlyWriteError(expr.expr);
        }

        // Valid lvalue: Index access, unless written through a read-only receiver
        if (ast.isIndexAccess(expr) || ast.isReverseIndexAccess(expr)) return this.readOnlyWriteError(expr.expr);

        // Invalid lvalue: Literals
        if (ast.isLiteralExpression(expr)) {
            return {
                message: `Cannot assign to literal value`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Function calls
        if (ast.isFunctionCall(expr)) {
            return {
                message: `Cannot assign to function call result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Binary expressions (unless they're also assignments, which is handled separately)
        if (ast.isBinaryExpression(expr)) {
            return {
                message: `Cannot assign to expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Unary expressions
        if (ast.isUnaryExpression(expr)) {
            return {
                message: `Cannot assign to unary expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Type cast expressions
        if (ast.isTypeCastExpression(expr)) {
            return {
                message: `Cannot assign to cast expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Instance check expressions
        if (ast.isInstanceCheckExpression(expr)) {
            return {
                message: `Cannot assign to type check result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: 'this' expression
        if (ast.isThisExpression(expr)) {
            return {
                message: `Cannot assign to 'this'`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Lambda expressions
        if (ast.isLambdaExpression(expr)) {
            return {
                message: `Cannot assign to lambda expression`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Array/struct construction
        if (ast.isArrayConstructionExpression(expr) ||
            ast.isNamedStructConstructionExpression(expr) ||
            ast.isAnonymousStructConstructionExpression(expr)) {
            return {
                message: `Cannot assign to constructor expression`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Match/If/LetIn expressions
        if (ast.isMatchExpression(expr) ||
            ast.isConditionalExpression(expr) ||
            ast.isLetInExpression(expr)) {
            return {
                message: `Cannot assign to expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Do expression
        if (ast.isDoExpression(expr)) {
            return {
                message: `Cannot assign to do expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: New expression
        if (ast.isNewExpression(expr)) {
            return {
                message: `Cannot assign to new expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Throw/Yield/Coroutine expressions
        if (ast.isThrowExpression(expr) ||
            ast.isYieldExpression(expr) ||
            ast.isCoroutineExpression(expr)) {
            return {
                message: `Cannot assign to expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Postfix operations (++, --, denull)
        if (ast.isPostfixOp(expr) || ast.isDenullExpression(expr)) {
            return {
                message: `Cannot assign to expression result`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Invalid lvalue: Tuple expression
        if (ast.isTupleExpression(expr)) {
            return {
                message: `Cannot assign to tuple expression. Use destructuring assignment instead.`,
                code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
            };
        }

        // Default: Unknown expression type, treat as invalid
        return {
            message: `Invalid assignment target`,
            code: ErrorCode.TC_INVALID_ASSIGNMENT_TARGET
        };
    }

    /**
     * Check if an expression is within a constructor (init method).
     *
     * @param expr The expression to check
     * @returns true if inside an init method, false otherwise
     */
    private isInConstructor(expr: AstNode): boolean {
        let current: AstNode | undefined = expr;
        
        // Walk up the AST tree to find a containing method; a lambda or nested function in
        // `init` is not the constructor
        while (current) {
            if (ast.isLambdaExpression(current) || ast.isFunctionDeclaration(current)) return false;
            // Check if we're in a class method
            if (ast.isClassMethod(current)) {
                // Check if this method is named 'init' (constructor)
                const method = current.method;
                if (method && method.names.includes('init')) {
                    return true;
                }
                return false; // In a method, but not a constructor
            }
            
            current = current.$container;
        }
        
        return false;
    }

    /**
     * Check if an expression is within the first static block of the class that declares
     * the attribute.
     *
     * Static const attributes are allowed to be assigned only in the first static block of
     * their own class, serving as the "static constructor" for the class (3.1.17: "An
     * ordinary method or another class cannot supply the initial assignment"). An attribute
     * with a declaration initializer already has its one value.
     */
    private staticAssignmentMessage(attribute: ast.ClassAttributeDecl): string {
        const what = attribute.isConst ? 'static const attribute' : 'static attribute';
        return attribute.initializer
            ? `Cannot assign to ${what} '${attribute.name}'. A static attribute is initialized once, and its declaration initializer already gave it its value.`
            : attribute.isConst
                ? `Cannot assign to static const attribute '${attribute.name}'. Static const attributes can only be assigned in the first static block.`
                : `Cannot assign to static attribute '${attribute.name}'. A static attribute is initialized once: it can only be assigned in the first static block.`;
    }

    private isInFirstStaticBlock(expr: AstNode, attribute: ast.ClassAttributeDecl): boolean {
        // "If a declaration initializer already supplied the value, a static block cannot assign another."
        if (attribute.initializer) return false;
        let current: AstNode | undefined = expr;

        while (current) {
            if (ast.isBlockStatement(current)) {
                const parent: AstNode | undefined = current.$container;
                if (parent && ast.isClassType(parent) && parent.staticBlock?.length > 0) {
                    if (parent.staticBlock[0] === current) {
                        return attribute.$container === parent;
                    }
                    if (parent.staticBlock.includes(current)) {
                        return false;
                    }
                }
            }

            if (ast.isClassMethod(current) || ast.isClassType(current)) {
                return false;
            }

            current = current.$container;
        }

        return false;
    }

    /**
     * A write through `receiver` (`receiver.f = v`, `receiver[i] = v`) whose type is read-only,
     * as the compiler's checker types it (ConstSources.readOnlyReceiver): mutability.const-write.
     * A write through a parameter without `mut`, and through what a call gives, is the analysis of
     * permissions'.
     */
    private readOnlyWriteError(receiver: ast.Expression): { message: string; code: ErrorCode } | undefined {
        const source = this.readOnlyReceiver(receiver);
        if (!source) return undefined;
        const binding = source.binding;
        const message = binding?.kind === 'variable'
            ? `Cannot assign to member of const variable '${binding.name}'. The variable is declared as const, making all its members immutable.${provenanceText(source)}`
            : binding ? `Cannot write through const ${binding.kind} '${binding.name}'. A const ${binding.kind} gives read-only access to what it holds.`
            : `Cannot write through ${source.description}. A read-only reference can not be written through.${provenanceText(source)}`;
        return { message, code: ErrorCode.TC_CONST_WRITE };
    }

    checkSelfTypeContext = (node: ast.SelfType, accept: ValidationAcceptor): void => {
        const inClass = AstUtils.getContainerOfType(node, ast.isClassType);
        if (inClass) return;
        const inImpl = AstUtils.getContainerOfType(node, ast.isImplementationType);
        if (inImpl) return;
        const inInterface = AstUtils.getContainerOfType(node, ast.isInterfaceType);
        if (inInterface) return;
        if (AstUtils.getContainerOfType(node, ast.isStructPrototypeDeclaration)) return;
        accept('error', "Type 'Self' can only be used inside a class, interface, implementation block or struct prototype", {
            node,
            code: ErrorCode.TC_SELF_TYPE_OUTSIDE_CONTEXT
        });
    };

    /**
     * Trigger inference of struct prototype declarations and report any recorded errors.
     * Errors can be on the prototype declaration itself (non-struct target)
     * or on individual method nodes (static/override not allowed).
     *
     * Duplicate prototype detection is done here (not during inference) because
     * Langium's WorkspaceCache may invalidate the typeCache between validation passes,
     * causing inferStructPrototypeDeclaration to be called multiple times for the same
     * node. Moving the check here uses stable AST sibling relationships instead.
     */
    checkStructPrototypeDeclaration = (node: ast.StructPrototypeDeclaration, accept: ValidationAcceptor): void => {
        // Generic parameters on prototype declarations are not supported
        if (node.genericParameters.length > 0) {
            accept('error', 'Generic parameters on prototype declarations are not supported', {
                node,
                code: ErrorCode.TC_PROTOTYPE_GENERIC
            });
        }

        // Detect genuine duplicate prototypes: check for a preceding sibling
        // StructPrototypeDeclaration with the same target in the same scope.
        // Use $container directly (Module or NamespaceDecl) — do NOT climb to the
        // top-level Module, because a prototype inside a namespace is not in
        // module.definitions and indexOf() would return -1, silently skipping the check.
        const container = node.$container;
        if (ast.isModule(container) || ast.isNamespaceDecl(container)) {
            const definitions = container.definitions;
            const selfIdx = definitions.indexOf(node);
            const hasPrevious = selfIdx > 0 && definitions
                .slice(0, selfIdx)
                .some(d => ast.isStructPrototypeDeclaration(d) && d.target?.ref === node.target?.ref);
            if (hasPrevious) {
                const targetName = node.target?.ref?.name ?? '?';
                accept('error', `Duplicate prototype for struct '${targetName}'`, {
                    node,
                    code: ErrorCode.TC_PROTOTYPE_DUPLICATE
                });
            }
        }

        // Trigger inference (side effect: populates diagnosticMap for prototype + methods)
        this.typeProvider.getType(node);

        // Report node-level errors (e.g. non-struct target)
        const protoDiags = this.typeProvider.getTypeDiagnostics(node);
        for (const diag of protoDiags) {
            accept('error', diag.message, {
                node,
                code: diag.code || ErrorCode.TC_EXPRESSION_TYPE_ERROR
            });
        }

        // Report method-level errors (static/override not allowed, duplicate method names)
        for (const method of node.methods) {
            const methodDiags = this.typeProvider.getTypeDiagnostics(method);
            for (const diag of methodDiags) {
                accept('error', diag.message, {
                    node: method,
                    code: diag.code || ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }
        }
    };
}
