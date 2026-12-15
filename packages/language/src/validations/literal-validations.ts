import { AstNode, CstUtils, isLeafCstNode, type LeafCstNode, type ValidationAcceptor, type ValidationChecks } from "langium";
import type { Range } from "vscode-languageserver-types";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { isUnicodeScalar } from "../parser/tc-value-converter.js";
import { isOverloadLinkingError } from "../scope-system/tc-scope-utils.js";
import { integerLiteralValue, RANGES } from "../typing/literal-ranges.js";
import { reverseMarkerIndex } from "../typing/parentheses.js";
import { TypeKind } from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/** A problem with how a numeric literal is spelled (2.9.9.1, 2.9.9.3). */
export interface NumericSpellingProblem {
    code: ErrorCode;
    message: string;
}

const BASES: Record<string, { radix: number; name: string; digit: RegExp }> = {
    x: { radix: 16, name: 'hexadecimal', digit: /[0-9a-fA-F_]/ },
    b: { radix: 2, name: 'binary', digit: /[01_]/ },
    o: { radix: 8, name: 'octal', digit: /[0-7_]/ },
};

const INTEGER_SUFFIX_MESSAGE = `malformed numeric literal - the only integer suffixes are 'u' (uint) and 'i' (int)`;
const FLOAT_SUFFIX_MESSAGE = `malformed numeric literal - the float suffix is 'f' (f32); no suffix means f64`;

/** Underscores stand between two digits, and nowhere else. */
function badSeparators(digits: string): boolean {
    return digits.includes('_') && !/^[0-9a-zA-Z]+(_[0-9a-zA-Z]+)*$/.test(digits);
}

function separatorProblem(image: string): NumericSpellingProblem {
    return {
        code: ErrorCode.TC_LITERAL_BAD_SEPARATOR,
        message: `bad digit separator in '${image}' - an underscore must stand between two digits`,
    };
}

/**
 * What is wrong with the spelling of an integer literal token, if anything. The lexer runs
 * a literal on through every letter, digit and underscore glued to it, so the whole token
 * is examined: the digits the base allows, then an optional `u`/`i` suffix, then nothing.
 */
export function integerSpellingProblem(image: string): NumericSpellingProblem | undefined {
    const prefix = /^0([xbo])/.exec(image);
    const base = prefix ? BASES[prefix[1]] : { radix: 10, name: 'decimal', digit: /[0-9_]/ };
    const body = image.slice(prefix ? 2 : 0);
    let k = 0;
    while (k < body.length && base.digit.test(body.charAt(k))) k++;
    const digits = body.slice(0, k);
    const rest = body.slice(k);

    if (prefix && rest !== '' && !/^[ui]/.test(rest)) {
        return {
            code: ErrorCode.TC_LITERAL_BAD_DIGIT,
            message: `'${rest.charAt(0)}' is not ${base.radix === 8 ? 'an' : 'a'} ${base.name} digit in '${image}'`,
        };
    }
    if (prefix && !/[0-9a-zA-Z]/.test(digits)) {
        return {
            code: ErrorCode.TC_LITERAL_BAD_DIGIT,
            message: `'0${prefix[1]}' must be followed by at least one ${base.name} digit, in '${image}'`,
        };
    }
    if (badSeparators(digits)) return separatorProblem(image);
    if (rest !== '' && rest !== 'u' && rest !== 'i') {
        return { code: ErrorCode.TC_MALFORMED_NUMERIC_LITERAL, message: INTEGER_SUFFIX_MESSAGE };
    }
    return undefined;
}

/**
 * What is wrong with the spelling of a floating-point literal token, if anything: whole
 * part, fraction and exponent may each group their digits with underscores, and `f` is the
 * only suffix.
 */
export function floatSpellingProblem(image: string): NumericSpellingProblem | undefined {
    const m = /^([0-9_]*)(?:\.([0-9_]*))?(?:[eE][+-]?([0-9_]+))?(.*)$/.exec(image);
    if (!m) return undefined;
    const [, whole, fraction, exponent, rest] = m;
    if ([whole, fraction, exponent].some(group => group !== undefined && badSeparators(group))) {
        return separatorProblem(image);
    }
    if (rest !== '' && rest !== 'f' && rest !== 'F') {
        return { code: ErrorCode.TC_MALFORMED_NUMERIC_LITERAL, message: FLOAT_SUFFIX_MESSAGE };
    }
    return undefined;
}

export { integerLiteralValue, RANGES };

/** The integer types an enum can be backed by. */
export type EnumBackingKind = TypeKind.Byte | TypeKind.Uint | TypeKind.Int;

/**
 * The backing type an enum without `as …` takes (3.1.13): `byte` when every value is from
 * 0 to 255, `uint` when every value is non-negative, `int` when some value is negative.
 * Undefined when no backing type holds every value.
 */
export function inferredEnumBacking(values: readonly bigint[]): EnumBackingKind | undefined {
    const kinds: EnumBackingKind[] = [TypeKind.Byte, TypeKind.Uint, TypeKind.Int];
    return kinds.find(kind => {
        const range = RANGES[kind]!;
        return values.every(v => v >= range.min && v <= range.max);
    });
}

/** One problem found in a string or binary literal token, as offsets into its image. */
export interface StringLiteralProblem {
    code: ErrorCode;
    message: string;
    start: number;
    end: number;
}

/**
 * The problems of a string token (2.9.9.4) or, with `binary`, of a `b"…"` token without its
 * `b` (2.9.9.5): a missing closing quote, unknown escapes and malformed `\u{…}` escapes.
 * Offsets are relative to the image passed in.
 */
export function stringLiteralProblems(image: string, binary: boolean): StringLiteralProblem[] {
    const problems: StringLiteralProblem[] = [];
    let closed = false;
    let i = 1;
    while (i < image.length) {
        const c = image.charAt(i);
        if (c === '"') { closed = true; break; }
        if (c !== '\\') { i++; continue; }
        const e = image.charAt(i + 1);
        if (e === '') break;
        if ('"\\nrt'.includes(e)) { i += 2; continue; }
        if (e === 'u') {
            const end = unicodeEscapeEnd(image, i);
            const text = image.slice(i, end.end);
            if (!end.valid) {
                problems.push({
                    code: ErrorCode.TC_LITERAL_BAD_UNICODE_ESCAPE,
                    message: `bad unicode escape '${text}' - '\\u{…}' takes one to six hexadecimal digits naming a Unicode scalar value (at most 10FFFF, not D800 to DFFF)`,
                    start: i, end: end.end,
                });
            }
            i = end.end;
            continue;
        }
        if (e === 'x' && binary) {
            if (/^[0-9a-fA-F]{2}$/.test(image.slice(i + 2, i + 4))) { i += 4; continue; }
            problems.push({
                code: ErrorCode.TC_LITERAL_UNKNOWN_ESCAPE,
                message: `unknown escape '\\x' - in a binary literal '\\x' takes exactly two hexadecimal digits`,
                start: i, end: i + 2,
            });
            i += 2;
            continue;
        }
        problems.push({
            code: ErrorCode.TC_LITERAL_UNKNOWN_ESCAPE,
            message: `unknown escape '\\${e}' - the escapes are \\" \\\\ \\n \\r \\t and \\u{…}` +
                (binary ? `, and \\xNN in a binary literal` : (e === 'x' ? `; \\xNN belongs to binary literals only` : '')),
            start: i, end: i + 2,
        });
        i += 2;
    }
    if (!closed) {
        problems.unshift({
            code: ErrorCode.TC_LITERAL_UNTERMINATED_STRING,
            message: `unterminated string - a string literal ends on the line it starts`,
            start: 0, end: 1,
        });
    }
    return problems;
}

/** Where a `\u…` escape starting at `at` ends, and whether it names a scalar value. */
function unicodeEscapeEnd(image: string, at: number): { end: number; valid: boolean } {
    let j = at + 2;
    if (image.charAt(j) !== '{') return { end: j, valid: false };
    j++;
    const digitsStart = j;
    while (j < image.length && /[0-9a-fA-F]/.test(image.charAt(j))) j++;
    const digits = image.slice(digitsStart, j);
    if (image.charAt(j) !== '}') return { end: j, valid: false };
    const valid = digits.length >= 1 && digits.length <= 6 && isUnicodeScalar(parseInt(digits, 16));
    return { end: j + 1, valid };
}

/**
 * Literal validator: the spelling of numeric and string literals (2.9.9.1, 2.9.9.3-2.9.9.5),
 * the range of integer literals (2.9.9.2), and literals that cannot choose between
 * overloads (2.9.9.1).
 */
export class TypeCLiteralValidator extends TypeCTypedValidation {
    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            DecimalIntegerLiteral: this.checkIntegerLiteral,
            HexadecimalIntegerLiteral: this.checkIntegerLiteral,
            BinaryIntegerLiteral: this.checkIntegerLiteral,
            OctalIntegerLiteral: this.checkIntegerLiteral,
            FloatLiteral: this.checkFloatLiteral,
            DoubleLiteral: this.checkFloatLiteral,
            Module: this.checkStringTokens,
            FunctionCall: this.checkAmbiguousLiteralArgument,
        };
    }

    /**
     * The literal's own token. A parenthesised literal's AST node spans the parentheses,
     * so the node's text is not the image to check.
     */
    private literalImage(node: AstNode): string | undefined {
        const cst = node.$cstNode;
        if (!cst) return undefined;
        const leaf = CstUtils.flattenCst(cst).find(l => isLeafCstNode(l) && !l.hidden && /LITERAL$/.test(l.tokenType.name));
        return leaf?.text ?? cst.text;
    }

    /** Spelling first; a well-spelled literal must then fit the type it takes. */
    checkIntegerLiteral = (node: ast.IntegerLiteral, accept: ValidationAcceptor): void => {
        const image = this.literalImage(node);
        if (image === undefined) return;
        const problem = integerSpellingProblem(image);
        if (problem) {
            accept('error', problem.message, { node, code: problem.code });
            return;
        }
        this.checkIntegerRange(node, image, accept);
    }

    checkFloatLiteral = (node: ast.FloatingPointLiteral, accept: ValidationAcceptor): void => {
        const image = this.literalImage(node);
        if (image === undefined) return;
        const problem = floatSpellingProblem(image);
        if (problem) accept('error', problem.message, { node, code: problem.code });
    }

    /**
     * A literal's value must fit the type it takes, sign included (2.9.9.2). A negative
     * literal is a literal under `-`. Enum case values are checked against their encoding
     * with the enum. A negative literal taking an unsigned type is out of range too (`-0` is 0).
     */
    private checkIntegerRange(node: ast.IntegerLiteral, image: string, accept: ValidationAcceptor): void {
        if (ast.isEnumCase(node.$container)) return;
        const magnitude = integerLiteralValue(image);
        if (magnitude === undefined) return;
        const parent = node.$container;
        // The `-` of a reverse index marker on a built-in indexable receiver is not a negation (2.9.14).
        const marker = parent ? reverseMarkerIndex(parent) : undefined;
        const negated = ast.isUnaryExpression(parent) && parent.op === '-' && parent.expr === node &&
            !(marker && this.typeProvider.isBuiltinIndexable(this.typeProvider.getType(marker.expr)));
        const expected = negated ? this.typeProvider.getExpectedType(parent) : undefined;
        const type = expected && RANGES[expected.kind]?.min === 0n ? expected : this.typeProvider.getType(node);
        const range = RANGES[type.kind];
        if (!range) return;
        // `300 as byte` is an explicit conversion, which truncates.
        const operand = negated ? parent : node;
        if (ast.isTypeCastExpression(operand.$container) && operand.$container.left === operand) return;
        const value = negated ? -magnitude : magnitude;
        if (value >= range.min && value <= range.max) return;
        const shown = (negated ? '-' : '') + image;
        const why = magnitude > 2n ** 64n - 1n ? ': it needs more than 64 bits' : '';
        accept('error', `literal ${shown} does not fit ${type.kind} (${range.text})${why}`,
            { node: negated ? parent : node, code: ErrorCode.TC_LITERAL_OUT_OF_RANGE });
    }

    /**
     * String and binary literal tokens, wherever the grammar takes them (expressions, string
     * enums, extern library names): unterminated strings, unknown escapes and malformed
     * unicode escapes, each at the offending characters.
     */
    checkStringTokens = (node: ast.Module, accept: ValidationAcceptor): void => {
        if (!node.$cstNode) return;
        for (const cst of CstUtils.streamCst(node.$cstNode)) {
            if (!isLeafCstNode(cst)) continue;
            const kind = cst.tokenType.name;
            if (kind !== 'STRING' && kind !== 'BINARY_STRING') continue;
            const binary = kind === 'BINARY_STRING';
            const image = binary ? cst.text.slice(1) : cst.text;
            const shift = binary ? 1 : 0;
            for (const problem of stringLiteralProblems(image, binary)) {
                accept('error', problem.message, {
                    node: cst.astNode,
                    range: this.leafRange(cst, problem.start + shift, problem.end + shift),
                    code: problem.code,
                });
            }
        }
    }

    /** A range inside a single-line token. */
    private leafRange(cst: LeafCstNode, start: number, end: number): Range {
        const line = cst.range.start.line;
        const character = cst.range.start.character;
        return { start: { line, character: character + start }, end: { line, character: character + end } };
    }

    /**
     * An unsuffixed numeric literal argument that more than one overload could take with
     * different numeric types is ambiguous (2.9.9.1, 3.9): its default int/f64 type does
     * not choose between `h(x: int)` and `h(x: uint)`. An integer-form literal adapts to
     * the float types too, so `m(1)` with `m(x: int)` and `m(x: f64)` is ambiguous as well.
     * Overload resolution finds it; the call is reported here.
     */
    checkAmbiguousLiteralArgument = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const callee = node.expr;
        const reference = ast.isQualifiedReference(callee) ? callee.reference
            : ast.isMemberAccess(callee) ? callee.element : undefined;
        const error = reference?.error;
        if (!isOverloadLinkingError(error) || error.overload !== 'literal-ambiguous') return;
        accept('error',
            `ambiguous literal - the argument could be ${(error.literalOptions ?? []).join(' or ')}; give it a suffix or a cast to choose an overload`,
            { node, code: ErrorCode.TC_LITERAL_AMBIGUOUS });
    }
}
