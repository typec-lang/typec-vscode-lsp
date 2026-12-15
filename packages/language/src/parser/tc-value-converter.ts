import { DefaultValueConverter, GrammarAST, type CstNode, type ValueType } from 'langium';

/** Terminals whose image is a numeric literal; their value drops the `_` digit separators. */
const NUMERIC_TERMINALS = new Set([
    'FLOAT_LITERAL', 'DOUBLE_LITERAL', 'HEXADECIMAL_INT_LITERAL',
    'BINARY_INT_LITERAL', 'OCTAL_INT_LITERAL', 'DECIMAL_INT_LITERAL',
]);

/**
 * Custom value converter for Type-C that extends Langium's default converter with the
 * escapes of 2.9.9.4 and 2.9.9.5 and with digit separators in numeric literals.
 *
 * The converter never reports anything: malformed literals are diagnosed by the literal
 * validator, and the values produced here for them are only recovery values.
 */
export class TypeCValueConverter extends DefaultValueConverter {

    protected override runConverter(rule: GrammarAST.AbstractRule, input: string, cstNode: CstNode): ValueType {
        const name = rule.name.toUpperCase();
        switch (name) {
            case 'STRING':
                return TypeCValueConverter.convertString(TypeCValueConverter.closeString(input));
            case 'BINARY_STRING':
                // Strip the `b` prefix, then process like a string that also takes `\xNN`
                return TypeCValueConverter.convertString(TypeCValueConverter.closeString(input.substring(1)), true);
            default:
                if (NUMERIC_TERMINALS.has(name)) return input.replace(/_/g, '');
                return super.runConverter(rule, input, cstNode);
        }
    }

    /**
     * Whether a string token (starting at its opening quote) ends without a closing quote:
     * the lexer stops an unterminated string at the end of its line.
     */
    static isUnterminated(input: string): boolean {
        for (let i = 1; i < input.length; i++) {
            const c = input.charAt(i);
            if (c === '\\') { i++; continue; }
            if (c === '"') return i !== input.length - 1;
        }
        return true;
    }

    /** An unterminated string token, given the closing quote it lacks. */
    private static closeString(input: string): string {
        return TypeCValueConverter.isUnterminated(input) ? input + '"' : input;
    }

    /**
     * Convert a string literal by stripping quotes and processing its escape sequences:
     * `\"`, `\\`, `\n`, `\r`, `\t` and `\u{X…}`, plus `\xNN` when `binary` (a `b"…"` literal).
     * Anything else after a backslash is an error reported by the literal validator; the
     * recovery value keeps the character after the backslash, and a malformed `\u{…}` or
     * `\x` keeps its letter.
     */
    static convertString(input: string, binary = false): string {
        let result = '';
        // Strip surrounding quotes (first and last character)
        for (let i = 1; i < input.length - 1; i++) {
            const c = input.charAt(i);
            if (c === '\\') {
                i++;
                if (i >= input.length - 1) {
                    // Trailing backslash before closing quote — keep it
                    result += '\\';
                    break;
                }
                const c1 = input.charAt(i);
                if (c1 === 'u' && input.charAt(i + 1) === '{') {
                    // Unicode escape: \u{XXXX} (1-6 hex digits naming a scalar value)
                    const closeBrace = input.indexOf('}', i + 2);
                    if (closeBrace === -1 || closeBrace >= input.length - 1) {
                        // Malformed: no closing brace, keep literal
                        result += c1;
                    } else {
                        const hexStr = input.substring(i + 2, closeBrace);
                        const codePoint = parseInt(hexStr, 16);
                        if (/^[0-9a-fA-F]{1,6}$/.test(hexStr) && isUnicodeScalar(codePoint)) {
                            result += String.fromCodePoint(codePoint);
                            i = closeBrace; // skip past the closing brace
                        } else {
                            // Invalid codepoint, keep literal
                            result += c1;
                        }
                    }
                } else if (c1 === 'x' && binary) {
                    // Hex escape: \xHH (exactly 2 hex digits), binary literals only
                    const hexStr = input.substring(i + 1, i + 3);
                    if (i + 2 < input.length - 1 && /^[0-9a-fA-F]{2}$/.test(hexStr)) {
                        result += String.fromCharCode(parseInt(hexStr, 16));
                        i += 2; // skip past the two hex digits
                    } else {
                        result += c1;
                    }
                } else {
                    // Standard escape sequences
                    result += TypeCValueConverter.convertEscapeCharacter(c1);
                }
            } else {
                result += c;
            }
        }
        return result;
    }

    private static convertEscapeCharacter(char: string): string {
        switch (char) {
            case 'n': return '\n';
            case 'r': return '\r';
            case 't': return '\t';
            case '\\': return '\\';
            case '"': return '"';
            default: return char;
        }
    }
}

/** A Unicode scalar value: at most 10FFFF and not a surrogate (D800 to DFFF). */
export function isUnicodeScalar(codePoint: number): boolean {
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF &&
        !(codePoint >= 0xD800 && codePoint <= 0xDFFF);
}
