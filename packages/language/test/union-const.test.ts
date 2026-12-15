import { expect, test, describe } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const language = setupLanguageServices();
const prelude = `type A=class{let x:int=1 fn read()->int=this.x}
type B=class{let y:int=1 fn read()->int=this.y}
type I=interface{fn read()->int}
`;
async function diagnostics(source: string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    const result = doc.diagnostics ?? [];
    expect(result.filter(d => d.code === 'TCE494')).toEqual([]);
    return result;
}
async function errors(source: string) {
    return (await diagnostics(source)).filter(d => d.severity === 1);
}

describe('qualifier selection through legal generic bounds', () => {
    test.each(['const (A | B)', 'const A | B', 'const A | A'])('retains A permission in bound %s', async bound => {
        expect((await errors(`fn f<T:${bound}>(mut p:T){if p is A {p.x=2}}`)).map(d=>d.code)).toEqual(['TCE481']);
    });
    test.each(['const (A | B)', 'const A | B', 'const A | A'])('checked cast cannot remove A permission in %s', async bound => {
        expect((await errors(`fn f<T:${bound}>(mut *p:T)->A?=p as? A`)).map(d=>d.code)).toEqual(['TCE195']);
    });
    test.each([
        'fn f<T:const A | B>(mut p:T){if p is B {p.y=2}}',
        'fn f<T:const A | B>(mut *p:T)->B?=p as? B',
        'fn f<T:const A | B>(mut *p:T)->const A?=p as? A',
        'fn f<T:A | B>(mut p:T){if p is A {p.x=2} if p is B {p.y=2}}',
        'type Read=const A fn f<T:Read | B>(mut p:T?){if p is B {p.y=2}}',
        'fn f<T:const A | B>(mut p:T){if p is A {let _x=p.x _x=2}}',
        'fn f<T:const A | B>(mut *p:T)->const I?=p as? I',
        'fn f<T:const A | B>(mut *p:T)->const I {if p is I {return p} throw "no"}'
    ])('accepts shape selection and scalar copying: %s', async source => {
        expect(await errors(source)).toEqual([]);
    });
    test.each([
        'fn f<T:const A | B>(mut p:T){match p {A {p.x=2} B {p.y=2}}}',
        'fn f<T:const A | B>(mut p:T){if p is B {return} if p is A {p.x=2}}',
        'type Read=const A fn f<T:Read | B>(mut p:T){if p is A {p.x=2}}'
    ])('rejects the protected write: %s', async source => {
        expect((await errors(source)).map(d=>d.code)).toEqual(['TCE481']);
    });
    test('another document cannot replace a local pattern type', async () => {
        await errors('');
        expect((await errors('fn f<T:const A | B>(mut p:T){match p {A {p.x=2} B {p.y=2}}}')).map(d=>d.code)).toEqual(['TCE481']);
    });
    test.each(['as', 'as?'])('bound arrays distinguish conversion from checked membership through %s', async operator => {
        const result = await diagnostics(`fn f<T:A[] | B[]>(mut *p:T)->I[]?=p ${operator} I[] fn use(mut xs:A[]){let const _q=f<A[]>(xs)}`);
        if (operator === 'as?') expect(result).toEqual([]);
        else expect(result.map(d=>d.code)).toContain('TCE160');
    });
});

describe('independent qualifier and cast regressions', () => {
    test('redundant qualification of a legal alias remains rejected', async () => {
        expect((await errors('type Read=const A type Twice=const Read')).map(d=>d.code)).toEqual(['TCE491']);
    });
    test('redundant distributed qualification is checked inside a bound', async () => {
        expect((await errors('fn f<T:const (const A | const B)>(p:T){}')).map(d=>d.code)).toEqual(['TCE491']);
    });
    test('ordinary casts cannot make a protected receiver writable', async () => {
        expect((await errors('fn f(mut p:const A){(p as B).y=2}')).map(d=>d.code)).toContain('TCE481');
    });
    test.each(['const B', 'const I', 'const B?'])('ordinary %s downcast cannot fabricate a callee contract', async type => {
        expect((await errors(`fn change(mut p:const A){if p is B {p.y=2}} fn f(mut p:${type}){change(p as A)}`)).map(d=>d.code)).toContain('TCE160');
    });
    test('instantiated ordinary generic cast cannot fabricate a nominal class', async () => {
        const result = await errors('fn cast<T,U>(mut p:T)->U=p as U fn f(mut p:B)->A=cast<B,A>(p)');
        expect(result.some(d=>d.code==='TCE160' && d.message.includes('instance cast<'))).toBe(true);
    });
    test.each([
        'fn f(mut *p:const B)->const I=p as I',
        'fn f(mut *p:const I)->const B?=p as? B',
        'fn f(mut *p:B)->B=p as B',
        'fn f(mut *p:const B?)->const I?=p as I?'
    ])('accepts guaranteed upcasts and checked downcasts: %s', async source => {
        expect(await errors(source)).toEqual([]);
    });
    test('concrete array-to-object casts cannot fabricate a runtime relationship', async () => {
        expect((await diagnostics('type Read=const (int[]) fn f(mut p:Read)->const A?=p as? A')).map(d=>d.code)).toContain('TCE160');
    });
});
