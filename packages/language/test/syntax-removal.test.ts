import { describe, expect, test } from 'vitest';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

const setup = setupLanguageServices();
async function validate(source: string) {
    const document = await setup.parseAndValidate(source);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    return document;
}

/**
 * Every diagnostic is one of the parser's errors, which carry syntax.invalid-source (TCE421):
 * no checker crashed on, or re-reported, a recovered node.
 */
function expectOnlyParserErrors(document: Awaited<ReturnType<typeof validate>>) {
    const diagnostics = document.diagnostics ?? [];
    const dump = JSON.stringify(diagnostics.map(d => ({ code: d.code, message: d.message })));
    expect(diagnostics.filter(d => d.message.startsWith('An error occurred during validation')), dump).toEqual([]);
    const parserMessages = new Set(document.parseResult.parserErrors.map(e => e.message));
    expect(diagnostics.filter(d => d.code !== 'TCE421' || !parserMessages.has(d.message)), dump).toEqual([]);
}

describe('removed syntax', () => {
    test.each([
        ['forced cast', 'fn f(x: int) { let _y = x as§! int }'],
        ['object update', 'fn f() { let x = {a: 1} let _y = x.§{a: 2} }'],
        ['numeric update', 'fn f() { let num = 42 let _invalid = num.§{value: 100} }'],
        ['array length update', 'fn f() { let arr = [1, 2, 3] let _invalid = arr.§{length: 5} }'],
        ['string length update', 'fn f() { let str = "hello" let _invalid = str.§{length: 10} }'],
        ['nullable object update', 'fn f(x: {a: int}?) { let _y = x?.§{a: 2} }']
    ])('rejects %s at the removed token', async (_name, marked) => {
        const offset = marked.indexOf('§');
        const source = marked.replace('§', '');
        const document = await validate(source);
        expect(document.parseResult.parserErrors.some(error => error.token.startOffset === offset),
            JSON.stringify(document.parseResult.parserErrors.map(e => ({ message: e.message, offset: e.token.startOffset })))).toBe(true);
        expectOnlyParserErrors(document);
    });

    test.each([
        ['a plain local', 'fn f() -> int {\n    let n = 1\n    n := 2\n    return n\n}'],
        ['a let const local', 'fn f() -> int {\n    let const n = 1\n    n := 2\n    return n\n}'],
        ['a field', 'type P = struct { x: int }\nfn f(mut p: P) -> int {\n    let q = p\n    q.x := 2\n    return q.x\n}']
    ])('rejects `:=` on %s at the `:=`, with the form to use (2.9.24.1)', async (_name, source) => {
        const document = await validate(source);
        const at = source.indexOf(':=');
        const line = source.slice(0, at).split('\n').length - 1;
        const character = at - source.lastIndexOf('\n', at) - 1;
        expect((document.diagnostics ?? []).map(d => ({ code: d.code, message: d.message, start: d.range.start }))).toEqual([{
            code: 'TCE421', message: "':=' is not valid syntax; use '=' with an assignable binding.", start: { line, character }
        }]);
    });

    test('reports only the parser error for a member access with no member name', async () => {
        const document = await validate('fn f() { let x = {a: 1} let _y = x. }');
        expect(document.parseResult.parserErrors.length).toBeGreaterThan(0);
        expectOnlyParserErrors(document);
    });

    test('reports only the parser error for an optional chain with no member name', async () => {
        const document = await validate('fn f(x: {a: int}?) { let _y = x?. }');
        expect(document.parseResult.parserErrors.length).toBeGreaterThan(0);
        expectOnlyParserErrors(document);
    });

    test('retains checked cast plus unwrap and custom NOT with a non-bool result', async () => {
        const document = await validate(`
            type Mode = "read" | "write"
            fn requireMode(s: string) -> Mode = (s as? Mode)!
            type Flag = class { mut fn init() {} fn !() -> int = 7 }
            fn custom() -> int = !new Flag()
            fn constrained<T || !T -> int>(x: T) -> int = !x
            fn logical(a: bool, b: bool) -> bool = a && b || !a
            fn bits(a: int, b: int) -> int = a & b | a ^ b
        `);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(document.diagnostics?.filter(d => d.severity === 1)).toEqual([]);
    });
});

const arrayTypes = `
type Animal = struct { name: string }
type Dog = struct { name: string, breed: string }
type Small = struct { a: int }
type Big = struct { a: int, b: int }
type Dogs = Dog[]
type DogAlias = Dogs
type Animals = Animal[]
type AnimalAlias = Animals
`;

describe('array casts retain invariant storage', () => {
    test.each([
        ['Dog[]', 'Animal[]', 'as'],
        ['Animal[]', 'Dog[]', 'as?'],
        ['Big[]', 'Small[]', 'as?'],
        ['DogAlias', 'AnimalAlias', 'as'],
        ['DogAlias?', 'AnimalAlias?', 'as?'],
        ['Dog[][]', 'Animal[][]', 'as?'],
        ['byte[]', 'int[]', 'as']
    ])('rejects %s %s through %s with exact diagnostics', async (from, to, operator) => {
        const line = `let _result = source ${operator} ${to}`;
        const start = line.lastIndexOf(to);
        const source = `${arrayTypes}\nfn f(mut source: ${from}) {\n/// @Error(TCE160)[${start}:${start + to.length}]: Array casts require identical element types\n${line}\n}`;
        const document = await validate(source);
        expect(document.parseResult.parserErrors).toEqual([]);
        const result = await runInlineTestOnSource(source, document, undefined, { exactDiagnostics: true });
        expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics)).toEqual([]);
    });

    test.each(['Dog[]', 'DogAlias', 'Dog[][]', 'DogAlias?'])('permits identical %s views', async type => {
        const document = await validate(`${arrayTypes}\nfn f(mut source: ${type}) { let _result = source as ${type} }`);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(document.diagnostics).toEqual([]);
    });

    test.each([
        ['<T: Big>', 'T[]', 'Small[]', 'as?'],
        ['<T: Big>', 'T[]', 'Big[]', 'as?'],
        ['<T>', 'T[]', 'int[]', 'as?'],
        ['<T: Big>', 'T[]', 'Small[]', 'as']
    ])('generic %s %s to %s follows the %s operation contract', async (generics, from, to, operator) => {
        const line = `let _result = source ${operator} ${to}`;
        const start = line.lastIndexOf(to);
        const annotation = operator === 'as' ? `/// @Error(TCE160)[${start}:${start + to.length}]: Array casts require identical element types\n` : '';
        const source = `${arrayTypes}\nfn f${generics}(mut source: ${from}) {\n${annotation}${line}\n}`;
        const document = await validate(source);
        expect(document.parseResult.parserErrors).toEqual([]);
        const result = await runInlineTestOnSource(source, document, undefined, { exactDiagnostics: true });
        expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics)).toEqual([]);
    });

    test.each([
        ['<T: Big>', 'T[]'],
        ['<T>', 'T[][]'],
        ['<T>', 'T[]?']
    ])('permits generic %s identical %s views', async (generics, type) => {
        const document = await validate(`${arrayTypes}\nfn f${generics}(mut source: ${type}) { let _result = source as ${type} }`);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(document.diagnostics).toEqual([]);
    });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ledger = JSON.parse(readFileSync(resolve(__dirname, '../../../docs/conformance/test-migrations.json'), 'utf-8')) as {
    completedSyntaxMigrations: { successor: { path: string } }[];
};
// Type-C successors only: a migrated test helper (a .ts file) is checked by its own suite.
const migratedPaths = [...new Set(ledger.completedSyntaxMigrations.map(record => record.successor.path))]
    .filter(path => path.endsWith('.tc'));
describe('migrated syntax scenarios', () => {
    test.each(migratedPaths)('%s still parses without recovery errors', async path => {
        const source = readFileSync(resolve(__dirname, '../../..', path), 'utf-8');
        const document = await validate(source);
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
    });
});
