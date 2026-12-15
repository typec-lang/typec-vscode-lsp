/**
 * Type-C Value Converter Tests (Round D-6)
 *
 * Covers `src/parser/tc-value-converter.ts` static `convertString`
 * method. Type-C's parser uses this to decode string-literal escape
 * sequences (extending Langium's default converter with Unicode and
 * hex escapes).
 *
 * The function is pure — no Langium runtime needed — so the static
 * method can be tested directly. Wrong escape handling here means
 * source code with `\n` would store the literal `\n` (two chars)
 * instead of a newline (one char), silently corrupting every string
 * constant in compiled binaries.
 */

import { describe, it, expect } from 'vitest';
import { AstUtils } from 'langium';
import { TypeCValueConverter } from '../src/parser/tc-value-converter.js';
import * as ast from '../src/generated/ast.js';
import { integerLiteralValue } from '../src/validations/literal-validations.js';
import { setupLanguageServices } from './test-utils.js';

const conv = TypeCValueConverter.convertString;

// The escapes of 2.9.9.4 are \" \\ \n \r \t and \u{…}; binary literals (2.9.9.5) add \xNN.
// Anything else after a backslash is diagnosed by the literal validator (unknown-escape,
// bad-unicode-escape: test-cases/tc-inline/literals/incorrect/string-escapes.tc); for those
// the converter only produces a recovery value, which these tests pin down.

// === Suite 1: Basic content / no escapes ===

describe('value-converter: basic content', () => {
    it('strips surrounding double quotes', () => {
        expect(conv('"hello"')).toBe('hello');
    });

    it('strips surrounding single quotes (still 2 chars)', () => {
        // The function strips the first and last character regardless of
        // whether they are matching quotes — this mirrors the parser, which
        // gives it pre-validated tokens.
        expect(conv("'hello'")).toBe('hello');
    });

    it('empty quoted string returns empty', () => {
        expect(conv('""')).toBe('');
    });

    it('quoted whitespace preserved verbatim', () => {
        expect(conv('"  spaces  "')).toBe('  spaces  ');
    });

    it('plain ASCII content passes through unchanged', () => {
        expect(conv('"abc xyz 123"')).toBe('abc xyz 123');
    });

    it('non-ASCII unicode chars (already decoded) pass through', () => {
        expect(conv('"é日本"')).toBe('é日本');
    });
});

// === Suite 2: Standard escape sequences ===

describe('value-converter: standard escapes', () => {
    it('\\n → newline (single char)', () => {
        const out = conv('"\\n"');
        expect(out).toBe('\n');
        expect(out.length).toBe(1);
    });

    it('\\t → tab', () => {
        expect(conv('"\\t"')).toBe('\t');
    });

    it('\\r → carriage return', () => {
        expect(conv('"\\r"')).toBe('\r');
    });

    it('\\b is not an escape (unknown-escape); recovery keeps the letter, no backspace', () => {
        expect(conv('"\\b"')).toBe('b');
    });

    it('\\f is not an escape (unknown-escape); recovery keeps the letter, no form feed', () => {
        expect(conv('"\\f"')).toBe('f');
    });

    it('\\v is not an escape (unknown-escape); recovery keeps the letter, no vertical tab', () => {
        expect(conv('"\\v"')).toBe('v');
    });

    it('\\0 is not an escape (unknown-escape); recovery keeps the digit, no null byte', () => {
        const out = conv('"\\0"');
        expect(out).toBe('0');
        expect(out.charCodeAt(0)).toBe(0x30);
    });

    it('\\\\ → single backslash', () => {
        expect(conv('"\\\\"')).toBe('\\');
    });

    it('\\" → double quote inside a string', () => {
        expect(conv('"\\""')).toBe('"');
    });

    it("\\' is not an escape (unknown-escape); recovery keeps the quote", () => {
        expect(conv("'\\''")).toBe("'");
    });

    it('unknown escape character: recovery value keeps the character after the backslash', () => {
        // \z is not an escape: the literal validator reports literal.unknown-escape at it.
        // The converter never throws; its recovery value drops the backslash.
        expect(conv('"\\z"')).toBe('z');
    });

    it('mixed text and escapes', () => {
        expect(conv('"line1\\nline2\\tindented"')).toBe('line1\nline2\tindented');
    });

    it('multiple consecutive escapes', () => {
        expect(conv('"\\n\\n\\n"')).toBe('\n\n\n');
    });
});

// === Suite 3: Unicode escape \u{XXXX} ===

describe('value-converter: \\u{XXXX} unicode escape', () => {
    it('\\u{41} → "A" (1 hex digit, ASCII range)', () => {
        expect(conv('"\\u{41}"')).toBe('A');
    });

    it('\\u{4E2D} → CJK char "中"', () => {
        expect(conv('"\\u{4E2D}"')).toBe('中');
    });

    it('\\u{1F600} → emoji (above BMP, requires fromCodePoint not fromCharCode)', () => {
        // 0x1F600 is U+1F600 GRINNING FACE — outside the Basic Multilingual
        // Plane. Requires String.fromCodePoint (which the converter uses)
        // to encode as a surrogate pair correctly. fromCharCode would clamp
        // to 16 bits and produce the wrong character.
        expect(conv('"\\u{1F600}"')).toBe('\u{1F600}');
    });

    it('\\u{0} → null byte (1-digit edge case)', () => {
        expect(conv('"\\u{0}"').charCodeAt(0)).toBe(0);
    });

    it('\\u{10FFFF} → maximum valid Unicode codepoint', () => {
        expect(conv('"\\u{10FFFF}"')).toBe('\u{10FFFF}');
    });

    it('\\u{110000} → invalid (above max, bad-unicode-escape); recovery keeps literal "u"', () => {
        // Above Unicode max: the literal validator reports literal.bad-unicode-escape.
        // The recovery value keeps the literal `u` character, never a garbage codepoint.
        const out = conv('"\\u{110000}"');
        expect(out.startsWith('u{110000}')).toBe(true);
    });

    it('\\u{D800} → a surrogate is no scalar value (bad-unicode-escape); recovery keeps literal "u"', () => {
        expect(conv('"\\u{D800}"')).toBe('u{D800}');
    });

    it('\\u{0000041} → seven digits are too many (bad-unicode-escape); recovery keeps literal "u"', () => {
        expect(conv('"\\u{0000041}"')).toBe('u{0000041}');
    });

    it('\\u{XYZ} → invalid hex digits, fallback to literal "u"', () => {
        const out = conv('"\\u{XYZ}"');
        expect(out.startsWith('u{XYZ}')).toBe(true);
    });

    it('\\u without { (e.g. \\uABCD) → fallback to literal "u" (Type-C requires braces)', () => {
        // Type-C's syntax for unicode escape is \u{HEX}, NOT \uHEX.
        // The converter only matches the brace form. \uABCD is treated as
        // an unknown escape (returns the next char unchanged).
        const out = conv('"\\uABCD"');
        // Falls into "Standard escapes" path with c1='u' → not in switch,
        // returns 'u'. Then 'A','B','C','D' are appended verbatim.
        expect(out).toBe('uABCD');
    });

    it('\\u{ without closing brace → fallback', () => {
        // Edge case: malformed escape with open brace but no close.
        const out = conv('"\\u{41"');  // literal \u{41 (no close)
        expect(out.includes('u')).toBe(true);
    });

    it('mixed: \\u{41}\\u{42}\\u{43} → "ABC"', () => {
        expect(conv('"\\u{41}\\u{42}\\u{43}"')).toBe('ABC');
    });
});

// === Suite 4: Hex escape \xHH ===

describe('value-converter: \\xHH hex escape (binary literals only)', () => {
    it('\\x41 → "A" in a binary literal', () => {
        expect(conv('"\\x41"', true)).toBe('A');
    });

    it('\\x41 in a string is an unknown escape; recovery keeps "x41"', () => {
        expect(conv('"\\x41"')).toBe('x41');
    });

    it('\\x00 → null byte in a binary literal', () => {
        expect(conv('"\\x00"', true).charCodeAt(0)).toBe(0);
    });

    it('\\xFF → 0xFF byte (highest single-byte value) in a binary literal', () => {
        expect(conv('"\\xFF"', true).charCodeAt(0)).toBe(0xFF);
    });

    it('\\x with non-hex digits (unknown-escape) → recovery keeps literal "x" (then digits passed through)', () => {
        const out = conv('"\\xZZ"', true);
        expect(out.startsWith('x')).toBe(true);
    });

    it('\\x at end of string (no 2 digits available, unknown-escape) → recovery', () => {
        const out = conv('"\\x"', true);
        expect(out).toBe('x');
    });

    it('\\xAB followed by more text', () => {
        // \xAB consumes 2 chars; remaining chars are appended verbatim.
        expect(conv('"\\x41B"', true)).toBe('AB');
    });

    it('multiple \\x escapes', () => {
        expect(conv('"\\x48\\x69"', true)).toBe('Hi');
    });
});

// === Suite 5: Mixed escape types ===

describe('value-converter: mixed escapes', () => {
    it('combines \\n, \\u{XXXX}, \\xHH in one binary literal', () => {
        expect(conv('"a\\nb\\u{41}c\\x42d"', true)).toBe('a\nbAcBd');
    });

    it('escaped backslash followed by an n is two chars (not newline)', () => {
        // \\n decodes as backslash + literal 'n' (the escape was the
        // backslash itself; the 'n' is just a regular char).
        expect(conv('"\\\\n"')).toBe('\\n');
        expect(conv('"\\\\n"').length).toBe(2);
    });

    it('escaped quote inside escape boundaries does not terminate string', () => {
        // The converter trusts the parser's pre-validated input — it never
        // re-checks string termination. An unescaped " mid-string would
        // never reach this function.
        expect(conv('"a\\"b"')).toBe('a"b');
    });
});

// === Suite 6: Edge cases ===

describe('value-converter: edge cases', () => {
    it('trailing backslash before closing quote is preserved as literal', () => {
        // input is "\\" (5 chars: " \ \ "). The converter sees \ at i=1,
        // tries to read i=2 which is the second \, finds another \ at
        // i=3 — wait, that's two backslashes. Let me re-check: the test
        // passes `'"\\\\"'` which is JS source for the 4-char raw value
        // `"\\"` (quote, backslash, backslash, quote). The first backslash
        // escapes the second; result is single backslash.
        expect(conv('"\\\\"')).toBe('\\');
    });

    it('lone backslash inside string body is preserved at end', () => {
        // Edge case in the source: if the trailing-backslash check fires,
        // we get the literal backslash appended. JS source: `'"\\"'` is
        // 3 raw chars `"\"` — but the parser would never hand us this
        // since it would think the closing quote is escaped. Document
        // the function's behavior: it appends the backslash and breaks.
        const raw = '"\\"';  // Three chars: "  \  "
        expect(conv(raw)).toBe('\\');
    });
});

// === Suite 7: Unterminated strings ===

describe('value-converter: unterminated strings', () => {
    it('a string token without its closing quote is unterminated', () => {
        expect(TypeCValueConverter.isUnterminated('"abc')).toBe(true);
        expect(TypeCValueConverter.isUnterminated('"abc\\"')).toBe(true);
        expect(TypeCValueConverter.isUnterminated('"abc"')).toBe(false);
        expect(TypeCValueConverter.isUnterminated('"a\\"b"')).toBe(false);
    });
});

// === Suite 8: Numeric literals with digit separators (2.9.9.1, 2.9.9.3) ===

describe('value-converter: digit separators', () => {
    const setup = setupLanguageServices();
    const valueOf = async (literal: string): Promise<string> => {
        const doc = await setup.parse(`fn main() -> int {\n    let a = ${literal}\n    return 0\n}`);
        const lit = AstUtils.streamAllContents(doc.parseResult.value)
            .filter((n): n is ast.IntegerLiteral | ast.FloatingPointLiteral => ast.isIntegerLiteral(n) || ast.isFloatingPointLiteral(n))
            .head();
        expect(doc.parseResult.lexerErrors).toEqual([]);
        expect(doc.parseResult.parserErrors).toEqual([]);
        return lit?.value ?? '';
    };

    it.each([
        ['1_000_000', '1000000', 1000000n],
        ['0xFF_FF', '0xFFFF', 0xFFFFn],
        ['0b1010_0101', '0b10100101', 0b10100101n],
        ['0o7_7', '0o77', 0o77n],
        ['18_446_744_073_709_551_615u', '18446744073709551615u', 18446744073709551615n],
    ])('integer %s has value %s', async (literal, value, number) => {
        expect(await valueOf(literal)).toBe(value);
        expect(integerLiteralValue(literal)).toBe(number);
    });

    it.each([
        ['1_000.000_1', '1000.0001', 1000.0001],
        ['6.022_140e23', '6.022140e23', 6.022140e23],
        ['1_5f', '15f', 15],
    ])('float %s has value %s', async (literal, value, number) => {
        expect(await valueOf(literal)).toBe(value);
        expect(parseFloat(value)).toBe(number);
    });
});
