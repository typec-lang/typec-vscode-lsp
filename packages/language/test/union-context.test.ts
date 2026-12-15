import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();
const definitions = 'type A=class{let x:int=1}\ntype B=class{let y:int=1}\n';
async function errors(source: string) {
    const doc = await setup.parseAndValidate(source);
    await setup.services.shared.workspace.DocumentBuilder.build([doc], { validation: true });
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return (doc.diagnostics ?? []).filter(d => d.severity === 1);
}

describe('approved union source contexts', () => {
    test('reports arbitrary union at the written operator with a stable diagnostic', async () => {
        expect(await errors('type Bad = int | string')).toEqual([expect.objectContaining({
            code: 'TCE494', severity: 1,
            message: 'Arbitrary value unions are not permitted here; use alternatives in a generic bound. Only string unions are value types.',
            range: { start: { line: 0, character: 15 }, end: { line: 0, character: 16 } }
        })]);
    });
    test.each([
        'type Bad=A | B', 'type Bad=A | A', 'type Bad=const (A | B)',
        'fn f(mut p:A | B){}', 'fn f()->A | B=new A()',
        'fn f(){let p:A | B=new A()}', 'type Bad={p:A | B}',
        'type Bad=(A | B)[]', 'type Bad=class{let p:A | B=new A()}',
        'type Bad=interface{fn get()->A | B}', 'type Bad=fn(p:A | B)->void',
        'type Box<T> = {p:T} type Bad=Box<A | B>',
        'fn id<T>(p:T)->T=p fn f(mut p:A){let const q=id<A | B>(p)}',
        'fn f<T:(A | B)[]>(p:T){}', 'fn f<T:{p:A | B}>(p:T){}',
        'fn f<T:fn(p:A | B)->void>(p:T){}',
        'fn f<T:channel<A | B>>(p:T){}',
        'type Bad="yes" | int', 'type S="yes" type Bad=S | string',
        'type Bad=channel<A | B>', 'type Bad=variant{Some(p:A | B)}',
        'fn f(mut p:A){let const q=p as? (A | B)}',
        'fn f(mut p:A){if p is (A | B) {}}'
    ])('rejects arbitrary value alternatives: %s', async source => {
        expect((await errors(definitions + source)).map(d => d.code)).toContain('TCE494');
    });
    test.each([
        'fn id<T:A | B>(*p:T)->T=p',
        'fn id<T:const A | B>(*p:T)->T=p',
        'fn id<T:const (A | B)>(*p:T)->T=p',
        'fn id<T:A[] | B[]>(*p:T)->T=p',
        'type Box<T:A | B> = {p:T}',
        'type Box=class{fn id<T:A | B>(*p:T)->T=p}',
        'fn id<T:int | uint | f64>(*p:T)->T=p',
        'type Color="red" | "green" fn f(){let c:Color="red" c="green"}',
        'type Red="red" type Color="blue" | Red | "green" fn f(){let c:Color="red" c="blue"}',
        'type Red="red" type Green="green" type Color=Red | Green | "blue" fn f(){let c:Color="blue" c="red"}',
        'type Red="red" type Alias=Red type Color=Alias | "red" fn f(){let c:Color="red"}',
        'type Warm="red" | "yellow" type Cool="blue" | "green" type Color=Warm | Cool fn f(c:Warm)->Color=c',
        'type Color="red" | "green" fn f(mut xs:Color[]){xs[0]="green"}',
        'type Red="red" fn f<T:{color:Red | "blue"}>(p:T){}'
    ])('accepts bound alternatives and string sets: %s', async source => {
        expect(await errors(definitions + source)).toEqual([]);
    });
    test('forwarded bounds must satisfy the entire destination constraint', async () => {
        const result = await errors(definitions + 'fn only<T:A>(p:T)->T=p fn forward<U:A | B>(p:U)->U=only<U>(p)');
        expect(result.map(d=>d.code)).toContain('TCE143');
        expect(result.map(d=>d.code)).not.toContain('TCE494');
    });
    test('named string composition enforces membership', async () => {
        const result = await errors('type Red="red" type Color=Red | "blue" fn f(){let c:Color="green"}');
        expect(result).toHaveLength(1);
        expect(result[0].message).toContain('green');
        expect(result[0].code).not.toBe('TCE494');
    });
});
