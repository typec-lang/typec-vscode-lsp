/**
 * Inline Test Annotation Parser Tests (Round D-11)
 *
 * Covers `parseTestAnnotations` from `test/inline-test-annotations.ts`
 * — the parser for `///`-prefixed test annotations embedded in `.tc`
 * files. The annotation system is the load-bearing infrastructure for
 * the inline-annotations.test.ts and tc-inline-tests.test.ts E2E
 * suites; if the parser misclassifies an annotation, the E2E results
 * silently lie.
 *
 * Annotation grammars under test:
 *   /// @Error[(code)][range]: message
 *   /// @Warning[(code)][range]: message
 *   /// @Info[(code)][range]: message
 *   /// @Type[(substring)][range]: expectedType
 *   /// @NoError[range]
 *
 * Range spec formats (parsed transparently as part of annotation line):
 *   [start:end]          — character range on the line AFTER the annotation
 *   [line:start:end]     — absolute line + char range
 *   [+N:start:end]       — N lines after annotation, char range
 *
 * `parseAnnotationLine` and `parseRangeSpec` are not exported but
 * exercised through `parseTestAnnotations(content)`.
 */

import { describe, it, expect } from 'vitest';
import { parseTestAnnotations } from './inline-test-annotations.js';
import type { TestAnnotation, DiagnosticAnnotation, TypeAnnotation } from './inline-test-annotations.js';

// === Helpers ===

function parse(content: string): TestAnnotation[] {
    return parseTestAnnotations(content).annotations;
}

// === Suite 1: Non-annotation lines ===

describe('parseTestAnnotations: non-annotations are ignored', () => {
    it('empty content → no annotations', () => {
        expect(parse('')).toEqual([]);
    });

    it('plain code (no comments) → no annotations', () => {
        const code = 'fn main() -> uint {\n    return 0\n}\n';
        expect(parse(code)).toEqual([]);
    });

    it('regular `//` comments are NOT annotations (must be `///`)', () => {
        // The convention is that `//` is a normal comment, `///` is a doc/
        // annotation comment. Locks-in this distinction.
        const code = '// @Error: this is just a regular comment\nfn main() {}';
        expect(parse(code)).toEqual([]);
    });

    it('`///` lines without recognized prefix → no annotation', () => {
        const code = '/// just a doc comment, no @prefix';
        expect(parse(code)).toEqual([]);
    });

    it('whitespace before `///` is OK (trim is applied)', () => {
        const code = '   /// @NoError\nfn main() {}';
        expect(parse(code).length).toBe(1);
    });
});

// === Suite 2: @Error annotation ===

describe('parseTestAnnotations: @Error', () => {
    it('basic: `/// @Error: msg` produces one error annotation with severity 1', () => {
        const a = parse('/// @Error: Type mismatch\nlet x: int = "x"')[0] as DiagnosticAnnotation;
        expect(a.type).toBe('error');
        expect(a.message).toBe('Type mismatch');
        expect(a.severity).toBe(1);  // DiagnosticSeverity.Error
        expect(a.code).toBeUndefined();
        expect(a.line).toBe(0);          // line WHERE annotation lives
        expect(a.targetLine).toBe(1);    // line being checked (next line)
    });

    it('with code: `/// @Error(TCE021): msg`', () => {
        const a = parse('/// @Error(TCE021): bad call\ncode')[0] as DiagnosticAnnotation;
        expect(a.code).toBe('TCE021');
        expect(a.message).toBe('bad call');
    });

    it('bare: `/// @Error(TCE021)` checks the code only (the compiler corpus form)', () => {
        const a = parse('/// @Error(TCE021)\ncode')[0] as DiagnosticAnnotation;
        expect(a.type).toBe('error');
        expect(a.code).toBe('TCE021');
        expect(a.message).toBe('');
        expect(a.targetLine).toBe(1);
    });

    it('bare with a range: `/// @Warning(TCW04800)[4:5]`', () => {
        const a = parse('/// @Warning(TCW04800)[4:5]\ncode')[0] as DiagnosticAnnotation;
        expect(a.type).toBe('warning');
        expect(a.code).toBe('TCW04800');
        expect(a.range?.start.character).toBe(4);
    });

    it('an unreadable annotation fails loudly', () => {
        expect(() => parse('/// @Errpr(TCE105): typo\ncode')).toThrow(/Unreadable test annotation at line 1/);
        expect(() => parse('/// @type(x): int\ncode')).toThrow(/Unreadable test annotation/);
        expect(() => parse('/// @Error(Variable type mismatch): message\ncode')).toThrow(/Unreadable test annotation/);
    });

    it('targetLine is annotationLine + 1 by default', () => {
        const code = 'line0\n/// @Error: msg\nline2';
        const [a] = parse(code) as DiagnosticAnnotation[];
        expect(a.line).toBe(1);
        expect(a.targetLine).toBe(2);
    });

    it('whitespace inside message is preserved (only outer trim)', () => {
        const a = parse('/// @Error:    Type   mismatch   \ncode')[0] as DiagnosticAnnotation;
        expect(a.message).toBe('Type   mismatch');  // outer trim only
    });

    it('multiple errors in one file produce multiple annotations', () => {
        const code = [
            '/// @Error: first',
            'line1',
            '',
            '/// @Error: second',
            'line4',
        ].join('\n');
        const all = parse(code) as DiagnosticAnnotation[];
        expect(all.length).toBe(2);
        expect(all[0].message).toBe('first');
        expect(all[1].message).toBe('second');
    });
});

// === Suite 3: @Warning and @Info ===

describe('parseTestAnnotations: @Warning, @Info', () => {
    it('@Warning produces severity 2', () => {
        const a = parse('/// @Warning: deprecated\ncode')[0] as DiagnosticAnnotation;
        expect(a.type).toBe('warning');
        expect(a.severity).toBe(2);
    });

    it('@Info produces severity 3', () => {
        const a = parse('/// @Info: hint\ncode')[0] as DiagnosticAnnotation;
        expect(a.type).toBe('info');
        expect(a.severity).toBe(3);
    });

    it('@Warning supports code and message like @Error', () => {
        const a = parse('/// @Warning(TCW001): unused var\ncode')[0] as DiagnosticAnnotation;
        expect(a.code).toBe('TCW001');
        expect(a.message).toBe('unused var');
    });
});

// === Suite 4: @Type annotation ===

describe('parseTestAnnotations: @Type', () => {
    it('basic: `/// @Type: uint`', () => {
        const a = parse('/// @Type: uint\nlet x = 1')[0] as TypeAnnotation;
        expect(a.type).toBe('type');
        expect(a.expectedType).toBe('uint');
        expect(a.substring).toBeUndefined();
    });

    it('with substring: `/// @Type(x): uint` matches a specific substring', () => {
        const a = parse('/// @Type(x): uint\nlet x = 1, y = "s"')[0] as TypeAnnotation;
        expect(a.substring).toBe('x');
        expect(a.expectedType).toBe('uint');
    });

    it('expected type strings preserve internal whitespace and brackets', () => {
        // @Type values can be composite types like `Array<uint>` or `int[]`.
        // Locks-in that the parser doesn't break on these.
        const a = parse('/// @Type: Array<uint>\nlet a = [1, 2]')[0] as TypeAnnotation;
        expect(a.expectedType).toBe('Array<uint>');
    });
});

// === Suite 5: @NoError annotation ===

describe('parseTestAnnotations: @NoError', () => {
    it('bare `/// @NoError` (no message, no parens, no colon)', () => {
        const a = parse('/// @NoError\nlet x = 1')[0];
        expect(a.type).toBe('no-error');
        expect(a.line).toBe(0);
        expect(a.targetLine).toBe(1);
    });

    it('@NoError with range: `/// @NoError[5:10]`', () => {
        const a = parse('/// @NoError[5:10]\nlet x = 1')[0];
        expect(a.range).toBeDefined();
        expect(a.range?.start.line).toBe(1);  // next line after annotation
        expect(a.range?.start.character).toBe(5);
        expect(a.range?.end.character).toBe(10);
    });

    it('@NoError followed by colon is NOT a no-error: it is refused loudly', () => {
        // This locks-in the grammar boundary: @NoError must NOT have a colon.
        // If a regression made the regex permissive, real `@NoError: foo`
        // text would silently parse as a no-error annotation.
        expect(() => parse('/// @NoError: this is not valid\ncode')).toThrow(/Unreadable test annotation/);
    });
});

// === Suite 6: Range specifications — three formats ===

describe('parseTestAnnotations: range specifications', () => {
    it('format [start:end] = next-line range', () => {
        const a = parse('/// @Error[5:10]: msg\nlet x = 1')[0];
        expect(a.range?.start.line).toBe(1);     // annotationLine + 1
        expect(a.range?.start.character).toBe(5);
        expect(a.range?.end.line).toBe(1);
        expect(a.range?.end.character).toBe(10);
    });

    it('format [line:start:end] = absolute line', () => {
        const a = parse('/// @Error[3:5:10]: msg\ncode\ncode\ncode')[0];
        expect(a.range?.start.line).toBe(3);     // absolute
        expect(a.range?.start.character).toBe(5);
        expect(a.range?.end.character).toBe(10);
    });

    it('format [+N:start:end] = relative line', () => {
        // Annotation at line 0, +2 means line 2.
        const a = parse('/// @Error[+2:5:10]: msg\ncode\ncode')[0];
        expect(a.range?.start.line).toBe(2);     // 0 + 2
        expect(a.range?.start.character).toBe(5);
    });

    it('malformed range `[5:10:15:20]` (4-part) is rejected — annotation has no range', () => {
        const a = parse('/// @Error[5:10:15:20]: msg\ncode')[0] as DiagnosticAnnotation;
        // The annotation matches but parseRangeSpec returns undefined → range stripped
        // Actually, looking at the regex: it doesn't accept 4-part. But the outer
        // @Error regex captures `[5:10:15:20]` then parseRangeSpec returns undefined.
        // So the annotation exists but range is undefined.
        expect(a).toBeDefined();
        expect(a.range).toBeUndefined();
    });

    it('range spec [+0:5:10] equals current annotation line', () => {
        // Edge case: +0 means same line as annotation. Locks-in offset math.
        const a = parse('/// @Error[+0:5:10]: msg\ncode')[0];
        expect(a.range?.start.line).toBe(0);
    });

    it('NoError range follows the same three formats', () => {
        const a = parse('/// @NoError[3:5:10]\ncode')[0];
        expect(a.range?.start.line).toBe(3);
    });
});

// === Suite 7: Mixed annotations and edge interactions ===

describe('parseTestAnnotations: mixed', () => {
    it('error + type + no-error in same file produce three annotations in order', () => {
        const code = [
            '/// @Error: e',
            'line1',
            '/// @Type: int',
            'line3',
            '/// @NoError',
            'line5',
        ].join('\n');
        const all = parse(code);
        expect(all.length).toBe(3);
        expect(all[0].type).toBe('error');
        expect(all[1].type).toBe('type');
        expect(all[2].type).toBe('no-error');
    });

    it('Annotation lines do not consume subsequent annotation lines', () => {
        // Two annotations on adjacent lines should both parse — neither
        // serves as the "target line" of the other.
        const code = '/// @Error: a\n/// @Error: b\ncode';
        const all = parse(code) as DiagnosticAnnotation[];
        expect(all.length).toBe(2);
        expect(all[0].message).toBe('a');
        expect(all[1].message).toBe('b');
        // Both target the line AFTER themselves (which for the first is line
        // 1 = the second @Error annotation, but that's fine — the pairing
        // happens at validation time, not parse time).
    });

    it('Source line is preserved verbatim for each annotation', () => {
        // Locks-in: the original line text is captured in `sourceLine`,
        // useful for diagnostic output. A regression that strips/normalizes
        // would silently break debug output.
        const sourceLine = '   /// @Error: with leading whitespace';
        const a = parse(`${sourceLine}\ncode`)[0];
        expect(a.sourceLine).toBe(sourceLine);
    });

    it('parseTestAnnotations returns content/lines/annotations triple', () => {
        // The return shape is ParsedTestFile { content, lines, annotations }.
        // Lock-in the public-API shape so consumers (tc-inline-tests.test.ts)
        // can keep depending on it.
        const result = parseTestAnnotations('a\n/// @NoError\nb');
        expect(result.content).toBe('a\n/// @NoError\nb');
        expect(result.lines.length).toBe(3);
        expect(result.annotations.length).toBe(1);
    });
});
