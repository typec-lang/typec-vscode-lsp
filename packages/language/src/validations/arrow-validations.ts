import { AstNode, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCBaseValidation } from "./base-validation.js";

/**
 * Guards against the bare-`{` grammar ambiguity in the arrow-style expression
 * forms: match arms, select arms, and if-expression branches.
 *
 * After `=>` (or an if-expression's `else`) the grammar expects an
 * EXPRESSION, and the only brace-led expression is the anonymous struct
 * literal — so `Pattern => { doStuff() }` parses as a struct literal, never
 * as a block. The mistake (a statement-form body written in an expression
 * position) would otherwise surface far away as a confusing type-inference
 * failure on a struct the author never meant to build. This validator
 * catches it at the branch and says how to fix it.
 *
 * A parenthesized literal — `=> ({ ... })` — is treated as intentional and
 * passes. This is the same disambiguation rule ECMAScript applies to `{` at
 * statement start and Rust applies to struct literals in `if` conditions:
 * the bare spelling goes to the common reading, parentheses buy the rare one.
 */
export class TypeCArrowValidator extends TypeCBaseValidation {
    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            MatchCaseExpression: this.checkMatchCaseExpression,
            SelectRecvCase: this.checkSelectRecvCase,
            SelectSendCase: this.checkSelectSendCase,
            SelectExpression: [this.checkSelectDefault, this.checkSelectExpressionArms],
            SelectStatement: this.checkSelectStatementArms,
            ConditionalExpression: this.checkIfExpression,
            WhenExpression: (node: ast.WhenExpression, accept: ValidationAcceptor) => this.checkBareStructBody(node.expr, 'when', '=>', accept),
            ChannelBuilderExpression: (node: ast.ChannelBuilderExpression, accept: ValidationAcceptor) => this.checkBareStructBody(node.expr, 'with', '=>', accept),
        };
    }

    private checkMatchCaseExpression = (node: ast.MatchCaseExpression, accept: ValidationAcceptor): void => {
        this.checkBareStructBody(node.body, 'match', '=>', accept);
    }

    private checkSelectRecvCase = (node: ast.SelectRecvCase, accept: ValidationAcceptor): void => {
        // `body` is only set in the expression form; the statement form uses `bodyBlock`.
        this.checkBareStructBody(node.body, 'select', '=>', accept);
    }

    private checkSelectSendCase = (node: ast.SelectSendCase, accept: ValidationAcceptor): void => {
        this.checkBareStructBody(node.body, 'select', '=>', accept);
    }

    private checkSelectExpressionArms = (node: ast.SelectExpression, accept: ValidationAcceptor): void => {
        const arms: { node: AstNode; isDefault: boolean }[] = [
            ...node.cases.map(c => ({ node: c as AstNode, isDefault: false })),
            ...node.defaults.map(d => ({ node: d as AstNode, isDefault: true }))
        ].sort((a, b) => (a.node.$cstNode?.offset ?? 0) - (b.node.$cstNode?.offset ?? 0));
        this.checkSelectArms(node, arms, true, accept);
    }

    private checkSelectStatementArms = (node: ast.SelectStatement, accept: ValidationAcceptor): void => {
        this.checkSelectArms(node, node.cases.map(c => ({ node: c as AstNode, isDefault: ast.isSelectDefaultCase(c) })), false, accept);
    }

    /** The arm rules both select forms share (2.9.27). */
    private checkSelectArms(node: AstNode, arms: { node: AstNode; isDefault: boolean }[], expression: boolean, accept: ValidationAcceptor): void {
        if (arms.length === 0) {
            accept('error', 'A select needs at least one arm.', { node, keyword: 'select', code: ErrorCode.TC_SELECT_EMPTY });
            return;
        }
        const defaults = arms.filter(a => a.isDefault);
        if (expression && defaults.length === 0) {
            accept('error', 'A select expression needs a default arm `_ => …`: it must give a value without waiting forever.',
                { node, keyword: 'select', code: ErrorCode.TC_SELECT_MISSING_DEFAULT });
        }
        defaults.slice(1).forEach(d => accept('error', 'A select has one default arm.', { node: d.node, code: ErrorCode.TC_SELECT_DUPLICATE_DEFAULT }));
        if (defaults.length > 0 && !arms[arms.length - 1].isDefault) {
            accept('error', 'The default arm of a select comes last.', { node: defaults[0].node, code: ErrorCode.TC_SELECT_DEFAULT_POSITION });
        }
    }

    private checkSelectDefault = (node: ast.SelectExpression, accept: ValidationAcceptor): void => {
        node.defaults.forEach(d => this.checkBareStructBody(d, 'select', '=>', accept));
    }

    private checkIfExpression = (node: ast.ConditionalExpression, accept: ValidationAcceptor): void => {
        for (const then of node.thens) {
            this.checkBareStructBody(then, 'if', '=>', accept);
        }
        // The final else branch follows the `else` keyword, not `=>`, but the
        // brace ambiguity is identical: `else { ... }` is a struct literal.
        this.checkBareStructBody(node.elseExpr, 'if', 'else', accept);
    }

    /**
     * Flag `body` when its source text starts with a bare `{` sitting directly
     * after `after` (`=>` or `else`, only whitespace in between).
     *
     * Detection is CST-based rather than AST-based on purpose:
     *  - the body may not BE a struct literal node — `{x: 1}.foo` is a member
     *    access whose leftmost token is still the ambiguous `{`;
     *  - `({ ... })` produces the same AST as `{ ... }` (parentheses don't get
     *    a node), so the only record of the user's disambiguation is the
     *    source text before the body's offset.
     */
    private checkBareStructBody(
        body: ast.Expression | undefined,
        form: 'match' | 'select' | 'if' | 'when' | 'with',
        after: '=>' | 'else',
        accept: ValidationAcceptor
    ): void {
        const cst = body?.$cstNode;
        if (!body || !cst || !cst.text.startsWith('{')) {
            return;
        }

        // Walk left from the body; the previous non-whitespace text must be
        // exactly the introducing token for this to be the bare-brace case.
        // Anything else (`(` from parenthesization, `/` from an interleaved
        // comment) passes.
        const fullText = cst.root.fullText;
        let i = cst.offset - 1;
        while (i >= 0 && /\s/.test(fullText.charAt(i))) {
            i--;
        }
        if (i < 0 || fullText.charAt(i) !== after.charAt(after.length - 1)) {
            return;
        }
        if (after === 'else' && fullText.slice(Math.max(0, i - 3), i + 1) !== 'else') {
            return;
        }

        const fix = form === 'if' ? `or write a statement-form 'if' with block bodies instead.`
            : form === 'when' || form === 'with' ? `or drop the '=>' to write the block form.`
            : `or drop the '=>' to write a statement-form arm.`;
        accept('error',
            `Ambiguous '{' after '${after}': in an expression-form ${form} this parses as a struct literal, not a block. ` +
            `Use 'do { ... }' for a block body, wrap an intentional struct literal in parentheses '({ ... })', ` +
            fix,
            { node: body, code: ErrorCode.TC_BARE_STRUCT_ARM_BODY }
        );
    }
}
