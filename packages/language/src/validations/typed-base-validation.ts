import { AstNode, AstUtils, ValidationAcceptor } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "../typing/type-c-type-provider.js";
import {
    isFunctionType,
    isErrorType,
    isAlreadyReportedError,
    isVariantConstructorType,
    TypeDescription
} from "../typing/type-c-types.js";
import { blockDefinitelyTerminates } from "../typing/narrowing.js";
import { isParenthesized } from "../typing/parentheses.js";
import { TypeCTypeUtils } from "../typing/type-utils.js";
import { TypeCTypeFactory } from "../typing/type-factory.js";
import { ConstSources, ReadOnlyFinding } from "../typing/const-sources.js";
import { TypeCBaseValidation } from "./base-validation.js";

/**
 * Typed base validation class providing shared helpers for all validators
 * that need access to the type system (type provider, type utils, type factory).
 *
 * Validators that perform type checking should extend this class instead of
 * TypeCBaseValidation directly.
 */
export abstract class TypeCTypedValidation extends TypeCBaseValidation {
    protected readonly typeProvider: TypeCTypeProvider;
    protected readonly typeUtils: TypeCTypeUtils;
    protected readonly typeFactory: TypeCTypeFactory;
    private readonly constSources: ConstSources;

    constructor(services: TypeCServices) {
        super();
        this.typeProvider = services.typing.TypeProvider;
        this.typeUtils = services.typing.TypeUtils;
        this.typeFactory = services.typing.TypeFactory;
        this.constSources = new ConstSources(node => this.typeProvider.getType(node), this.typeUtils,
            expr => this.typeProvider.bindingValueType(expr));
    }

    /**
     * Check type compatibility using the centralized assignability check.
     */
    protected isTypeCompatible(actual_: TypeDescription, expected_: TypeDescription): { success: boolean; message?: string } {
        const actual = this.typeUtils.resolveIfReference(actual_);
        const expected = this.typeUtils.resolveIfReference(expected_);
        return this.typeUtils.isAssignable(actual, expected);
    }

    /** Validate each produced value when narrowing makes its common read type too small. */
    protected isCallableResultCompatible(
        node: { expr?: ast.Expression; body?: ast.BlockStatement },
        actual: TypeDescription, expected: TypeDescription, isCoroutine = false
    ): { success: boolean; message?: string } {
        if (node.expr) return this.typeProvider.isValueAssignable(node.expr, expected, actual);
        const ordinary = this.isTypeCompatible(actual, expected);
        if (ordinary.success || !node.body) return ordinary;
        const results = isCoroutine ? this.collectYieldExpressions(node.body) : this.collectReturnStatements(node.body);
        if (results.length && results.every(result => result.expr
            ? this.typeProvider.isValueAssignable(result.expr, expected).success
            : this.isTypeCompatible(this.typeFactory.createVoidType(), expected).success)) return { success: true };
        return ordinary;
    }

    /**
     * Check if an expression's type is an error type and report it.
     * Registered for many AST node types to catch type errors during inference.
     */
    checkExpressionForErrors = (node: AstNode, accept: ValidationAcceptor): void => {
        // Trigger type inference (side effect: populates diagnostic map)
        const exprType = this.typeProvider.getType(node);

        // Report only SOURCE errors from the diagnostic map.
        // This prevents cascading: propagated error types from sub-expressions
        // won't produce duplicate diagnostics at every parent node.
        const diagnostics = this.typeProvider.getTypeDiagnostics(node);
        for (const diag of diagnostics) {
            const severity = diag.severity === 'warning' ? 'warning' : 'error';
            accept(severity, diag.message, {
                node,
                code: diag.code || ErrorCode.TC_EXPRESSION_TYPE_ERROR
            });
        }

        // Fallback for errors not yet recorded in the diagnostic map.
        // Report if this is the originating node, or if the origin node
        // has no diagnostics recorded (meaning no one else will report it).
        if (diagnostics.length === 0 && isErrorType(exprType)) {
            const message = exprType.message;

            if (message === '__recursion_placeholder__' ||
                message === '__contextual_placeholder__' ||
                message?.includes('placeholder')) {
                return;
            }
            if (isAlreadyReportedError(exprType)) return;
            if (this.isResultErrorOfCallee(node, exprType)) return;

            const originNode = exprType.node;
            // A bad annotation is reported where it is written, not at each use of its binding.
            if (originNode && ast.isReferenceType(originNode) && !AstUtils.streamAst(node).some(n => n === originNode)) return;
            // A pattern that cannot match its subject is reported once, at the pattern (2.11).
            const originHasDiagnostics = originNode
                ? this.typeProvider.getTypeDiagnostics(originNode).length > 0 || this.typeProvider.getPatternValidationError(originNode) !== undefined
                : false;

            if (originNode === node || !originHasDiagnostics) {
                // an error type may name its own code in `cause` (e.g. a cyclic initializer)
                const cause = exprType.cause as { code?: string } | undefined;
                accept('error', message || 'Type error', {
                    node,
                    code: cause?.code ?? ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });

                // Mark the origin as "handled" so subsequent expressions in the
                // chain that propagate the same error don't report it again.
                if (originNode && originNode !== node) {
                    this.typeProvider.recordTypeError(originNode, message || 'Type error');
                }
            }
            return;
        }

        const baseExpr = this.typeUtils.resolveIfReference(exprType);

        // Check the errors field for any errors caught during generic substitution
        if (baseExpr.errors && baseExpr.errors.length > 0) {
            for (const errorMsg of baseExpr.errors) {
                accept('error', errorMsg, {
                    node,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }
        }

        // For variant-constructor types, also check the baseVariant's errors
        if (isVariantConstructorType(baseExpr) && baseExpr.baseVariant.errors && baseExpr.baseVariant.errors.length > 0) {
            for (const errorMsg of baseExpr.baseVariant.errors) {
                accept('error', errorMsg, {
                    node,
                    code: ErrorCode.TC_EXPRESSION_TYPE_ERROR
                });
            }
        }
    }

    /**
     * Whether an error comes from a call, in `node`, of a function, method or lambda whose
     * result is inferred from a block body and has no type. That error is reported at the
     * body (2.5.1): the call, and what is computed from it, report nothing. A local without
     * an annotation carries the error of its initializer.
     */
    protected isResultErrorOfCallee(node: AstNode | undefined, error: TypeDescription, depth = 0): boolean {
        if (!node || !isErrorType(error)) return false;
        for (const part of AstUtils.streamAst(node)) {
            if (ast.isFunctionCall(part)) {
                const result = this.inferredResultOfCallee(part);
                if (result && isErrorType(result) && result.message === error.message) return true;
            } else if (depth < 8 && ast.isQualifiedReference(part)) {
                const local = part.reference?.ref;
                if (ast.isVariableDeclSingle(local) && !local.annotation && this.isResultErrorOfCallee(local.initializer, error, depth + 1)) return true;
            }
        }
        return false;
    }

    /** The result type of the called function, method or lambda, when it is inferred from a block body. */
    private inferredResultOfCallee(call: ast.FunctionCall): TypeDescription | undefined {
        const callee = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr));
        if (!isFunctionType(callee)) return undefined;
        const owner = ast.isMethodHeader(callee.node) ? callee.node.$container : callee.node;
        if (!(ast.isFunctionDeclaration(owner) || ast.isClassMethod(owner) || ast.isLambdaExpression(owner)) || !owner.body) return undefined;
        const declared = (ast.isClassMethod(owner) ? owner.method?.header : owner.header)?.returnType;
        return !declared || (ast.isConstType(declared) && !declared.baseType) ? callee.returnType : undefined;
    }

    /**
     * Check if an optional chaining expression returns a basic type without ?? handling.
     *
     * NOTE: With BNT v2, optional chaining on basic types now produces a BNT value (e.g., int?).
     * The ?? operator is no longer mandatory — the result is a valid nullable basic type.
     * This check is kept as a no-op for API compatibility.
     */
    checkOptionalChainingBasicType = (node: AstNode, accept: ValidationAcceptor): void => {
        // BNT v2: optional chaining producing basic types is now valid.
        // The result is a nullable basic type (e.g., obj?.getValue() returns int?).
    }

    /**
     * Helper method to get the name of a referenced entity.
     */
    protected getReferenceName(ref: AstNode): string {
        if (ast.isVariableDeclaration(ref)) {
            return ref.name;
        }
        if (ast.isFunctionParameter(ref)) {
            return ref.name ?? '';
        }
        if (ast.isClassAttributeDecl(ref)) {
            return ref.name;
        }
        if (ast.isIteratorVar(ref)) {
            return ref.name || 'unknown';
        }
        if (ast.isVariablePattern(ref)) {
            return ref.name || 'unknown';
        }
        if (ast.isFunctionDeclaration(ref)) {
            return ref.name;
        }
        return 'unknown';
    }

    /** See ConstSources.getConstSource. */
    protected getConstSource(expr: ast.Expression): { description: string } | undefined {
        return this.constSources.getConstSource(expr);
    }

    /** See ConstSources.readOnlySource. */
    protected readOnlySource(expr: ast.Expression | undefined, receivingType: TypeDescription | undefined,
                             kind: 'store' | 'argument'): ReadOnlyFinding | undefined {
        return this.constSources.readOnlySource(expr, receivingType, kind);
    }

    /** See ConstSources.readOnlyLiteralPart. */
    protected readOnlyLiteralPart(part: ast.Expression, receivingType: TypeDescription): ReadOnlyFinding | undefined {
        return this.constSources.readOnlyLiteralPart(part, receivingType);
    }

    /** See ConstSources.constResult. */
    protected constResult(expr: ast.Expression, resultType: TypeDescription): ReadOnlyFinding | undefined {
        return this.constSources.constResult(expr, resultType);
    }

    /** See ConstSources.heldConstType. */
    protected heldConstType(expr: ast.Expression): TypeDescription | undefined {
        return this.constSources.heldConstType(expr);
    }

    /**
     * Whether the value of `expr` fits `expected`. A value whose type keeps the const of what it
     * holds (2.10.2.2, `heldConstType`) is compared by that type.
     */
    protected valueFits(expr: ast.Expression, expected: TypeDescription, actual: TypeDescription) {
        const held = this.heldConstType(expr);
        return held ? this.typeUtils.isAssignable(this.typeUtils.resolveIfReference(held), this.typeUtils.resolveIfReference(expected))
            : this.typeProvider.isValueAssignable(expr, expected, actual);
    }

    /** See ConstSources.readOnlyReceiver. */
    protected readOnlyReceiver(expr: ast.Expression): ReadOnlyFinding | undefined {
        return this.constSources.readOnlyReceiver(expr);
    }

    /** See ConstSources.nonFlatConstSource. */
    protected nonFlatConstSource(expr: ast.Expression | undefined, literals = true): { description: string } | undefined {
        return this.constSources.nonFlatConstSource(expr, literals);
    }

    /** See ConstSources.isConstGuardedType. */
    protected isConstGuardedType(type: TypeDescription): boolean {
        return this.constSources.isConstGuardedType(type);
    }

    /** See ConstSources.constPathRoot. */
    protected constPathRoot(expr: ast.Expression): ast.Expression {
        return this.constSources.constPathRoot(expr);
    }

    /**
     * Determines whether an expression is in a mutable context by walking up
     * the parent chain to the nearest "decision point":
     *
     * - `VariableDeclaration` with `!isConst` and an annotation → mutable
     * - `VariableDeclaration` without an annotation → not mutable: it infers its type (2.10.2.2)
     * - `VariableDeclaration` with `isConst` → not mutable
     * - `FunctionCall` argument where corresponding parameter is `mut` → mutable
     * - `FunctionCall` argument where corresponding parameter is not `mut` → not mutable
     * - Intermediate expression nodes (struct field, array element, etc.) → recurse up
     * - Unknown/ambiguous → defaults to mutable (conservative)
     */
    protected isInMutableContext(node: AstNode): boolean {
        const container = node.$container;
        if (!container) return true; // no container, assume mutable (conservative)

        const property = node.$containerProperty;

        // Direct variable declaration initializer
        if (ast.isVariableDeclaration(container) && property === 'initializer') {
            return !container.isConst && container.annotation !== undefined;
        }

        // Class attribute initializer
        if (ast.isClassAttributeDecl(container) && property === 'initializer') {
            return !container.isConst;
        }

        // Function call argument — check if the corresponding parameter is mut
        if (ast.isFunctionCall(container) && property === 'args') {
            const argIndex = container.args.indexOf(node as ast.Expression);
            if (argIndex >= 0) {
                // Resolve the function type from the call expression
                const fnType = this.typeProvider.getType(container.expr);
                const resolved = this.typeUtils.resolveIfReference(fnType);
                if (isFunctionType(resolved) && argIndex < resolved.parameters.length) {
                    return resolved.parameters[argIndex].isMut;
                }
            }
            // Can't determine → assume mutable (conservative)
            return true;
        }

        // Struct field value — recurse to the containing struct construction
        if (ast.isStructFieldKeyValuePair(container) && property === 'expr') {
            return this.isInMutableContext(container.$container!);
        }

        // Spread expression — recurse to the containing struct/array construction
        if (ast.isStructSpreadExpression(container) && property === 'expression') {
            return this.isInMutableContext(container.$container!);
        }

        // Array element wrapper (ExpressionElement) — recurse up through array
        if (ast.isExpressionElement(container) && property === 'expr') {
            return this.isInMutableContext(container.$container!);
        }

        // Array spread wrapper — recurse up through array
        if (ast.isArraySpreadExpression(container) && property === 'expr') {
            return this.isInMutableContext(container.$container!);
        }

        // Array construction — recurse up to find the target context
        if (ast.isArrayConstructionExpression(container)) {
            return this.isInMutableContext(container);
        }

        // Default: assume mutable (conservative)
        return true;
    }

    /**
     * Helper method to infer return type from a block body.
     * This is extracted from the type provider for reuse in validation.
     */
    protected inferReturnTypeFromBody(body: ast.BlockStatement): TypeDescription {
        const returnStatements = this.collectReturnStatements(body);

        if (returnStatements.length === 0) {
            // A body that has no return AND always terminates via throw or
            // unreachable() never produces a value, so its return type is
            // `never` (the bottom type — assignable to any declared return
            // type). Falling through to void here would reject perfectly
            // valid `fn build() -> T { throw "…" }` shapes against generic
            // return types.
            if (blockDefinitelyTerminates(body, this.typeProvider)) {
                return this.typeFactory.createNeverType();
            }
            return this.typeFactory.createVoidType();
        }

        // Get types of all return expressions; their common type (3.4.4) is the result
        const returnExprs = returnStatements.map(stmt => stmt.expr);
        const allReturnTypes = returnExprs
            .map(expr => expr ? this.typeProvider.getType(expr) : this.typeFactory.createVoidType());
        return this.typeProvider.commonTypeOfValues(returnExprs, allReturnTypes);
    }

    /**
     * The first returned or yielded value, in source order, that has no common type with
     * the values before it (3.4.4). A value whose own type is an error takes no part (2.5.1).
     */
    protected firstValueWithoutCommonType(values: readonly (ast.ReturnStatement | ast.YieldExpression)[]): AstNode | undefined {
        const typed = values
            .map(value => ({ value, type: value.expr ? this.typeProvider.getType(value.expr) : this.typeFactory.createVoidType() }))
            .filter(v => !isErrorType(v.type));
        for (let i = 1; i < typed.length; i++) {
            const before = typed.slice(0, i + 1);
            const common = this.typeProvider.commonTypeOfValues(before.map(v => v.value.expr), before.map(v => v.type));
            if (isErrorType(common)) return typed[i].value.expr ?? typed[i].value;
        }
        return undefined;
    }

    /**
     * Collect all return statements from a block (only from this function level).
     * Does NOT collect returns from nested functions OR do expressions!
     */
    protected collectReturnStatements(block: ast.BlockStatement): ast.ReturnStatement[] {
        const returns: ast.ReturnStatement[] = [];

        const visit = (node: AstNode) => {
            // Stop if we hit a nested function - don't collect its returns!
            if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node)) {
                return;
            }

            // Stop if we hit a do expression - it has its own return scope
            if (ast.isDoExpression(node)) {
                return;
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
     * Helper method to infer yield type from a coroutine body.
     * Similar to inferReturnTypeFromBody but for yield expressions.
     */
    protected inferYieldTypeFromBody(body: ast.BlockStatement): TypeDescription {
        const yieldStatements = this.collectYieldExpressions(body);

        if (yieldStatements.length === 0) {
            return this.typeFactory.createVoidType();
        }

        // Get types of all yield expressions; their common type (3.4.4) is the yield type
        const yieldExprs = yieldStatements.map(stmt => stmt.expr);
        const allYieldTypes = yieldExprs
            .map(expr => expr ? this.typeProvider.getType(expr) : this.typeFactory.createVoidType());
        return this.typeProvider.commonTypeOfValues(yieldExprs, allYieldTypes);
    }

    /**
     * Collect all yield expressions from a block (only from this coroutine level).
     * Does NOT collect yields from nested functions OR do expressions!
     */
    protected collectYieldExpressions(block: ast.BlockStatement): ast.YieldExpression[] {
        const yields: ast.YieldExpression[] = [];

        const visit = (node: AstNode) => {
            // Stop if we hit a nested function or coroutine - don't collect its yields!
            if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isCoroutineExpression(node)) {
                return;
            }

            // Stop if we hit a do expression - it has its own scope
            if (ast.isDoExpression(node)) {
                return;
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

    /**
     * Helper method to check if a type (after resolution) is a nullable basic type.
     * Returns error message if it is, undefined otherwise.
     *
     * NOTE: With BNT v2, nullable basic types (int?, f64?, bool?, etc.) are now legal.
     * This method always returns undefined. It is kept for API compatibility.
     */
    protected checkForNullableBasicType(type: TypeDescription): string | undefined {
        return undefined;
    }

    /**
     * Check if an expression or any of its parent expressions use optional chaining.
     */
    protected hasOptionalChaining(expr: ast.Expression): boolean {
        // Parentheses end a chain: `(a?.b).c` reads the chain's result as it is.
        if (isParenthesized(expr)) {
            return false;
        }
        if (ast.isMemberAccess(expr)) {
            if (expr.isNullable) {
                return true;
            }
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isFunctionCall(expr)) {
            if (expr.isNullable) {
                return true;
            }
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isIndexAccess(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isReverseIndexAccess(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isTypeCastExpression(expr)) {
            return this.hasOptionalChaining(expr.left);
        }

        // an ungrouped `!` denulls the member, not the chain (2.9.13.1)
        if (ast.isDenullExpression(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isPostfixOp(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        if (ast.isUnaryExpression(expr)) {
            return this.hasOptionalChaining(expr.expr);
        }

        return false;
    }
}
