import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import { validateWorkspace } from './workspace-test-utils.js';

/**
 * Spec B.1: a leading UTF-8 byte-order mark is allowed and ignored. A file read from
 * disk has it dropped by the strict decoder, as editors drop it from the buffers they
 * send, so both paths report the same columns. Text that still carries one (an
 * in-memory document) is lexed with the mark read as one space: it never reaches the
 * parser and every offset after it is unchanged.
 */

const BOM = '﻿';
// One error, TCE305 on `x` at line 1, characters 4-5.
const SOURCE = 'fn f() -> int = 1\nlet x: int = 2\n';

const setup = setupLanguageServices();

async function diagnosticsOf(text: string) {
    const document = await setup.parseAndValidate(text);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    return {
        lexerErrors: document.parseResult.lexerErrors.length,
        parserErrors: document.parseResult.parserErrors.length,
        diagnostics: (document.diagnostics ?? []).map(d => ({ code: d.code, severity: d.severity, range: d.range })),
    };
}

describe('B.1 leading byte-order mark', () => {
    test('a leading BOM leaves every diagnostic range unchanged', async () => {
        const without = await diagnosticsOf(SOURCE);
        const withBom = await diagnosticsOf(BOM + SOURCE);
        expect(without.diagnostics).toEqual([
            { code: 'TCE305', severity: 1, range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } } },
        ]);
        expect(withBom).toEqual(without);
    });

    test('the BOM is not a token: the first declaration starts right after it', async () => {
        const document = await setup.parse(BOM + 'fn f() -> int = 1\n');
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const firstLeaf = document.parseResult.value.$cstNode!.root.content[0];
        expect(firstLeaf.offset).toBe(1);
    });

    test('a file read from disk with a BOM reports the same ranges as one without', async () => {
        const without = await validateWorkspace({ 'src/a.tc': SOURCE });
        const withBom = await validateWorkspace({ 'src/a.tc': Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(SOURCE, 'utf-8')]) });
        expect(without.map(d => [d.code, d.line, d.character, d.endLine, d.endCharacter])).toEqual([['TCE305', 1, 4, 1, 5]]);
        expect(withBom).toEqual(without);
    });

    test('a first-line error in a file read from disk does not count the BOM as a column', async () => {
        const firstLine = 'let x: int = 2\n';
        const without = await validateWorkspace({ 'src/a.tc': firstLine });
        const withBom = await validateWorkspace({ 'src/a.tc': Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(firstLine, 'utf-8')]) });
        expect(without.map(d => [d.code, d.line, d.character, d.endLine, d.endCharacter])).toEqual([['TCE305', 0, 4, 0, 5]]);
        expect(withBom).toEqual(without);
    });
});
