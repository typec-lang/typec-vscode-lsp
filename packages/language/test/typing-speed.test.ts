/**
 * Types are computed once per node in two places that used to compute them again at each
 * level of an operator chain (`a + b + c ...`): the arguments of a call whose overloads are
 * being resolved, and the code typed while a narrowing query runs (the writes of a called
 * function, asked by a field path's narrowing). Each level then typed its left side again,
 * so a chain of n operands took about 2^n steps: 16 operands in the first shape took over
 * 200 s, 18 in the second some 40 s. Typed once per node, each takes well under a second.
 */
import { describe, expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    await clearFileDocuments(setup.services.TypeC);
    const started = performance.now();
    const document = await setup.parseAndValidate(source);
    return {
        errors: (document.diagnostics ?? []).filter(d => d.severity === 1),
        seconds: (performance.now() - started) / 1000,
    };
}

function chain(operands: number): string {
    return '"a" + ' + Array.from({ length: operands }, () => 'pad(a)').join(' + "-" + ');
}

describe('operator chains are typed once per node', () => {
    test('a chain in an argument of an overloaded call', async () => {
        const { errors, seconds } = await check([
            'fn show(s: string) -> int = 1',
            'fn show(i: int) -> int = 2',
            'fn pad(u: uint) -> string = "x"',
            'fn f(a: uint) -> int {',
            `    return show(${chain(16)})`,
            '}',
            'fn main() -> int = f(1u)',
        ].join('\n'));
        expect(errors).toEqual([]);
        expect(seconds).toBeLessThan(5);
    });

    test('a chain in a function whose writes a field path narrowing asks about', async () => {
        const { errors, seconds } = await check([
            'type Box = class {',
            '    let name: string?',
            '    mut fn init() { }',
            '}',
            'fn pad(u: uint) -> string = "x"',
            `fn label(a: uint) -> string = ${chain(18)}`,
            'fn f(b: Box) -> uint {',
            '    let total = 0u',
            '    let i = 0u',
            '    while i < 3u {',
            '        if b.name != null {',
            '            let s = label(i)',
            '            total = total + b.name.length() + s.length()',
            '        }',
            '        i = i + 1u',
            '    }',
            '    return total',
            '}',
            'fn main() -> int = f(new Box()) as int',
        ].join('\n'));
        expect(errors).toEqual([]);
        expect(seconds).toBeLessThan(5);
    });
});
