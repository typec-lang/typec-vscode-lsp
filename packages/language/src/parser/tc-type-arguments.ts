import type { IToken, TokenType } from 'chevrotain';

/**
 * Type-argument lists and the comparison `<` (B.3).
 *
 * The lexer produces a single `<` token. Where a `<` follows a name in a generic
 * call/value position, it opens a type-argument list only when the tokens after it form
 * complete type arguments closed by `>`, and the token after that `>` is `(` or cannot
 * start an expression. Otherwise the `<` is the comparison operator. Whitespace plays no
 * part. In pure type positions a `<` after a type name always opens type arguments.
 *
 * The recognizer below reads the token shapes of the type grammar (DataType) without
 * building anything. Bodies written between braces (struct, variant, enum, interface,
 * class and impl types) and the parameter lists of function types are skipped as
 * balanced brackets.
 */

/** The token at `offset` from the opening `<` (offset 0), or undefined past the end. */
export type TokenAt = (offset: number) => IToken | undefined;

const PRIMITIVE_TYPE_WORDS = new Set([
    'int', 'uint', 'byte', 'f32', 'f64', 'bool', 'void', 'string', 'never', 'null', 'Self',
]);

const BRACED_TYPE_WORDS = new Set(['variant', 'interface', 'class', 'impl', 'struct', 'enum']);

/** Words the lexer reads as keyword tokens that are ordinary names (B.2): the ID rule accepts them. */
export const NAME_WORDS: ReadonlySet<string> = new Set([
    'array', 'from', 'self', 'ptr', 'pid', 'variant', 'link', 'unlink', 'monitor', 'trapExit', 'recvSignal',
]);

const ELEMENT_TYPE_WORDS = new Set(['process', 'channel', 'sender', 'receiver', 'inbox', 'shared']);

/** Token type names that begin an expression. */
const EXPRESSION_START_TYPES = new Set([
    'IDENTIFIER', 'WILDCARD', 'STRING', 'BINARY_STRING',
    'DECIMAL_INT_LITERAL', 'HEXADECIMAL_INT_LITERAL', 'BINARY_INT_LITERAL', 'OCTAL_INT_LITERAL',
    'FLOAT_LITERAL', 'DOUBLE_LITERAL',
]);

/**
 * Keyword and punctuation images that begin an operand of `>`. The expression forms that
 * begin with `if`, `match`, `let` and `select` cannot stand there without parentheses.
 */
const EXPRESSION_START_IMAGES = new Set([
    '(', '[', '{', '!', '~', '-', '+', '++', '--', '#', '_',
    'throw', 'coro', 'inbox', 'with', 'shared', 'when', 'spawn', 'yield', 'yield!', 'this', 'new', 'channel', 'process',
    'string', 'do', 'fn', 'cfn', 'unreachable', 'true', 'false', 'null',
    'array', 'from', 'self', 'ptr', 'pid', 'variant', 'link', 'unlink', 'monitor', 'trapExit', 'recvSignal',
]);

const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Reserved words standing where a method is named (B.2): after `.`, and after `fn` with its alias bars. */
const methodNameWords = new WeakSet<IToken>();

export function isMethodNameWord(token: IToken | undefined): boolean {
    return token !== undefined && methodNameWords.has(token);
}

/** Marks the reserved words of `tokens` that name a method, so they read as names and not as the forms they begin. */
export function markMethodNameWords(tokens: IToken[]): void {
    const isWord = (token: IToken | undefined) => token !== undefined && /^[A-Za-z_]\w*$/.test(token.image);
    const mark = (token: IToken) => {
        if (token.tokenType.name !== 'IDENTIFIER') methodNameWords.add(token);
    };
    for (let i = 1; i < tokens.length; i++) {
        const before = tokens[i - 1];
        if (isMethodNameWord(before)) continue;
        if (before.image === '.' || before.image === '?.') {
            if (isWord(tokens[i])) mark(tokens[i]);
        } else if (before.image === 'fn' || before.image === 'cfn') {
            const primary = tokens[i].image === '*' ? i + 1 : i;
            if (isWord(tokens[primary])) mark(tokens[primary]);
            // alias bars up to the parameter list or the type parameters: `fn is | as(…)`, `fn + | in(…)`
            for (let k = i; k < tokens.length && k < i + 24; k++) {
                const image = tokens[k].image;
                const next = tokens[k + 1];
                if (image === '(' && (next?.image !== ')' || tokens[k + 2]?.image !== '|')) break;
                if (image === '<' && isWord(next)) break;
                if (image === '|' && isWord(next) && ['|', '(', '<'].includes(tokens[k + 2]?.image ?? '')) mark(next);
            }
        }
    }
}

/** The words the ID rule reads as a name although B.2 reserves them: the reserved-name check reports them. */
const RESERVED_NAME_WORDS: ReadonlySet<string> = new Set(['coro', 'import', 'inbox', 'shared', 'when', 'with']);

/** Words that may stand between `let` and the name it declares. */
const DECLARATION_MODIFIERS: ReadonlySet<string> = new Set(['const', 'static', 'local']);

/** Tokens after which a type may be written. */
const BEFORE_TYPE: ReadonlySet<string> = new Set(['=', ':', '<', ',', '->', '|', '&', '(', 'is', 'as']);

/** The `{` at `i` opens the body of a variant type: `variant {` on one line, where a type may stand. */
function opensVariantType(tokens: IToken[], i: number): boolean {
    const word = tokens[i - 1];
    if (word?.image !== 'variant' || methodNameWords.has(word) || word.endLine !== tokens[i].startLine) return false;
    return BEFORE_TYPE.has(tokens[i - 2]?.image ?? '');
}

/**
 * A reserved word written where a declaration names a variable, an attribute, a parameter or a
 * variant constructor (B.2: it may name a method only) is read as that name, so the declaration
 * and everything after it parse; the reserved-name check reports the word. The places:
 * - after `let` and its modifiers, before `:` or `=`;
 * - in parentheses after `(`, `,` or `mut`, before `:`;
 * - in the braces of a variant type after `{` or `,`, before `(`, `,` or `}`.
 */
export function markDeclaredNameWords(tokens: IToken[], identifier: TokenType | undefined): void {
    if (!identifier) return;
    const reserved = (token: IToken | undefined): token is IToken => token !== undefined && token.tokenType.name !== 'IDENTIFIER' &&
        /^[A-Za-z_]\w*$/.test(token.image) && !NAME_WORDS.has(token.image) && !RESERVED_NAME_WORDS.has(token.image) && !methodNameWords.has(token);
    const open: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const image = token.image;
        if (image === '(' || image === '[') open.push(image);
        else if (image === '{') open.push(opensVariantType(tokens, i) ? 'variant' : '{');
        else if (image === ')' || image === ']' || image === '}') open.pop();
        if (i === 0 || !reserved(token)) continue;
        const before = tokens[i - 1].image;
        const after = tokens[i + 1]?.image;
        const inside = open[open.length - 1];
        let named = false;
        if (after === ':' || after === '=') {
            let k = i - 1;
            while (k >= 0 && DECLARATION_MODIFIERS.has(tokens[k].image) && !methodNameWords.has(tokens[k])) k--;
            named = k >= 0 && tokens[k].image === 'let' && !methodNameWords.has(tokens[k]);
        }
        if (!named && after === ':' && inside === '(') {
            named = before === '(' || before === ',' || (before === 'mut' && ['(', ','].includes(tokens[i - 2]?.image ?? ''));
        }
        if (!named && inside === 'variant') {
            named = (before === '{' || before === ',') && (after === '(' || after === ',' || after === '}');
        }
        if (!named) continue;
        token.tokenType = identifier;
        token.tokenTypeIdx = identifier.tokenTypeIdx!;
        methodNameWords.add(token);
    }
}

/** Words that begin a form in an expression but read as a name when a plain member is read through them. */
const MEMBER_READ_WORDS: ReadonlySet<string> = new Set(['process', 'string']);

/**
 * `process` and `string` begin a call in an expression (`process.pid()`, `string.from(…)`,
 * `string(x)`). Read through `.` without a call, such a word is a name, as the compiler parses
 * it: `process.id` reads the member `id` of whatever `process` names (a local the reserved-name
 * check reports, or nothing).
 */
export function markMemberReadWords(tokens: IToken[], identifier: TokenType | undefined): void {
    if (!identifier) return;
    for (let i = 0; i + 2 < tokens.length; i++) {
        const token = tokens[i];
        if (!MEMBER_READ_WORDS.has(token.image) || token.tokenType.name === 'IDENTIFIER' || methodNameWords.has(token)) continue;
        if (tokens[i + 1].image !== '.' || !/^[A-Za-z_]\w*$/.test(tokens[i + 2].image)) continue;
        const after = tokens[i + 3]?.image;
        if (after === '(' || after === '<') continue;
        token.tokenType = identifier;
        token.tokenTypeIdx = identifier.tokenTypeIdx!;
    }
}

/** A name as the ID rule reads it, or a reserved word naming a method. */
export function isNameToken(token: IToken | undefined): boolean {
    if (!token) return false;
    if (methodNameWords.has(token)) return true;
    return token.tokenType.name === 'IDENTIFIER' || NAME_WORDS.has(token.image);
}

/** The token can begin an operand of a comparison. */
export function canStartExpression(token: IToken | undefined): boolean {
    if (!token || token.image === '') return false; // end of input or a statement boundary
    return EXPRESSION_START_TYPES.has(token.tokenType.name) || EXPRESSION_START_IMAGES.has(token.image);
}

/**
 * In an expression, a type-argument list closed by `closer` is kept when the next token
 * is `(`, begins a later line (the statement is complete there, B.4), or cannot start an
 * operand. `<` and `>` after it read as comparisons, as `+` and `-` read as binary
 * operators.
 */
export function canFollowTypeArguments(closer: IToken, token: IToken | undefined): boolean {
    if (!token) return true;
    if (token.image === '(') return true;
    if (token.image === '<' || token.image === '>') return false;
    if (token.startLine !== undefined && closer.endLine !== undefined && token.startLine > closer.endLine) return true;
    return !canStartExpression(token);
}

/**
 * The offset of the `>` that closes the type-argument list opened by the `<` at offset 0,
 * or undefined when the tokens there do not form type arguments.
 */
export function matchTypeArguments(at: TokenAt): number | undefined {
    const recognizer = new TypeArgumentRecognizer(at);
    try {
        recognizer.typeArguments();
        return recognizer.pos - 1;
    } catch (error) {
        if (error === NOT_TYPE_ARGUMENTS) return undefined;
        throw error;
    }
}

/**
 * The `<` at offset 0, written after a name in an expression, opens type arguments:
 * they close with `>` and the token after it can follow them.
 */
export function isValueTypeArguments(at: TokenAt): boolean {
    const close = matchTypeArguments(at);
    return close !== undefined && canFollowTypeArguments(at(close)!, at(close + 1));
}

const NOT_TYPE_ARGUMENTS = Symbol('not type arguments');

class TypeArgumentRecognizer {
    pos = 0;

    constructor(private readonly at: TokenAt) { }

    private peek(offset = 0): IToken | undefined {
        return this.at(this.pos + offset);
    }

    private is(image: string, offset = 0): boolean {
        return this.peek(offset)?.image === image;
    }

    private expect(image: string): void {
        if (!this.is(image)) throw NOT_TYPE_ARGUMENTS;
        this.pos++;
    }

    typeArguments(): void {
        this.expect('<');
        this.dataType(false);
        while (this.is(',')) {
            this.pos++;
            this.dataType(false);
        }
        this.expect('>');
    }

    private dataType(functionReturn: boolean): void {
        if (functionReturn && isNameToken(this.peek()) && this.is('is', 1)) {
            this.pos += 2;
            this.dataType(false);
            return;
        }
        this.unionType();
    }

    private unionType(): void {
        this.joinType();
        while (this.is('|')) {
            this.pos++;
            this.joinType();
        }
    }

    private joinType(): void {
        this.postfixType();
        while (this.is('&')) {
            this.pos++;
            this.postfixType();
        }
    }

    private postfixType(): void {
        while (this.is('const')) this.pos++;
        this.groupType();
        for (;;) {
            if (this.is('[') && this.is(']', 1)) {
                this.pos += 2;
            } else if (this.is('?') || this.is('??')) {
                this.pos++;
            } else {
                return;
            }
        }
    }

    private groupType(): void {
        if (!this.is('(')) {
            this.primeType();
            return;
        }
        this.pos++;
        this.dataType(false);
        while (this.is(',')) {
            this.pos++;
            this.dataType(false);
        }
        this.expect(')');
    }

    private primeType(): void {
        const token = this.peek();
        if (!token) throw NOT_TYPE_ARGUMENTS;
        const image = token.image;
        if (PRIMITIVE_TYPE_WORDS.has(image)) {
            this.pos++;
        } else if (image === 'variant' && this.is('{', 1) && !methodNameWords.has(token)) {
            this.bracedType(image);
        } else if (isNameToken(token)) {
            this.pos++;
            while (this.is('.') && isNameToken(this.peek(1))) this.pos += 2;
            if (this.is('<')) this.typeArguments();
        } else if (token.tokenType.name === 'STRING') {
            this.pos++;
        } else if (image === '{') {
            this.skipBalanced();
        } else if (BRACED_TYPE_WORDS.has(image)) {
            this.bracedType(image);
        } else if (image === 'fn' || image === 'cfn') {
            this.pos++;
            this.functionType();
        } else if (image === 'coro') {
            this.pos++;
            this.functionType();
        } else if (ELEMENT_TYPE_WORDS.has(image)) {
            this.pos++;
            this.expect('<');
            this.dataType(false);
            this.expect('>');
        } else if (image === 'opaque') {
            this.pos++;
            if (this.is('<')) {
                this.pos++;
                this.expect('ptr');
                this.expect('>');
            }
        } else {
            throw NOT_TYPE_ARGUMENTS;
        }
    }

    /** `(params) -> result`; the parameters are skipped. */
    private functionType(): void {
        if (!this.is('(')) throw NOT_TYPE_ARGUMENTS;
        this.skipBalanced();
        if (this.is('->')) {
            this.pos++;
            if (this.is('new')) this.pos++;
            this.dataType(true);
        }
    }

    private bracedType(word: string): void {
        this.pos++;
        if (word === 'enum' && this.is('as')) this.pos += 2;
        if ((word === 'interface' || word === 'class' || word === 'impl') && !this.is('{') && !this.is('(')) {
            this.dataType(false);
            while (this.is(',')) {
                this.pos++;
                this.dataType(false);
            }
        }
        if (word === 'impl' && this.is('(')) this.skipBalanced();
        if (!this.is('{')) throw NOT_TYPE_ARGUMENTS;
        this.skipBalanced();
    }

    /** Skips from an opening bracket to its matching closer. */
    private skipBalanced(): void {
        const closers: string[] = [];
        do {
            const token = this.peek();
            if (!token) throw NOT_TYPE_ARGUMENTS;
            const closer = OPENERS[token.image];
            if (closer) {
                closers.push(closer);
            } else if (token.image === ')' || token.image === ']' || token.image === '}') {
                if (closers.pop() !== token.image) throw NOT_TYPE_ARGUMENTS;
            }
            this.pos++;
        } while (closers.length > 0);
    }
}
