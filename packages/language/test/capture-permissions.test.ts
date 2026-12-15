import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function errors(source: string) {
    const doc = await setup.parseAndValidate(source);
    return (doc.diagnostics ?? []).filter(d => d.severity === 1)
        .map(d => [d.range.start.line + 1, d.code] as const)
        .sort(([a], [b]) => a - b);
}

describe('closure writes and their legal controls', () => {
    // Check every unannotated line too. These programs also exercise permitted operations
    // adjacent to invalid closures, including uses of the same declarations.
    for (const group of ['const', 'const-flow']) {
        const dir = path.join(__dirname, 'test-cases/tc-inline', group, 'incorrect');
        for (const file of readdirSync(dir).filter(name => /^captured-.*\.tc$/.test(name))) {
            test(file, async () => {
                const source = readFileSync(path.join(dir, file), 'utf8');
                const expected = source.split('\n').flatMap((line, i) =>
                    line.includes('/// @Error(TCE481)') ? [[i + 2, 'TCE481']] : []);
                expect(await errors(source)).toEqual(expected);
            });
        }
    }
});

describe('concrete generic permissions', () => {
    const cls = 'type Utility = class { static fn pass<T>(x: T) -> T = x }';
    const ns = 'namespace Helpers { fn pass<T>(x: T) -> T = x }';
    const point = 'type P = struct { n: int }';

    test('scalar static calls and contextual namespace function values copy no references', async () => {
        expect(await errors([cls, ns,
            'fn apply(f: fn(int) -> int) -> int = f(2)',
            'fn use() -> int = Utility.pass<int>(4) + apply(Helpers.pass)'
        ].join('\n'))).toEqual([]);
    });

    test('a scalar copy cannot hide a static reference copy', async () => {
        expect(await errors([point, cls,
            'fn use() -> int { let p: P = { n: 1 } return Utility.pass<P>(p).n + Utility.pass<int>(4) }'
        ].join('\n'))).toEqual([[2, 'TCE30019']]);
    });

    test('namespace function values preserve the concrete reference obligation', async () => {
        expect(await errors([point, ns,
            'fn use() -> int { let identity = Helpers.pass<P> let p: P = { n: 1 } return identity(p).n }'
        ].join('\n'))).toEqual([[2, 'TCE30019']]);
    });
});
