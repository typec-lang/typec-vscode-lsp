import { createTokenInstance, type ILexingError, type IToken } from 'chevrotain';
import { DefaultLexer, type LexerResult, type LangiumCoreServices, type TokenizeOptions } from 'langium';
import { ErrorCode } from '../codes/errors.js';
import { MAX_NESTING_LEVELS } from './tc-parser.js';
import type { TypeCTokenBuilder } from './tc-token-builder.js';
import { canFollowTypeArguments, isMethodNameWord, isNameToken, markDeclaredNameWords, markMemberReadWords, markMethodNameWords, matchTypeArguments, NAME_WORDS } from './tc-type-arguments.js';

/**
 * A lexer error that names the rule it breaks. The document validator reports it under
 * `code`; a lexer error without one is an unexpected character.
 */
export interface TypeCLexingError extends ILexingError {
    code?: ErrorCode;
}

// Token images that can end an expression (and thus precede a statement boundary)
const EXPRESSION_ENDER_IMAGES = new Set([
    ')', ']', '}',          // closing brackets
    '++', '--',             // postfix ops
    '!',                    // denull
    'this', 'null',         // keywords
    'true', 'false',        // booleans
    'unreachable',          // keyword
    ...NAME_WORDS,          // names that lex as keyword tokens (the ID rule)
]);

// Tokens that begin a new statement when they start a line after a completed expression
// (B.4): they could otherwise continue it as a call, index, postfix or binary operator.
const STATEMENT_START_IMAGES = new Set(['(', '[', '++', '--', '-', '+', '!']);

// `return` and `yield` end at the end of their line (2.10.9, B.4); `throw` must have its
// operand on its own line.
const LINE_BOUND_IMAGES = new Set(['return', 'yield', 'yield!']);

// Tokens that close the construct a bare `return` or `yield` sits in: no boundary is
// needed before them.
const CLOSER_IMAGES = new Set(['}', ')', ']', ',']);

// Tokens after which a `{` opens a literal (a struct literal or a struct type) rather than
// a block: they leave an expression or a type unfinished.
const LITERAL_BRACE_AFTER = new Set([
    '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=',
    '(', '[', ',', ':', '=>', 'in', '...', '??', '||', '&&', '==', '!=',
    'return', 'yield', 'yield!', 'throw', '<',
]);

// Words before a generic name whose type-argument list is not a value's: `fn f<T>(`,
// `new Box<int>(`, `type Box<T> =`, `prototype Vec<T> {`.
const NON_VALUE_GENERIC_AFTER = new Set(['fn', 'cfn', 'new', 'type', 'prototype']);

/**
 * Bracket depth past which a declaration is dropped as TCE364 before it is parsed: every
 * bracket opens at least one nesting level (docs/design/parser-limits.md).
 */
export const MAX_BRACKET_DEPTH = MAX_NESTING_LEVELS;

// Words that begin a top-level declaration when they start a line outside brackets.
const DECLARATION_IMAGES = new Set(['fn', 'cfn', 'type', 'let', 'namespace', 'extern', 'prototype', 'local']);

// Tokens a `let … in` expression cannot span when it is still waiting for its `in`.
const LET_IN_STOP_IMAGES = new Set(['return', 'while', 'for', 'foreach', 'break', 'continue', ';']);

const OPEN_IMAGES = new Set(['(', '[', '{']);
const CLOSE_IMAGES = new Set([')', ']', '}']);

/**
 * Leading tokens of a statement that begin an expression rather than the statement form
 * (2.10.1): a `let` with its own `in`, a `do` block not followed by `while`, a `{` opening a
 * struct literal.
 */
const expressionStatementStarts = new WeakSet<IToken>();

export function startsExpressionStatement(token: IToken): boolean {
    return expressionStatementStarts.has(token);
}

/** An open bracket while the lexer walks the tokens. */
interface OpenBracket {
    kind: 'paren' | 'bracket' | 'literal' | 'block';
}

/** A `for` header whose two `;` separators have not all been seen yet. */
interface OpenForHeader {
    depth: number;
    remaining: number;
}

// Token type names that can end an expression
const EXPRESSION_ENDER_TYPES = new Set([
    'IDENTIFIER', 'DECIMAL_INT_LITERAL', 'HEXADECIMAL_INT_LITERAL',
    'BINARY_INT_LITERAL', 'OCTAL_INT_LITERAL',
    'FLOAT_LITERAL', 'DOUBLE_LITERAL', 'STRING', 'BINARY_STRING',
]);

export class TypeCLexer extends DefaultLexer {
    private readonly stmtEndTokenBuilder: TypeCTokenBuilder;
    tooDeep: number[] = [];

    constructor(services: LangiumCoreServices) {
        super(services);
        this.stmtEndTokenBuilder = services.parser.TokenBuilder as TypeCTokenBuilder;
    }

    override tokenize(text: string, options?: TokenizeOptions): LexerResult {
        // A leading byte-order mark is allowed and ignored (spec B.1). It becomes a
        // space of the same length, so every offset after it stays where it was.
        const source = text.charCodeAt(0) === 0xFEFF ? ' ' + text.slice(1) : text;
        const result = super.tokenize(source, options);
        const errors: TypeCLexingError[] = result.errors;
        for (const error of errors) {
            if (error.code === undefined) {
                error.code = ErrorCode.TC_UNEXPECTED_CHARACTER;
                error.message = unexpectedCharacterMessage(source.substring(error.offset, error.offset + error.length));
            }
        }
        this.checkComments(result.hidden, errors);
        markMethodNameWords(result.tokens);
        markDeclaredNameWords(result.tokens, this.definition['IDENTIFIER']);
        markMemberReadWords(result.tokens, this.definition['IDENTIFIER']);
        const kept = dropTooDeep(result.tokens, this.tooDeep, errors);
        result.tokens = this.injectStmtEnd(this.joinSplitSafeCast(kept), errors);
        markExpressionStatementStarts(result.tokens);
        // Keep ordinary identifier behavior throughout lexing. Only the obsolete modifier
        // before fn needs a distinct recovery token, even with intervening comments.
        const modifier = this.definition['OBSOLETE_MODIFIER'];
        for (let i = 0; modifier && i + 1 < result.tokens.length; i++) {
            const token = result.tokens[i];
            if (token.image === 'pure' && result.tokens[i + 1].image === 'fn') {
                token.tokenType = modifier;
                token.tokenTypeIdx = modifier.tokenTypeIdx!;
            }
        }
        errors.sort((a, b) => a.offset - b.offset);
        return result;
    }

    /** A block comment whose image does not end in `*\/` ran to the end of the file. */
    private checkComments(hidden: IToken[], errors: TypeCLexingError[]): void {
        for (const token of hidden) {
            if (token.tokenType.name !== 'ML_COMMENT') continue;
            if (token.image.length >= 4 && token.image.endsWith('*/')) continue;
            errors.push({
                offset: token.startOffset,
                line: token.startLine,
                column: token.startColumn,
                length: 2,
                message: 'Unterminated block comment: a `/*` comment needs a closing `*/`, and comments do not nest.',
                code: ErrorCode.TC_UNTERMINATED_COMMENT,
            });
        }
    }

    /**
     * `as?` written with whitespace or a comment between `as` and `?` becomes one `as?`
     * token spanning both, so the cast parses and the split-operator check reports it
     * at the operator. Nothing else can follow `as` with `?`, so no valid source changes.
     * The token keeps the image `as?` (the value the cast carries); its line and column
     * positions, and so its CST range, cover the whole split spelling.
     */
    private joinSplitSafeCast(tokens: IToken[]): IToken[] {
        const safeCast = this.definition['as?'];
        if (!safeCast) return tokens;
        const result: IToken[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            const next = tokens[i + 1];
            if (token.tokenType.name === 'as' && !isMethodNameWord(token) && next?.tokenType.name === '?' && next.startOffset > token.endOffset! + 1) {
                result.push(createTokenInstance(
                    safeCast,
                    'as?',
                    token.startOffset, next.endOffset!,
                    token.startLine!, next.endLine!,
                    token.startColumn!, next.endColumn!
                ));
                i++;
                continue;
            }
            result.push(token);
        }
        return result;
    }

    private isExpressionEnder(token: IToken, valueGenericClosers: Set<IToken>): boolean {
        return EXPRESSION_ENDER_IMAGES.has(token.image) ||
               EXPRESSION_ENDER_TYPES.has(token.tokenType.name) ||
               isMethodNameWord(token) ||
               valueGenericClosers.has(token);
    }

    /**
     * Statement boundaries (B.4), as zero-width STMT_END tokens the grammar accepts at the
     * start of a statement:
     * - before a `(`, `[`, `++`, `--`, `-`, `+` or `!` that begins a new line after a
     *   completed expression, so it starts a new statement instead of a call, index,
     *   postfix or binary operator on the line before; an operator that cannot begin an
     *   expression continues it;
     * - after a `return` or `yield` whose next token is on a later line, so it is bare.
     *
     * Neither boundary applies inside parentheses, brackets or the braces of a literal:
     * there the expression continues. Blocks (a function or lambda body, `do { }`) restore
     * them. A `throw` whose operand starts on a later line is an error, and a `;` outside
     * a for header is reported and dropped, so the rest of the file parses as written.
     */
    private injectStmtEnd(tokens: IToken[], errors: TypeCLexingError[]): IToken[] {
        const stmtEndType = this.stmtEndTokenBuilder.stmtEndTokenType;
        const result: IToken[] = [];
        const stack: OpenBracket[] = [];
        const forHeaders: OpenForHeader[] = [];
        const valueGenericClosers = findValueGenericClosers(tokens);
        const depth = () => stack.length;
        const innermost = () => stack[stack.length - 1]?.kind;
        const close = (kinds: OpenBracket['kind'][]) => {
            let at = stack.length - 1;
            while (at >= 0 && !kinds.includes(stack[at].kind)) at--;
            if (at < 0) return;
            stack.length = at;
            const remaining = depth();
            while (forHeaders.length > 0 && forHeaders[forHeaders.length - 1].depth > remaining) {
                forHeaders.pop();
            }
        };
        const stmtEnd = (token: IToken) => createTokenInstance(
            stmtEndType,
            '',
            token.startOffset, token.startOffset,
            token.startLine!, token.startLine!,
            token.startColumn!, token.startColumn!
        );

        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            const prev = i > 0 ? tokens[i - 1] : undefined;
            const prevWord = prev === undefined || isMethodNameWord(prev) ? '' : prev.image;
            const context = innermost();
            const boundaries = context === undefined || context === 'block';
            const onLaterLine = prev !== undefined && (prev.endLine ?? prev.startLine!) < token.startLine!;

            if (token.image === ';') {
                const header = forHeaders[forHeaders.length - 1];
                if (header && header.depth === depth() && header.remaining > 0) {
                    header.remaining--;
                } else {
                    errors.push(tokenError(token, ErrorCode.TC_SEMICOLON,
                        'Unexpected `;`: a semicolon only separates the parts of a `for` header; statements end without one.'));
                    continue;
                }
            }

            if (boundaries && onLaterLine && prev) {
                if (STATEMENT_START_IMAGES.has(token.image) && this.isExpressionEnder(prev, valueGenericClosers)) {
                    result.push(stmtEnd(token));
                } else if (LINE_BOUND_IMAGES.has(prevWord) && !CLOSER_IMAGES.has(token.image)) {
                    result.push(stmtEnd(token));
                } else if (prevWord === 'throw' && !CLOSER_IMAGES.has(token.image)) {
                    errors.push(tokenError(prev, ErrorCode.TC_INVALID_SOURCE,
                        'Missing operand of `throw`: the thrown value must start on the same line as `throw`.'));
                }
            }

            switch (isMethodNameWord(token) ? '' : token.image) {
                case '(': stack.push({ kind: 'paren' }); break;
                case '[': stack.push({ kind: 'bracket' }); break;
                case '{':
                    stack.push({ kind: LITERAL_BRACE_AFTER.has(prevWord) ? 'literal' : 'block' });
                    break;
                case ')': close(['paren']); break;
                case ']': close(['bracket']); break;
                case '}': close(['literal', 'block']); break;
                case 'for':
                    if (prev?.image !== 'prototype') {
                        forHeaders.push({ depth: depth(), remaining: 2 });
                    }
                    break;
            }
            result.push(token);
        }
        return result;
    }
}

/**
 * Drops each top-level declaration that nests brackets deeper than MAX_BRACKET_DEPTH or
 * holds one of the `tooDeep` offsets (where the parser ran past its own limit), and reports
 * TCE364 at the token where the limit is passed. A declaration spans from a declaration word
 * that starts a line outside brackets to the `}` closing a line at its outer level, or to
 * the next such word.
 */
function dropTooDeep(tokens: IToken[], tooDeep: number[], errors: TypeCLexingError[]): IToken[] {
    const offenders = new Set<number>();
    const depthBefore = new Int32Array(tokens.length);
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
        depthBefore[i] = depth;
        const image = tokens[i].image;
        if (OPEN_IMAGES.has(image)) {
            depth++;
            if (depth > MAX_BRACKET_DEPTH) offenders.add(i);
        } else if (CLOSE_IMAGES.has(image) && depth > 0) {
            depth--;
        }
    }
    for (const offset of tooDeep) {
        const at = tokens.findIndex(token => token.startOffset >= offset);
        offenders.add(at < 0 ? tokens.length - 1 : at);
    }
    if (offenders.size === 0 || tokens.length === 0) return tokens;

    const startsLine = (i: number) => i === 0 || (tokens[i - 1].endLine ?? tokens[i - 1].startLine!) < tokens[i].startLine!;
    const declarationStart = (i: number) => {
        for (let j = i; j > 0; j--) {
            if (depthBefore[j] === 0 && DECLARATION_IMAGES.has(tokens[j].image) && startsLine(j) && !isMethodNameWord(tokens[j])) return j;
        }
        return 0;
    };
    const declarationEnd = (start: number) => {
        let level = 0;
        for (let i = start + 1; i < tokens.length; i++) {
            const image = tokens[i].image;
            if (OPEN_IMAGES.has(image)) {
                level++;
            } else if (CLOSE_IMAGES.has(image)) {
                if (level > 0) level--;
                if (level === 0 && image === '}' && (i + 1 === tokens.length || tokens[i + 1].startLine! > tokens[i].startLine!)) return i + 1;
            } else if (level === 0 && DECLARATION_IMAGES.has(image) && startsLine(i) && !isMethodNameWord(tokens[i])) {
                return i;
            }
        }
        return tokens.length;
    };

    const kept: IToken[] = [];
    let next = 0;
    for (const offender of [...offenders].sort((a, b) => a - b)) {
        if (offender < next) continue;
        const start = Math.max(declarationStart(offender), next);
        const end = Math.max(declarationEnd(start), offender + 1);
        for (let i = next; i < start; i++) kept.push(tokens[i]);
        errors.push(tokenError(tokens[offender], ErrorCode.TC_NESTING_TOO_DEEP,
            'This declaration nests too deeply to be checked: it is skipped. Split the nested expressions or blocks into smaller parts.'));
        next = end;
    }
    for (let i = next; i < tokens.length; i++) kept.push(tokens[i]);
    return kept;
}

/** Marks the statement-leading tokens that begin an expression (see expressionStatementStarts). */
function markExpressionStatementStarts(tokens: IToken[]): void {
    const pendingLets: IToken[][] = [[]];
    const opened: number[] = [];
    const closer = new Int32Array(tokens.length).fill(-1);
    for (let i = 0; i < tokens.length; i++) {
        if (isMethodNameWord(tokens[i])) continue;
        const image = tokens[i].image;
        const lets = pendingLets[pendingLets.length - 1];
        if (OPEN_IMAGES.has(image)) {
            pendingLets.push([]);
            opened.push(i);
        } else if (CLOSE_IMAGES.has(image)) {
            if (pendingLets.length > 1) pendingLets.pop(); else lets.length = 0;
            const open = opened.pop();
            if (open !== undefined) closer[open] = i;
        } else if (image === 'let') {
            lets.push(tokens[i]);
        } else if (image === 'in') {
            const let_ = lets.pop();
            if (let_) expressionStatementStarts.add(let_);
        } else if (LET_IN_STOP_IMAGES.has(image)) {
            lets.length = 0;
        }
    }
    for (let i = 0; i < tokens.length; i++) {
        const image = isMethodNameWord(tokens[i]) ? '' : tokens[i].image;
        if (image === 'do' && tokens[i + 1]?.image === '{') {
            const end = closer[i + 1];
            if (end < 0 || tokens[end + 1]?.image !== 'while') expressionStatementStarts.add(tokens[i]);
        } else if (image === '{') {
            const first = tokens[i + 1];
            const second = tokens[i + 2];
            if (first?.image === '...' ||
                (isNameToken(first) && second?.image === ':') ||
                ((isNameToken(first) || EXPRESSION_ENDER_TYPES.has(first?.tokenType.name ?? '')) && second?.image === ',')) {
                expressionStatementStarts.add(tokens[i]);
            }
        }
    }
}

/**
 * The `>` tokens that close the type arguments of a value (`identity<int>`): a `<` after a
 * name, outside a declaration or `new`, whose list the parser keeps (B.3).
 */
function findValueGenericClosers(tokens: IToken[]): Set<IToken> {
    const closers = new Set<IToken>();
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].image !== '<' || !isValueGenericPosition(tokens, i)) continue;
        const at = (offset: number) => tokens[i + offset];
        const close = matchTypeArguments(at);
        if (close !== undefined && canFollowTypeArguments(at(close)!, at(close + 1))) closers.add(tokens[i + close]);
    }
    return closers;
}

/** The `<` at `index` follows the name of a value rather than a declaration or `new`. */
function isValueGenericPosition(tokens: IToken[], index: number): boolean {
    let name = index - 1;
    if (name < 0 || !isNameToken(tokens[name])) return false;
    // A qualified name: walk back over `a.b.`.
    while (name >= 2 && tokens[name - 1].image === '.' && isNameToken(tokens[name - 2])) {
        name -= 2;
    }
    const before = tokens[name - 1];
    return before === undefined || !NON_VALUE_GENERIC_AFTER.has(before.image);
}

function unexpectedCharacterMessage(text: string): string {
    const shown = [...text].map(ch => {
        const point = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
        return /^[\x21-\x7E]$/.test(ch) ? `'${ch}'` : `U+${point}`;
    }).join(' ');
    return `Unexpected character ${shown}: it cannot begin a token. Whitespace is ASCII space, tab, vertical tab, form feed and line endings; names are ASCII letters, digits and '_'.`;
}

function tokenError(token: IToken, code: ErrorCode, message: string): TypeCLexingError {
    return {
        offset: token.startOffset,
        line: token.startLine,
        column: token.startColumn,
        length: token.image.length,
        message,
        code,
    };
}
