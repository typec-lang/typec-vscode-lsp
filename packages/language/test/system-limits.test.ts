import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    return { errors, found: errors.map(d => `${d.range.start.line}:${d.code}`) };
}

function dump(errors: { code?: unknown; message: string; range: { start: { line: number } } }[]): string {
    return JSON.stringify(errors.map(e => [e.code, e.range.start.line, e.message]));
}

const fields = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}: int`).join(', ');
const values = (count: number) => Array.from({ length: count }, (_, i) => `g${i}: ${i}`).join(', ');
const letters = 'ABCDEFGHIJKLMNOPQ'.split('');
const uses = (count: number) => letters.slice(0, count).map(l => `${l.toLowerCase()}: ${l}`).join(', ');

describe('struct.field-limit (Appendix C: 255 fields)', () => {
    test('a struct type, a join and a literal with 255 fields are accepted', async () => {
        const { errors } = await check([
            `type Full = struct { ${fields('g', 255)} }`,
            `type A = struct { ${fields('a', 128)} }`,
            `type B = struct { ${fields('b', 127)} }`,
            'type Joined = A & B',
            `fn main() -> int { let full: Full = { ${values(255)} }  let free = { ${values(255)} }  return full.g254 + free.g0 }`
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });

    test('256 fields in a struct type, a join or a literal are refused', async () => {
        const { errors, found } = await check([
            `type Over = struct { ${fields('g', 256)} }`,
            `type A = struct { ${fields('a', 128)} }`,
            `type B = struct { ${fields('b', 128)} }`,
            'type Joined = A & B',
            `fn main() -> int { let big = { ${values(256)} }  return big.g0 }`
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['0:TCE31007', '3:TCE31007', '4:TCE31007']);
    });
});

describe('generic.parameter-limit (16 type parameters)', () => {
    test('sixteen type parameters are accepted', async () => {
        const { errors } = await check([
            `fn sixteen<${letters.slice(0, 16).join(', ')}>(${uses(15)}, *p: P) -> P = p`,
            `type S<${letters.slice(0, 16).join(', ')}> = struct { ${uses(16)} }`
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });

    test('seventeen are refused on a function, a type, a method, a prototype method and a nested function', async () => {
        const all = letters.join(', ');
        const { errors, found } = await check([
            `fn seventeen<${all}>(${uses(17)}) -> Q = q`,
            `type S<${all}> = struct { ${uses(17)} }`,
            'type Many = class {',
            '    mut fn init() {}',
            `    fn m<${all}>(${uses(17)}) -> Q = q`,
            '}',
            'type Pt = struct { x: int }',
            'prototype Pt {',
            `    fn w<${all}>(${uses(17)}) -> Q = q`,
            '}',
            'fn main() -> int {',
            `    fn inner<${all}>(${uses(17)}) -> Q = q`,
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['0:TCE06011', '1:TCE06011', '4:TCE06011', '8:TCE06011', '11:TCE06011']);
    });
});
