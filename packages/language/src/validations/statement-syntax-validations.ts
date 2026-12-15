import { AstUtils, CstUtils, GrammarUtils, isLeafCstNode, type AstNode, type CstNode, type LeafCstNode, type ValidationAcceptor, type ValidationChecks } from "langium";
import { WarningCode } from "../codes/warnings.js";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCBaseValidation } from "./base-validation.js";

/**
 * Leading tokens that begin a statement form at the start of a statement (2.10.1): an
 * expression statement cannot start with them, so the expression forms they also begin
 * (a struct literal, an if, match, select, do or `let … in` expression) stand as
 * statements only in parentheses.
 */
const STATEMENT_START_MESSAGES: Record<string, string> = {
    '{': 'At the start of a statement `{` begins a block, not a struct literal: parenthesize the literal, `({ … })`.',
    'if': 'At the start of a statement `if` begins an if statement, which has no `=>`: write `if c { … }`, or parenthesize the if expression, `(if c => a else b)`.',
    'match': 'At the start of a statement `match` begins a match statement, whose arms are blocks: write `pattern { … }` arms, or parenthesize the match expression.',
    'select': 'At the start of a statement `select` begins a select statement, whose arms are blocks: write `v << ch { … }` arms, or parenthesize the select expression.',
    'do': 'At the start of a statement `do` begins a `do … while` loop, which needs its `while` condition: add it, or parenthesize the do expression.',
    'let': 'At the start of a statement `let` begins a declaration: parenthesize the `let … in` expression.',
};

/**
 * The reserved words of B.2. The grammar reads `coro`, `import`, `inbox`, `shared`, `when`
 * and `with` as a name where a name stands; the lexer makes a name of any other one written
 * where a variable, an attribute, a parameter or a variant constructor is declared.
 */
const RESERVED_NAMES = new Set([
    'as', 'bool', 'break', 'byte', 'cfn', 'channel', 'class', 'const', 'continue', 'coro', 'do', 'else', 'enum', 'extern',
    'f32', 'f64', 'false', 'fn', 'for', 'foreach', 'if', 'impl', 'import', 'in', 'inbox', 'int', 'interface', 'is', 'let',
    'local', 'match', 'mut', 'namespace', 'never', 'new', 'null', 'opaque', 'override', 'process', 'prototype',
    'receiver', 'return', 'select', 'Self', 'sender', 'shared', 'spawn', 'static', 'string', 'struct', 'this', 'throw',
    'true', 'type', 'uint', 'unreachable', 'void', 'when', 'while', 'with', 'yield',
]);

/** Properties that hold names a construct declares; a method's names may be reserved words. */
const NAME_PROPERTIES = ['name', 'alias'];

/**
 * Statement-level syntax rules the grammar alone does not enforce, reported as
 * `syntax.invalid-source`:
 * - an expression statement starting with `{`, `if`, `match`, `select`, `do` or `let`
 *   (2.10.1, 2.10.4);
 * - a match statement with no arm (2.9.21, 2.10.10);
 * - a reserved word used as a declared name other than a method's (B.2);
 * - `_` used as a value (B.2). The grammar admits the WILDCARD token as `let _`, a
 *   destructuring element, a foreach variable, a match pattern (nested ones included),
 *   the default arm of a match or select expression and the default case of a select
 *   statement; anywhere else it parses as a WildcardExpression, which is this error.
 */
export class TypeCStatementSyntaxValidator extends TypeCBaseValidation {
    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            MethodHeader: this.checkMethodModifiers,
            FunctionHeader: this.checkFreshResult,
            FunctionTypeHeader: this.checkFreshResult,
            FunctionParameter: this.checkParameterMark,
            FunctionTypeParameter: this.checkParameterMark,
            ExpressionStatement: this.checkStatementStart,
            AstNode: this.checkReservedNames,
            WildcardExpression: this.checkWildcardValue,
            MatchStatement: this.checkMatchArms,
            MatchCaseExpression: this.checkNotPattern,
            MatchCaseStatement: this.checkNotPattern,
        };
    }

    checkMethodModifiers = (node: ast.MethodHeader, accept: ValidationAcceptor): void => {
        const code = ErrorCode.TC_INVALID_SOURCE;
        if (node.obsoleteModifier) {
            accept('error', "methods are read-only by default, remove 'pure'", { node, property: 'obsoleteModifier', code });
        }
        const owner = node.$container;
        if (node.isStatic || ((ast.isClassMethod(owner) || ast.isImplementationMethodDecl(owner)) && owner.isStatic)) {
            if (node.isMut) accept('error', 'a static method has no receiver to mutate', { node, property: 'isMut', code });
            if (node.flowsSelf) accept('error', 'a static method has no receiver to expose', { node, property: 'flowsSelf', code });
        }
        if (node.flowsSelf && node.names[0] === '*') {
            const mark = GrammarUtils.findNodeForProperty(node.$cstNode, 'flowsSelf');
            // A comment alone is not whitespace immediately following the mark.
            if (mark && !/[ \t\r\n\v\f]/.test(mark.root.fullText[mark.end])) {
                accept('error', "separate the flow mark from multiplication with a space as in 'fn * *('",
                    { node, property: 'names', index: 0, code });
            }
        }
    };

    checkFreshResult = (node: ast.FunctionHeader | ast.FunctionTypeHeader, accept: ValidationAcceptor): void => {
        if (node.returnsNew && (!node.returnType || ast.isTypeGuard(node.returnType) ||
            (ast.isConstType(node.returnType) && !node.returnType.baseType))) {
            accept('error', "'new' requires an explicit result type",
                { node, property: 'returnsNew', code: ErrorCode.TC_INVALID_SOURCE });
        }
    };

    checkParameterMark = (node: ast.FunctionParameter | ast.FunctionTypeParameter, accept: ValidationAcceptor): void => {
        if (!node.flows || !node.name) return;
        const name = GrammarUtils.findNodeForProperty(node.$cstNode, 'name');
        const marks = GrammarUtils.findNodesForProperty(node.$cstNode, 'flows');
        const trailing = marks.at(-1);
        if (!trailing || !name || trailing.offset < name.end) return;
        const message = marks.length > 1 ? "redundant trailing '*'" : "place '*' before the parameter name";
        accept('warning', `${message}. Write '*${node.name}' instead`,
            { node, range: trailing.range, code: WarningCode.TC_FLOW_MARK });
    };

    /** An operator after a pattern makes an expression, which is no pattern (2.11): syntax.invalid-source. */
    checkNotPattern = (node: ast.MatchCaseExpression | ast.MatchCaseStatement, accept: ValidationAcceptor): void => {
        if (!node.notPatternOp) return;
        accept('error', `This expression is not a pattern: a pattern is a literal, a name, a type or constructor, a struct or array pattern, or '_'.`,
            { node: node.pattern ?? node, code: ErrorCode.TC_INVALID_SOURCE });
    };

    checkMatchArms = (node: ast.MatchStatement, accept: ValidationAcceptor): void => {
        if (node.cases.length > 0 || !node.$cstNode) return;
        // A match whose arms the parser could not read is already reported there.
        const { offset, end } = node.$cstNode;
        const broken = AstUtils.getDocument(node).parseResult.parserErrors.some(error =>
            error.token.startOffset >= offset && error.token.startOffset <= end);
        if (broken) return;
        accept('error', 'A match has at least one arm.', { node, property: 'kind', code: ErrorCode.TC_INVALID_SOURCE });
    }

    checkWildcardValue = (node: ast.WildcardExpression, accept: ValidationAcceptor): void => {
        accept('error', '`_` is a wildcard, not a value: it can only stand in a pattern, a destructuring, a default arm, `let _ = …` or a foreach variable.', {
            node,
            code: ErrorCode.TC_INVALID_SOURCE,
        });
    }

    checkStatementStart = (node: ast.ExpressionStatement, accept: ValidationAcceptor): void => {
        if (!node.$cstNode) return;
        const first = tokenLeaves(node.$cstNode).find(leaf => leaf.text.length > 0);
        if (!first) return;
        const message = STATEMENT_START_MESSAGES[first.text];
        // A statement the parser resumed at after a syntax error (`x.{a: 2}` resumes at
        // `{`) is already reported there.
        const resumed = AstUtils.getDocument(node).parseResult.parserErrors.some(error => error.token.startOffset === first.offset);
        if (message && !resumed) {
            accept('error', message, { node, range: first.range, code: ErrorCode.TC_INVALID_SOURCE });
        }
    }

    checkReservedNames = (node: AstNode, accept: ValidationAcceptor): void => {
        if (ast.isBuiltinDefinition(node) || ast.isFFIMethodHeader(node) || ast.isStructType(node)) return;
        for (const property of NAME_PROPERTIES) {
            const value: unknown = Reflect.get(node, property);
            const names = Array.isArray(value) ? value : [value];
            names.forEach((name, index) => {
                if (typeof name !== 'string' || !RESERVED_NAMES.has(name)) return;
                const cst = GrammarUtils.findNodeForProperty(node.$cstNode, property, Array.isArray(value) ? index : undefined);
                if (!cst || cst.text !== name) return;
                accept('error', `'${name}' is a reserved word and cannot be used as a name.`, {
                    node,
                    range: cst.range,
                    code: ErrorCode.TC_INVALID_SOURCE,
                });
            });
        }
    }
}

/** The non-hidden token leaves of a CST node, in source order. */
function tokenLeaves(cst: CstNode): LeafCstNode[] {
    return CstUtils.streamCst(cst).filter((n): n is LeafCstNode => isLeafCstNode(n) && !n.hidden).toArray();
}
