import { CstUtils, GrammarUtils, isLeafCstNode, type AstNode, type CstNode, type LeafCstNode, type ValidationAcceptor, type ValidationChecks } from "langium";
import type { Range } from "vscode-languageserver-types";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCBaseValidation } from "./base-validation.js";

/**
 * `syntax.split-operator` (spec B.3, B.5): a multi-character operator is one token in
 * the language, so its characters must be adjacent. The parser builds `>>` (and the
 * other multi-token operator spellings below) from separate tokens, so that `>` can
 * close nested generic argument lists; this validator rejects those spellings when
 * whitespace or a comment stands between their tokens.
 *
 * Covered: the `>>` expression operator and operator constraint, operator method
 * names (`>>`, `<=`, `>=`, `[]`, `[-]`, `[]=`, `[-]=`, `()`), the select-send arm
 * `ch >> v`, and `as?` (the lexer joins a split `as ?` into one `as?` token so the
 * cast is reported here instead of as a parse failure).
 */
export class TypeCSplitOperatorValidator extends TypeCBaseValidation {
    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            BinaryExpression: this.checkBinaryOperator,
            OperatorConstraint: this.checkOperatorConstraint,
            MethodHeader: this.checkMethodNames,
            BuiltinSymbolFn: this.checkMethodNames,
            SelectSendCase: this.checkSelectSend,
            TypeCastExpression: this.checkCastOperator,
        };
    }

    checkBinaryOperator = (node: ast.BinaryExpression, accept: ValidationAcceptor): void => {
        if (node.op === '>>') {
            this.checkProperty(node, 'op', accept);
        }
    }

    checkOperatorConstraint = (node: ast.OperatorConstraint, accept: ValidationAcceptor): void => {
        if (node.op === '>>') {
            this.checkProperty(node, 'op', accept);
        }
    }

    checkMethodNames = (node: ast.MethodHeader | ast.BuiltinSymbolFn, accept: ValidationAcceptor): void => {
        for (const nameNode of GrammarUtils.findNodesForProperty(node.$cstNode, 'names')) {
            this.checkTokens(node, tokenLeaves(nameNode), 'operator method name', accept);
        }
    }

    checkSelectSend = (node: ast.SelectSendCase, accept: ValidationAcceptor): void => {
        this.checkTokens(node, GrammarUtils.findNodesForKeyword(node.$cstNode, '>').filter(isLeafCstNode), 'send operator', accept);
    }

    checkCastOperator = (node: ast.TypeCastExpression, accept: ValidationAcceptor): void => {
        if (node.castType !== 'as?') return;
        const leaf = GrammarUtils.findNodeForKeyword(node.$cstNode, 'as?');
        if (!leaf) return;
        const spelled = leaf.root.fullText.substring(leaf.offset, leaf.offset + 3);
        if (spelled !== 'as?') {
            report(node, leaf.range, 'as?', 'cast operator', accept);
        }
    }

    private checkProperty(node: AstNode, property: string, accept: ValidationAcceptor): void {
        const cst = GrammarUtils.findNodeForProperty(node.$cstNode, property);
        if (cst) {
            this.checkTokens(node, tokenLeaves(cst), 'operator', accept);
        }
    }

    private checkTokens(node: AstNode, leaves: LeafCstNode[], what: string, accept: ValidationAcceptor): void {
        if (leaves.length < 2) return;
        const split = leaves.some((leaf, i) => i > 0 && leaf.offset !== leaves[i - 1].end);
        if (!split) return;
        const first = leaves[0];
        const last = leaves[leaves.length - 1];
        report(node, { start: first.range.start, end: last.range.end }, leaves.map(l => l.text).join(''), what, accept);
    }
}

/** The non-hidden token leaves of a CST node, in source order. */
function tokenLeaves(cst: CstNode): LeafCstNode[] {
    return CstUtils.streamCst(cst).filter((n): n is LeafCstNode => isLeafCstNode(n) && !n.hidden).toArray();
}

function report(node: AstNode, range: Range, spelling: string, what: string, accept: ValidationAcceptor): void {
    accept('error', `Split ${what} '${spelling}': the characters of an operator must be adjacent, with no whitespace or comment between them.`, {
        node,
        range,
        code: ErrorCode.TC_SPLIT_OPERATOR,
    });
}
