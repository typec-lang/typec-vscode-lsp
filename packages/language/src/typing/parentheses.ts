/**
 * (c) Copyright 2025 Soulaymen Chouri.
 * This software is licensed under the Apache License 2.0.
 * See the LICENSE.md file in the project root for details.
 */

import { AstNode, CstUtils, isLeafCstNode } from 'langium';
import * as ast from '../generated/ast.js';

/**
 * Whether an expression's source text is one parenthesised group, `( ... )`. Parentheses
 * leave no node of their own: the inner expression's node spans them.
 */
export function isParenthesized(expr: AstNode): boolean {
    if (!expr.$cstNode) return false;
    // the tokens are read one by one: most nodes are decided by their first token
    let depth = 0;
    let first = true;
    let closed = false;
    for (const n of CstUtils.streamCst(expr.$cstNode)) {
        if (!isLeafCstNode(n) || n.hidden) continue;
        if (first && n.text !== '(') return false;
        first = false;
        if (closed) return false;
        if (n.text === '(') depth++;
        else if (n.text === ')') depth--;
        if (depth === 0) closed = true;
    }
    return closed;
}

/**
 * The index expression whose first of several indices is `expr` written as an
 * unparenthesized `-i`: on a built-in indexable receiver that `-` is a reverse-index
 * marker, not a negation (2.9.14). Undefined for any other expression.
 */
export function reverseMarkerIndex(expr: AstNode): ast.IndexAccess | ast.IndexSet | undefined {
    if (!ast.isUnaryExpression(expr) || expr.op !== '-' || isParenthesized(expr)) return undefined;
    const container = expr.$container;
    if (!(ast.isIndexAccess(container) || ast.isIndexSet(container))) return undefined;
    return container.indexes.length > 1 && container.indexes[0] === expr ? container : undefined;
}
