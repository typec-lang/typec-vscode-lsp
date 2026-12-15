import type { AstNode, LangiumDocument } from 'langium';
import * as ast from './generated/ast.js';

/**
 * Upward walks over the AST, each answered once per node.
 *
 * A check that runs for every `return`, local or literal of a body and walks up to the
 * body's owner costs the body's depth each time; a deeply nested body (an `else if`
 * chain, nested `do` initializers) then checks in quadratic time. Here every (kind, node)
 * pair is walked once: the result is kept for the node and for every node passed on the
 * way, so the second question about any of them is a lookup.
 *
 * The AST never moves a node to another container, so a kept answer stays right. The
 * `kind` must be one function object for the cache to hold (a module-level predicate, not
 * an arrow written at the call).
 */
type Kind<T extends AstNode> = (node: AstNode) => node is T;

const known = new WeakMap<Kind<AstNode>, WeakMap<AstNode, AstNode | null>>();

/** The nearest node, `node` itself or a container of it, that `kind` accepts. */
export function enclosing<T extends AstNode>(node: AstNode | undefined, kind: Kind<T>): T | undefined {
    if (!node) return undefined;
    let memo = known.get(kind);
    if (!memo) {
        memo = new WeakMap();
        known.set(kind, memo);
    }
    const passed: AstNode[] = [];
    let result: AstNode | null = null;
    for (let current: AstNode | undefined = node; current; current = current.$container) {
        const kept = memo.get(current);
        if (kept !== undefined) {
            result = kept;
            break;
        }
        passed.push(current);
        if (kind(current)) {
            result = current;
            break;
        }
    }
    for (const n of passed) memo.set(n, result);
    return (result ?? undefined) as T | undefined;
}

const isRoot = (node: AstNode): node is AstNode => node.$container === undefined;

/** The document of `node`, as AstUtils.getDocument gives it, with the root kept per node. */
export function documentOf<T extends AstNode = AstNode>(node: AstNode): LangiumDocument<T> {
    const document = enclosing(node, isRoot)?.$document;
    if (!document) throw new Error('AST node has no document.');
    return document as LangiumDocument<T>;
}

/** A function, lambda, coroutine expression, class method or implementation method. */
export function isFunctionOrMethod(node: AstNode): node is ast.FunctionDeclaration | ast.LambdaExpression | ast.CoroutineExpression | ast.ClassMethod | ast.ImplementationMethodDecl {
    return ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isCoroutineExpression(node) ||
        ast.isClassMethod(node) || ast.isImplementationMethodDecl(node);
}

/** A function or lambda: the owners of a `return` or `yield` whose header is their own. */
export function isFunctionOrLambda(node: AstNode): node is ast.FunctionDeclaration | ast.LambdaExpression {
    return ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node);
}

/** What a `return` gives its value to: a `do` expression or a function-like body. */
export function isReturnOwner(node: AstNode): node is ast.DoExpression | ast.FunctionDeclaration | ast.LambdaExpression | ast.CoroutineExpression | ast.ClassMethod | ast.ImplementationMethodDecl {
    return ast.isDoExpression(node) || isFunctionOrMethod(node);
}

/**
 * The `do` expression a node sits in, unless a function boundary comes first: a `return`
 * inside it leaves the `do`, not the function (2.9.22).
 */
export function containingDoExpression(node: AstNode): ast.DoExpression | undefined {
    const owner = enclosing(node.$container, isReturnOwner);
    return ast.isDoExpression(owner) ? owner : undefined;
}

/** A loop statement. */
export function isLoop(node: AstNode): node is ast.ForStatement | ast.ForeachStatement | ast.WhileStatement | ast.DoWhileStatement {
    return ast.isForStatement(node) || ast.isForeachStatement(node) || ast.isWhileStatement(node) || ast.isDoWhileStatement(node);
}
