import { AstNode, ValidationAcceptor, ValidationChecks } from "langium";
import * as ast from "../generated/ast.js";
import { ErrorCode } from "../codes/errors.js";
import { containingDoExpression, enclosing, isFunctionOrMethod, isLoop } from "../enclosing.js";
import { TypeCBaseValidation } from "./base-validation.js";

/**
 * Validates control flow statements (break, continue, return).
 *
 * This validator ensures that:
 * 1. `break` statements only appear within loops
 * 2. `continue` statements only appear within loops
 * 3. `return` statements only appear within valid contexts (functions or do-expressions)
 *
 * Valid loop contexts: for, foreach, while, do-while
 * Valid return contexts: functions, lambdas, coroutines, do-expressions
 */
export class TypeCControlFlowValidator extends TypeCBaseValidation {
    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            BreakStatement: this.checkBreakStatement,
            ContinueStatement: this.checkContinueStatement,
            ReturnStatement: this.checkReturnStatement,
        };
    }

    /**
     * Check if a break statement is within a loop.
     */
    private checkBreakStatement = (node: ast.BreakStatement, accept: ValidationAcceptor): void => {
        if (!this.isWithinLoop(node)) {
            const errorCode = ErrorCode.TC_BREAK_OUTSIDE_LOOP;
            accept('error',
                `Control flow error: 'break' statement can only be used inside a loop (for, foreach, while, do-while).`,
                { node, code: errorCode }
            );
        } else {
            this.checkJumpOutOfDo(node, accept);
        }
    }

    /**
     * Check if a continue statement is within a loop.
     */
    private checkContinueStatement = (node: ast.ContinueStatement, accept: ValidationAcceptor): void => {
        if (!this.isWithinLoop(node)) {
            const errorCode = ErrorCode.TC_CONTINUE_OUTSIDE_LOOP;
            accept('error',
                `Control flow error: 'continue' statement can only be used inside a loop (for, foreach, while, do-while).`,
                { node, code: errorCode }
            );
        } else {
            this.checkJumpOutOfDo(node, accept);
        }
    }

    /** `break` and `continue` do not leave a `do` expression (2.9.22). */
    private checkJumpOutOfDo(node: ast.BreakStatement | ast.ContinueStatement, accept: ValidationAcceptor): void {
        if (ast.isDoExpression(enclosing(node.$container, isLoopOrDo))) {
            accept('error', `'${node.kind}' cannot leave a 'do' expression: the loop it targets is outside it.`,
                { node, code: ErrorCode.TC_DO_JUMP_OUT });
        }
    }

    /**
     * Check if a return statement is within a valid context.
     * Valid contexts are:
     * 1. Inside a function (FunctionDeclaration, LambdaExpression, CoroutineExpression)
     * 2. Inside a do-expression block
     *
     * Additionally checks that:
     * - Returns within do statements cannot have tuple expressions (only functions can return tuples)
     */
    /** A `do` that is the function's result: its expression body (`fn t() = do { … }`) or the value of its own `return`. */
    private isFunctionResult(doExpr: ast.DoExpression): boolean {
        const parent = doExpr.$container;
        if (ast.isReturnStatement(parent)) return !containingDoExpression(parent);
        return (ast.isFunctionDeclaration(parent) || ast.isLambdaExpression(parent)) && parent.expr === doExpr;
    }

    private checkReturnStatement = (node: ast.ReturnStatement, accept: ValidationAcceptor): void => {
        if (!this.isWithinValidReturnContext(node)) {
            const errorCode = ErrorCode.TC_RETURN_OUTSIDE_VALID_CONTEXT;
            accept('error',
                `Control flow error: 'return' statement can only be used inside a function or a 'do' expression.`,
                { node, code: errorCode }
            );
            return;
        }

        // Check if we're in a do expression (not a function)
        const doExpr = containingDoExpression(node);
        if (doExpr) {
            // A tuple leaves a do expression only where the do is the function's result (tuple.misplaced-value)
            if (node.expr && ast.isTupleExpression(node.expr) && node.expr.expressions.length > 1 && !this.isFunctionResult(doExpr)) {
                const errorCode = ErrorCode.TC_RETURN_TUPLE_IN_DO_EXPRESSION;
                accept('error',
                    `Control flow error: 'do' expressions cannot return tuple values. Tuple returns are only allowed in functions.`,
                    { node: node.expr, code: errorCode }
                );
            }
        }
    }

    /** Whether a function-like body or a `do` expression encloses the node before a namespace or the module does. */
    private isWithinValidReturnContext(node: AstNode): boolean {
        const owner = enclosing(node.$container, isReturnContextBoundary);
        return owner !== undefined && !ast.isNamespaceDecl(owner) && !ast.isModule(owner);
    }

    /** Whether a loop encloses the node inside its own function. */
    private isWithinLoop(node: AstNode): boolean {
        const owner = enclosing(node.$container, isLoopOrFunction);
        return owner !== undefined && isLoop(owner);
    }
}

/** Where a `return` is at home, or a boundary it does not cross (namespace, module). */
function isReturnContextBoundary(node: AstNode): node is AstNode {
    return isFunctionOrMethod(node) || ast.isDoExpression(node) || ast.isMethodHeader(node) ||
        (ast.isBuiltinSymbolFn(node) && node.body !== undefined) || ast.isNamespaceDecl(node) || ast.isModule(node);
}

/** A loop, or the function boundary a `break` or `continue` does not cross. */
function isLoopOrFunction(node: AstNode): node is AstNode {
    return isLoop(node) || isFunctionOrMethod(node);
}

/** A loop, or the `do` expression a `break` or `continue` cannot leave (2.9.22). */
function isLoopOrDo(node: AstNode): node is AstNode {
    return isLoop(node) || ast.isDoExpression(node);
}
