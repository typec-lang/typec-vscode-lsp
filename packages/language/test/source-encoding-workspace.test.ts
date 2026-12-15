import { describe, expect, test } from 'vitest';
import { validateWorkspace } from './workspace-test-utils.js';

/**
 * Source encoding (spec B.1, lex.invalid-utf8) on files the workspace reads
 * from disk. Positions are 0-based, as the language server reports them.
 */

const ERROR = 1;

const bytes = (...parts: (string | number[])[]): Uint8Array =>
    Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'utf-8') : Buffer.from(p)));

describe('B.1 source encoding: lex.invalid-utf8', () => {
    test('a comment holding an invalid byte is one TCE400 where the byte is and nothing else', async () => {
        const d = await validateWorkspace({ 'src/bad.tc': bytes([0x2F, 0x2F, 0x20, 0xFF]) });
        expect(d.map(({ message: _m, ...rest }) => rest)).toEqual([
            { path: 'src/bad.tc', code: 'TCE400', severity: ERROR, line: 0, character: 3, endLine: 0, endCharacter: 3 },
        ]);
    });

    test('an invalid byte deep in a file with other errors still reports only TCE400', async () => {
        const d = await validateWorkspace({
            'src/bad.tc': bytes('fn f() -> int {\n    let s = "', [0xC3, 0x28], '"\n    return undefinedName\n'),
        });
        expect(d.map(x => [x.path, x.code, x.line, x.character, x.endLine, x.endCharacter])).toEqual([
            ['src/bad.tc', 'TCE400', 1, 13, 1, 13],
        ]);
    });

    test('control: a leading byte-order mark with valid content is clean', async () => {
        const d = await validateWorkspace({
            'src/good.tc': bytes([0xEF, 0xBB, 0xBF], '// café\nfn f() -> int = 1\n'),
        });
        expect(d).toEqual([]);
    });
});
