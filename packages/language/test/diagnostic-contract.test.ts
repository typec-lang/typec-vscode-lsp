import { describe, expect, test } from 'vitest';
import type { Diagnostic } from 'vscode-languageserver-types';
import { parseTestAnnotations, validateAllAnnotations } from './inline-test-annotations.js';

const source = '/// @Error(TCE006)[4:9]: Variable type mismatch\nlet value = 1';
const diagnostic: Diagnostic = {
    severity: 1, code: 'TCE006', message: 'Variable type mismatch: expected bool',
    range: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } }
};
function check(diagnostics: Diagnostic[], text = source, exact = true) {
    return validateAllAnnotations(parseTestAnnotations(text), diagnostics, () => undefined, exact);
}

describe('exact diagnostic contracts', () => {
    test('accepts the complete matching contract', () => {
        expect(check([diagnostic]).failed).toBe(0);
    });
    test.each([
        { severity: 2 }, { severity: undefined }, { code: 'TCE007' },
        { message: 'Another rule sharing TCE006' },
        { range: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } } },
        { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 10 } } },
        { range: { start: { line: 1, character: 4 }, end: { line: 2, character: 9 } } }
    ] satisfies Partial<Diagnostic>[])('rejects altered emitted contract %j', alteration => {
        expect(check([{ ...diagnostic, ...alteration }]).failed).toBeGreaterThan(0);
    });
    test('rejects extra parser errors and duplicate emissions', () => {
        expect(check([diagnostic, { ...diagnostic, code: undefined, message: 'Unexpected token' }]).failed).toBe(1);
        expect(check([diagnostic, diagnostic]).failed).toBe(1);
    });
    test('requires one diagnostic per expectation', () => {
        const text = '/// @Error(TCE006)[2:4:9]: Variable type mismatch\n' + source;
        expect(check([{ ...diagnostic, range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } } }], text).failed).toBe(1);
    });
    test('requires explicit ranges and detects absent emissions', () => {
        expect(check([diagnostic], source.replace('[4:9]', '')).failed).toBeGreaterThan(0);
        expect(check([]).failed).toBe(1);
    });
    test('checks warnings and info and rejects unannotated diagnostics', () => {
        expect(check([{ ...diagnostic, severity: 2 }], source.replace('@Error', '@Warning')).failed).toBe(0);
        expect(check([{ ...diagnostic, severity: 3 }], source.replace('@Error', '@Info')).failed).toBe(0);
        expect(check([diagnostic], 'let value = 1').failed).toBe(1);
        expect(check([], 'let value = 1').failed).toBe(0);
    });
    test('preserves legacy overlapping ranges and unmatched diagnostics', () => {
        expect(check([{ ...diagnostic, range: { start: { line: 1, character: 3 }, end: { line: 1, character: 10 } } }, diagnostic], source, false).failed).toBe(0);
    });
});

// Exercise the same strict path through the actual language service and runner.
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

test('language service diagnostics retain exact severity and source range', async () => {
    const setup = setupLanguageServices();
    const text = "/// @Error(TCE305)[4:9]: Global variable 'value' must be declared as const\nlet value: int = 1";
    const document = await setup.parseAndValidate(text);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    const result = await runInlineTestOnSource(text, document, undefined, { exactDiagnostics: true });
    expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics)).toEqual([]);
});

import { readFileSync } from 'node:fs';
import { ErrorCode } from '../src/codes/errors.js';

const permissionCrosswalk = JSON.parse(readFileSync(new URL('../../../docs/conformance/diagnostic-crosswalk.json', import.meta.url), 'utf8')).permissionRefresh;

describe('permission diagnostic migration contracts', () => {
    test('new mappings have distinct allocated codes and never reuse retired identities', () => {
        const values = Object.values(ErrorCode);
        for (const mapping of permissionCrosswalk.newMappings) {
            expect(ErrorCode[mapping.symbol as keyof typeof ErrorCode]).toBe(mapping.implementationCode);
            expect(values.filter(code => code === mapping.implementationCode)).toHaveLength(1);
            expect(permissionCrosswalk.reservedSpecCodes).not.toContain(mapping.specCode);
        }
        expect(permissionCrosswalk.reservedLegacySymbols.map((symbol: keyof typeof ErrorCode) => ErrorCode[symbol]))
            .toEqual(['TCE197', 'TCE198', 'TCE199', 'TCE302']);
    });

    // These are matcher controls, not claims that future effect checks already emit.
    test.each(permissionCrosswalk.diagnosticContexts as { id: string; implementationCode: string; provenance: string[] }[])
    ('exact controls distinguish $id and every required provenance link', context => {
        const message = `${context.id}: ${context.provenance.join(' -> ')}`;
        const text = `/// @Error(${context.implementationCode})[4:9]: ${message}\nlet value = 1`;
        const emitted = { ...diagnostic, code: context.implementationCode, message };
        expect(check([emitted], text).failed).toBe(0);
        for (const link of context.provenance) {
            expect(check([{ ...emitted, message: message.replace(link, 'wrong origin') }], text).failed).toBeGreaterThan(0);
        }
        expect(check([{ ...emitted, message: `other permission rule: ${context.provenance.join(' -> ')}` }], text).failed).toBeGreaterThan(0);
    });

    test.each([
        {
            name: 'binding escape',
            source: 'type Point = struct { x: int }\nfn sample() -> void {\n    let const p: Point = { x: 1 }\n    let q: Point = p\n}',
            code: 'TCE195', token: 'p', line: 3,
            message: "to variable 'q' of type", origin: "'p' is declared 'let const'"
        },
        {
            // given by the analysis of permissions, at the compiler's position of a member (its '.')
            name: 'protected input write',
            source: 'type Point = struct { x: int }\nfn sample(p: Point) -> void {\n    p.x = 2\n}',
            code: 'TCE481', token: '.', line: 2,
            message: "cannot write through parameter 'p'", origin: "it is not marked 'mut'"
        }
    ])('real source retains $name location and provenance', async ({ source, code, token, line, message, origin }) => {
        const setup = setupLanguageServices();
        const doc = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([doc], { validation: true });
        const errors = (doc.diagnostics ?? []).filter(d => d.severity === 1);
        expect(errors).toHaveLength(1);
        const start = source.split('\n')[line].lastIndexOf(token);
        expect(errors[0]).toMatchObject({ code, severity: 1, range: {
            start: { line, character: start }, end: { line, character: start + token.length }
        } });
        expect(errors[0].message).toContain(message);
        expect(errors[0].message).toContain(origin);
    });

    test('nearest legal source permits explicit const aliases and mutable-input writes', async () => {
        const setup = setupLanguageServices();
        const source = 'type Point = struct { x: int }\nfn sample(mut p: Point) -> int {\n    p.x = 2\n    let const q = p\n    return q.x\n}';
        const doc = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([doc], { validation: true });
        expect(doc.parseResult.parserErrors).toEqual([]);
        expect((doc.diagnostics ?? []).filter(d => d.severity === 1)).toEqual([]);
    });
});
