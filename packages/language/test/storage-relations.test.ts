import { describe, expect, test } from 'vitest';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

const setup = setupLanguageServices();
const definitions = `
type Small = struct { a: int }
type Big = struct { a: int, b: int }
type Reordered = struct { b: int, a: int }
type Box<T> = struct { value: T }
type Result<T,E> = variant { Ok(value:T), Err(error:E) }
type Option<T> = variant { Some(value:T), None }
`;
async function validate(body: string) {
    const document = await setup.parseAndValidate(definitions + body);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    expect(document.parseResult.parserErrors).toEqual([]);
    return document;
}

describe('stored positions require identity', () => {
    test.each([
        ['nullable array elements', 'fn f(mut x:int[]) -> int?[] = x'],
        ['existing never array', 'fn f(mut x:never[]) -> int[] = x'],
        ['bound is not identity', 'fn f<T:Small>(mut x:T[]) -> Small[] = x'],
        ['generic payload never', 'fn f(mut x:Box<never>) -> Box<int> = x'],
        ['nullable stored field', 'fn f(mut x:{value:int}) -> {value:int?} = x'],
        ['populated variant payload', 'fn f(mut x:Result.Ok<Big,never>) -> Result<Small,string> = x'],
        ['explicit constructor arguments', 'fn f(mut x:Big) -> Result<Small,string> = Result.Ok<Big,string>(x)'],
        ['structural payload order', 'type V=variant{Pair(a:int,b:string)}\ntype W=variant{Pair(b:string,a:int)}\nfn f(a:int,b:string)->W=V.Pair(a,b)'],
        ['structural payload names', 'type Other<T> = variant { Ok(other:T) }\nfn f() -> Other<int> = Result.Ok(1)'],
        ['used never payload', 'fn f(mut x:Result.Ok<never,string>) -> Result<int,string> = x'],
        ['whole variant never payload', 'fn f(mut x:Result<never,string>) -> Result<int,string> = x'],
        ['stored nested constructor', 'fn f() -> Result<Option<int>,string> { let x=Result.Ok(Option.Some(1)) return x }'],
        ['reordered existing struct', 'fn f(mut x:Reordered) -> Small = x'],
        ['reordered array element', 'fn f(mut x:Reordered[]) -> Big[] = x'],
        ['single tag stored as string', 'fn f(mut x:{tag:"one"}) -> {tag:string} = x']
    ])('rejects %s', async (_name, source) => {
        const document = await validate(source);
        const errors = document.diagnostics?.filter(d => d.severity === 1) ?? [];
        expect(errors.map(d => d.code), JSON.stringify(document.diagnostics)).toEqual(
            _name === 'stored nested constructor' ? ['TCE031'] : ['TCE041']);
    });
});

describe('value construction remains distinct from stored slots', () => {
    test.each([
        ['nullable value', 'fn f(x:int) -> int? = x'],
        ['nullable literal element', 'fn f() -> int?[] = [1, null]'],
        ['fresh empty literal', 'fn f() -> int[] = []'],
        ['fresh width adaptation', 'fn f(mut *x:Big) -> Small[] = [x]'],
        ['ordered prefix view', 'fn f(mut *x:Big) -> Small = x'],
        ['reordered construction', 'fn f() -> Big = {b:2,a:1}'],
        ['unused variant hole', 'fn f() -> Result<int,string> = Result.Ok(1)'],
        ['contextual nested construction', 'fn f() -> Result<Option<int>,string> = Result.Ok(Option.Some(1))'],
        ['identical generic storage', 'fn f<T>(mut *x:T[]) -> T[] = x'],
        ['identical alias storage', 'type Alias=Small\nfn f(mut *x:Alias[]) -> Small[] = x']
    ])('accepts %s', async (_name, source) => {
        const document = await validate(source);
        expect(document.diagnostics?.filter(d => d.severity === 1)).toEqual([]);
    });

    test('normalizes nullable generic substitution while rejecting redundant source annotations', async () => {
        const source = `
fn keep<T>(*value:T?) -> T? = value
type Maybe = int?
type Id<T> = T
fn f(mut n:int?) {
    /// @Type(a): int?
    let a = keep<int?>(n)
    /// @Type(b): int?
    let b = keep<Maybe>(n)
    /// @Type(c): int?
    let c = keep(n)
    /// @Type(d): int?
    let d = keep<Id<Id<int?>>>(n)
}
`;
        const document = await validate(source);
        expect(document.diagnostics?.filter(d => d.severity === 1)).toEqual([]);
        const result = await runInlineTestOnSource(definitions + source, document, setup.services.TypeC.typing.TypeProvider, { checkTypes: true });
        expect(result.results.filter(r => !r.passed)).toEqual([]);
        for (const source of ['type A=int? ?', 'type A=int?\ntype B=A?']) {
            const invalid = await validate(source);
            expect(invalid.diagnostics?.some(d => d.code === 'TCE170' && d.severity === 1)).toBe(true);
        }
    });
});

describe('storage migration diagnostic contracts', () => {
    test.each([
        ['stored tag via fresh outer array', 'let _result: {tag:string}[] = [x]', '[x]', 'TCE006'],
        ['stored tag function argument', 'consume(x)', 'x', 'TCE021']
    ])('rejects %s', async (_name, line, span, code) => {
        const start = line.lastIndexOf(span);
        const annotation = `/// @Error(${code})[${start}:${start + span.length}]: must match exactly`;
        const source = `${definitions}\nfn consume(x:{tag:string}) {}\nfn f(mut x:{tag:"one"}) {\n${annotation}\n${line}\n}`;
        const document = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        expect(document.parseResult.parserErrors).toEqual([]);
        const result = await runInlineTestOnSource(source, document, undefined, { exactDiagnostics: true });
        expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics)).toEqual([]);
    });

    test('nullable recursive aggregates remain productive', async () => {
        const document = await validate(`
            type Id<T> = T
            type Link<T> = struct { value:T, next:Link<T>? }
            fn keep<T>(*value:T?) -> T? = value
            fn f(mut n:Link<int>?) { let _x=keep<Id<Link<int>>>(n) }
        `);
        expect(document.diagnostics).toEqual([]);
    });

    test('a nullable alias of itself is redundant nullability (3.1.8), not a proof of compatibility', async () => {
        const document = await validate(`
            type Loop<T> = Loop<T>?
            fn keep<T>(*value:T?) -> T? = value
            fn f(mut n:Loop<int>) { let _x=keep<Loop<int>>(n) }
        `);
        const errors = document.diagnostics?.filter(d => d.severity === 1) ?? [];
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.every(d => d.code === 'TCE170')).toBe(true);
    });
});
