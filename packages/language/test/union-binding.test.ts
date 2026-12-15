import { expect, test, describe } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const language = setupLanguageServices();
const prelude = `type A=class{let x:int=1}
type B=class{let y:int=1}
type ReadA=const A
type ReadB=const B
`;
async function errors(source: string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    const result = (doc.diagnostics ?? []).filter(d => d.severity === 1);
    expect(result.filter(d => d.code === 'TCE494')).toEqual([]);
    return result;
}

describe('binding permissions from generic alternatives', () => {
    test.each([
        'fn f<T:const A | B>(mut p:T){let const q=p}',
        'fn f<T:const A | B>(mut p:T){let q:T=p if q is B {q.y=2}}',
        'fn f<T:const A | B>(mut p:T){if p is B {let q=p q.y=2}}',
        'fn f<T:const A | B>(mut p:T){if p is A {let n=p.x n=2}}',
        'fn f<T:const A | B>(mut p:T,mut r:T){let q:T=r q=p}',
        'fn keep<T:const A | B>(mut *p:T)->T=p fn f<T:const A | B>(mut p:T){let q:T=keep<T>(p) if q is B {q.y=2}}'
    ])('accepts explicit contracts and mutable selections: %s', async source => {
        expect(await errors(source)).toEqual([]);
    });
    test.each([
        'fn f<T:const A | B>(mut p:T){let const q=p if q is B {q.y=2}}',
        'fn f<T:const A | B>(p:T){if p is B {p.y=2}}',
        'fn f<T:const A | B>(mut p:T){let q:T=p if q is A {q.x=2}}'
    ])('retains independent and selected protection: %s', async source => {
        expect((await errors(source)).map(d=>d.code)).toEqual(['TCE481']);
    });
    test('rejects concrete reassignment at its source', async () => {
        const result = await errors('fn f(mut p:const B){let q=new B() q=p}');
        expect(result.map(d=>d.code)).toContain('TCE195');
    });
});

describe('generic slots, calls and deep result provenance', () => {
    test.each([
        'fn f(mut p:ReadB,mut box:{q:B}){box.q=p}',
        'fn f(mut p:ReadB){let box:{q:B}={q:p}}',
        'type Box=class{mut fn init(mut p:B){}} fn f(mut p:ReadB){let b=new Box(p)}'
    ])('rejects lost permission at a binding or store: %s', async source => {
        const result = await errors(source);
        expect(result.some(d=>d.code==='TCE195' || d.code==='TCE480')).toBe(true);
    });
    test('a const operand does not fit a mut operator parameter: the operator does not accept it', async () => {
        const result = await errors('type Box=class{fn +(mut p:B)->int=1} fn f(mut b:Box,mut p:ReadB){let n=b+p}');
        expect(result.map(d=>d.code)).toEqual(['TCE010']);
    });
    test.each([
        'fn f<T:const A | B>(mut xs:T[]){let const [q]=xs}',
        'fn f<T:const A | B>(mut p:{q:T,n:int}){let const {q,n}=p}',
        'fn pair<T:const A | B>(mut *p:T)->(T,int)=(p,1) fn f<T:const A | B>(mut p:T){let const (q,n)=pair<T>(p)}',
        'fn f<T:const A | B>(mut *p:T,mut box:{q:T}){box.q=p}',
        'fn f<T:const A | B>(mut p:T){let box:{q:T}={q:p} let q:T=box.q if q is B {q.y=2}}',
        'type Box=class{mut fn init(mut p:ReadB){}} fn f(mut p:ReadB){let b=new Box(p)}',
        'type Box=class{fn +(mut p:ReadB)->int=1} fn f(mut b:Box,mut p:ReadB){let n=b+p}',
        'fn id<T>(*p:T)->T=p fn f(mut p:ReadB){let const q=id<ReadB>(p)}',
        'fn id(*p:A)->A=p fn f(mut p:A){let q=id(p) q.x=2 p.x=3}',
        'fn fresh()->B=new B() fn f(){let q=fresh() q.y=2}',
        'fn f(mut p:ReadB){let keep=fn(*x:B)->B=x let const q=keep(p)}',
        'fn f<T:const A | B>(mut p:T){let xs=[p] let q:T=xs[0] if q is B {q.y=2}}',
        'fn f(mut xs:const (int[])){let n=xs[0] n=2}',
        'fn f<T:const A | B>(mut xs:T[],mut *p:T){xs[0]=p xs.push(p)}',
        'fn use(mut p:ReadB){} fn f(mut p:ReadB){use(p)}',
        'type I=interface{fn get()->const B} fn f(i:I){let const q=i.get()}',
        'fn f<T:const A | B>(mut p:T){let q:T=p let run=fn(mut x:T){if x is B {x.y=2}} run(q)}'
    ])('accepts useful mutable or explicitly protected storage: %s', async source => {
        expect(await errors(source)).toEqual([]);
    });
    test('narrowing a mutable union inside a closure preserves capture protection', async () => {
        const result = await errors('fn f<T:const A | B>(mut p:T){let q:T=p let run=fn(){if q is B {q.y=2}} run()}');
        expect(result.map(d => d.code)).toEqual(['TCE481']);
    });
    test.each([
        'fn f<T:const A | B>(mut p:T){let const q=p let run=fn(){if q is B {q.y=2}} run()}',
        'fn f<T:const A | B>(p:T){let run=fn(){if p is B {p.y=2}} run()}',
        'fn child(*p:{child:B})->B=p.child fn f(mut p:const {child:B}){let const q=child(p) q.y=2}'
    ])('rejects protected captures and deep return writes: %s', async source => {
        expect((await errors(source)).map(d=>d.code)).toContain('TCE481');
    });
});

describe('generic specialization and fixed points', () => {
    test.each(['', 'mut '])('mutable instantiation stays mutable with %sparameter', async mode => {
        expect(await errors(`fn id<T:const A | B>(${mode}*p:T)->T=p fn f(mut b:B){let q=id<B>(b) q.y=2}`)).toEqual([]);
    });
    test.each([
        'fn id<T:const A | B>(*p:T)->T=p fn f(mut a:ReadA){let q=id<ReadA>(a) q.x=2}',
        'fn id<T:const A | B>(*p:T)->T=p fn wrap<U:const A | B>(*p:U)->U=id<U>(p) fn f(mut a:ReadA){let q=wrap<ReadA>(a) q.x=2}',
        'fn change<T:const B>(mut p:T){p.y=2} fn use(mut b:ReadB){change<ReadB>(b)}',
        'fn change<T:const B>(mut p:T){if p is B {p.y=2}}',
        'fn change<T:const B>(mut p:T){let q=p q.y=2}',
        'fn loop<T:const A | B>(mut *p:T,n:int)->T {if n==0 {return p} return loop<T>(p,n-1)} fn f(mut a:ReadA){let q=loop<ReadA>(a,2) q.x=2}',
        'fn ping<T:const A | B>(mut *p:T,n:int)->T {if n==0 {return p} return pong<T>(p,n-1)} fn pong<T:const A | B>(mut *p:T,n:int)->T=ping<T>(p,n) fn f(mut a:ReadA){let q=ping<ReadA>(a,2) q.x=2}',
        'fn f(mut p:ReadB?){let q=p ?? new B() q.y=2}'
    ])('retains possible const across specialization and flow: %s', async source => {
        expect((await errors(source)).some(d=>d.code==='TCE195' || d.code==='TCE481')).toBe(true);
    });
    test.each([
        'fn read<T:const B>(mut p:T){let n=p.y n=2}',
        'fn id<T:const B>(*p:T)->T=p fn wrap<U:const B>(*p:U)->U=id<U>(p) fn f(mut b:B){let q=wrap<B>(b) q.y=2}',
        'fn id<T:const A | B>(*p:T)->T=p fn wrap<U:const A | B>(*p:U)->U=id<U>(p) fn f(mut b:B){let q=wrap<B>(b) q.y=2}',
        'fn f<T:const A | B>(mut p:T,mut r:T,b:bool){let q:T=r if b {q=p} if q is B {q.y=2}}',
        'fn f<T:const A | B>(mut p:T,mut r:T,b:bool){let q:T=r while b {q=p} if q is B {q.y=2}}',
        'fn loop<T:const A | B>(mut *p:T,n:int)->T {if n==0 {return p} return loop<T>(p,n-1)} fn f(mut b:B){let q=loop<B>(b,2) q.y=2}',
        'fn f<T:const A | B>(mut p:T){let q:T=do{return p} if q is B {q.y=2}}',
        'fn f<T:const A | B>(mut p:T,mut r:T,b:bool){let q:T=if b => p else r if q is B {q.y=2}}',
        'fn f(mut p:ReadB?){let const q=p ?? new B()}'
    ])('accepts explicit contracts and mutable instances through flow: %s', async source => {
        expect(await errors(source)).toEqual([]);
    });
    test('incompatible receiving annotation gets no binding-only advice', async () => {
        const diagnostic = (await errors('fn f(mut p:ReadB){let q:B=p}')).find(d=>d.code==='TCE195')!;
        expect(diagnostic.message).toContain('receiving type');
        expect(diagnostic.message).not.toContain('Declare it');
        expect(diagnostic.message).not.toContain('copy');
    });
});
