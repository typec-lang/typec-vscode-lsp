import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

/**
 * Implementations and Self (spec 3.1.18, 3.1.19): attribute bindings, storage kinds,
 * declared host dependencies, implementation-name qualification, adoption merging and
 * overrides, and calls that need a concrete Self. Every fixture is checked as an exact
 * contract: each diagnostic is annotated with its code and source range, and nothing
 * else is reported.
 */
const fixtures = [
    'impl/correct/bindings.tc',
    'impl/correct/host-scope.tc',
    'impl/correct/static-qualification.tc',
    'impl/correct/overrides.tc',
    'impl/incorrect/bindings.tc',
    'impl/incorrect/host-scope.tc',
    'impl/incorrect/static-qualification.tc',
    'impl/incorrect/overrides.tc',
    'self/correct/self-calls.tc',
    'self/incorrect/self-calls.tc',
];

describe('implementation and Self contracts', () => {
    const setup = setupLanguageServices();
    test.each([[false,false],[false,true],[true,false],[true,true]])('abstract impl Self callback requires the actual adopting type (accepted=%s, requirements=%s)',async(accepted,requirements)=>{
        const source=`type Base<T> = interface{fn get()->T}
type Req=interface{fn read()->int}
type D=class{fn read()->int=0}
type M=impl ${requirements?'Req':''}(){fn *own()->Self=this fn use(mut h:Base<fn(mut x:Self)->bool>,mut d:${accepted?'Self':'D'})->bool=h.get()(d)}
type C=class{let v:int=1 fn read()->int=1 impl M()}
type Supply=class{fn get()->fn(mut x:C)->bool=fn(mut x:C)->bool=x.v==1}
fn run()->bool=new C().use(new Supply(),new ${accepted?'C':'D'}())`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual(accepted?[]:[['TCE021',1]]);
        if(!accepted) expect(document.textDocument.getText(diagnostics[0].range)).toBe('d');
    });
    for (const fixture of fixtures) {
        test(fixture, async () => {
            const text = readFileSync(path.join(__dirname, 'test-cases/tc-inline', fixture), 'utf-8');
            const document = await setup.parseAndValidate(text);
            await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
            const result = await runInlineTestOnSource(text, document, setup.typeProvider, { exactDiagnostics: true, checkTypes: true });
            const failures = result.results.filter(r => !r.passed).map(r => r.message);
            expect(failures, fixture).toEqual([]);
        });
    }
});

describe('signature-local Self conformance', () => {
    const setup = setupLanguageServices();
    test.each([[false,false],[false,true],[true,false],[true,true]])('external class Self callback keeps its class identity (operator=%s, accepted=%s)',async(operator,accepted)=>{
        const source=`type Base<T> = interface{${operator?'fn +(x:int)':'fn get()'}->T}
type D=class{}
type C=class{let v:int=1 fn bad(mut h:Base<fn(mut x:Self)->bool>,mut d:${accepted?'C':'D'})->bool=${operator?'(h+1)':'h.get()'}(d)}
type Supply=class{fn ${operator?'+(x:int)':'get()'}->fn(mut x:C)->bool=fn(mut x:C)->bool=x.v==1}
fn run()->bool=new C().bad(new Supply(),new ${accepted?'C':'D'}())`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual(accepted?[]:[['TCE021',1]]);
        if(!accepted) expect(document.textDocument.getText(diagnostics[0].range)).toBe('d');
    });
    test('cyclic inheritance reports declaration errors without overflowing member lookup',async()=>{
        const document=await setup.parseAndValidate('type A=interface(B){fn read()->Self} type B=interface(A){} fn use(h:A){let const _x=h.read()}');
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual([['TCE082',1],['TCE082',1]]);
    });
    test.each([
        ['type Base<T> = interface{fn get()->T} type Host=interface(Base<Self>){} fn use(h:Host)->Host=h.get()',undefined],
        ['type Base<T> = interface{fn get()->T} type Host=interface(Base<fn()->Self>){} fn use(h:Host)->Host=h.get()()',undefined],
        ['type Base<T> = interface{fn put(x:T)} type Host=interface(Base<Self>){} fn use(mut h:Host){h.put(h)}','TCE465'],
        ['type Base<T> = interface{fn get()->T} type Host=interface(Base<interface{fn eq(x:Self)->bool}>){} fn use(h:Host){let const _x=h.get()}',undefined],
        ['type Base<T> = interface{fn get()->T} type Mid<U> = interface(Base<U>){} type Host=interface(Mid<Self[]>){} fn use(h:Host){let const _x=h.get()}','TCE006'],
        ['type Base<T> = interface{fn +(x:int)->T} type Host=interface(Base<Self>){} fn use(h:Host)->Host=h+1',undefined],
        ['type Base<T> = interface{fn +(x:int)->T} type Host=interface(Base<fn(Self)->bool>){} fn use(h:Host){let const _x=h+1}','TCE006'],
        ['type Base<T> = interface{fn eq(x:T)->bool} type Host=interface(Base<Self>){} type C=class Host{fn eq(x:Self)->bool=true}',undefined],
        ['type A=interface{fn eq(x:Self)->bool} type B=interface{fn read()->int} type Host=A&B fn use(h:Host){h.eq(h)}','TCE465'],
        ['type A=interface{fn get()->Self[]} type B=interface{fn read()->int} type Host=A&B fn use(h:Host){let const _x=h.get()}','TCE006'],
        ['type Base<T> = interface{fn *get()->T} type Host=interface(Base<Self>){} type C<U> = class Host{let value:U?=null fn *get()->Self=this}',undefined],
        ['type Base<T> = interface{fn +(x:int)->T} type C=class{fn good(h:Base<Self>)->Self=h+1}',undefined],
        ['type Base<T> = interface{fn +(x:int)->T} type D=class{} type C=class{fn bad(mut h:Base<fn(mut x:Self)->bool>,mut d:D)->bool=(h+1)(d)}','TCE021'],
        ['type Base<T> = interface{fn get()->T} type C=class{fn good(h:Base<Self>)->Self=h.get()}',undefined],
        ['type Base<T> = interface{fn get()->T} type D=class{} type C=class{fn bad(mut h:Base<fn(mut x:Self)->bool>,mut d:D)->bool=h.get()(d)}','TCE021'],
        ['type A<T> = interface{fn get()->Self[] fn value()->T} type B=interface{fn read()->int} type Host<U> = A<U>&B fn use(h:Host<int>){let const _x=h.get()}','TCE006'],
    ])('effective inherited Self signatures preserve their contract: %s',async(source,code)=>{
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(code?[[code,1]]:[]);
    });
    test.each([
        ['Self',false], ['Self?',false], ['fn()->Self',false],
        ['fn(Self)->bool',true], ['Self[]',true], ['{value:Self}',true],
    ])('inherited generic result retains the receiving interface Self: %s',async(result,rejected)=>{
        const source=`type Base<T> = interface{fn get()->T}
type Host=interface(Base<${result}>){}
fn use(h:Host){let const _value=h.get()}`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual(rejected?[['TCE006',1]]:[]);
        if(rejected) expect(document.textDocument.getText(diagnostics[0].range)).toBe('get');
    });
    test.each([
        ['type I=interface{fn cb()->fn(mut x:Self)->bool} fn bad(i:const I,mut j:I)->bool=i.cb()(j)','TCE006'],
        ['type I=interface{fn cb()->fn(mut x:Self)->bool} type ReadI=const I fn bad(i:ReadI,mut j:I)->bool=i.cb()(j)','TCE006'],
        ['type I=interface{fn cb()->fn(mut x:Self)->bool} fn bad<T:I>(i:T,mut j:I)->bool=i.cb()(j)','TCE006'],
        ['type I=interface{fn eq(x:Self)->bool} fn bad(i:const I,j:I)->bool=i.eq(j)','TCE465'],
        ['type I=interface{fn eq(x:Self)->bool} fn bad<T:I>(i:T,j:I)->bool=i.eq(j)','TCE465'],
        ['type I=interface{fn cb()->fn()->Self} fn good(i:const I){let const _f=i.cb()}',undefined],
        ['type C=class{fn eq(x:Self)->bool=true} fn good<T:C>(i:T,j:C)->bool=i.eq(j)',undefined],
    ])('qualified and generic receiver forms keep their Self obligations: %s',async(source,code)=>{
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(code?[[code,1]]:[]);
    });
    test.each([
        ['Self',false], ['Self?',false], ['const Self',false], ['fn()->Self',false],
        ['fn(fn(Self)->bool)->bool',false], ['interface{fn eq(x:Self)->bool}',false],
        ['fn()->interface{fn eq(x:Self)->bool}',false], ['fn(Self)->bool',true],
        ['Self[]',true], ['const Self[]',true], ['{v:Self}',true], ['channel<Self>',true], ['process<Self>',true],
    ])('abstract result view obeys ordinary slot compatibility: %s',async(result,rejected)=>{
        const document=await setup.parseAndValidate(`type I=interface{fn get()->${result}} fn use(i:I){let const _value=i.get()}`);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual(rejected?[['TCE006',1]]:[]);
        if(rejected) expect(document.textDocument.getText(diagnostics[0].range)).toBe('get');
    });
    test.each([
        ['type I=interface{fn +(x:int)->fn(mut y:Self)->bool} fn bad(mut i:I,mut j:I)->bool=(i+1)(j)',true],
        ['type I=interface{fn ()()->fn(mut y:Self)->bool} fn bad(mut i:I,mut j:I)->bool=i()(j)',true],
        ['type I=interface{fn [](x:int)->fn(mut y:Self)->bool} fn bad(mut i:I,mut j:I)->bool=i[0](j)',true],
        ['type I=interface{fn +(x:int)->fn()->Self} fn good(i:I){let const _f=i+1}',false],
        ['type J=interface{fn read()->int} type A=class{fn read()->int=1} type I=interface{fn +(x:A)->int fn +(x:J)->fn(y:Self)->bool} fn good(i:I,a:A)->int=i+a',false],
    ])('operator result view follows the selected signature: %s',async(source,rejected)=>{
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(rejected?[['TCE006',1]]:[]);
    });
    test('a callback result cannot accept arbitrary implementations of its hidden Self',async()=>{
        const source=`type I=interface{fn cb()->fn(mut x:Self)->bool}
type C=class{let v:int=1 fn cb()->fn(mut x:C)->bool=fn(mut x:C)->bool=x.v==1}
type D=class{fn cb()->fn(mut x:D)->bool=fn(mut x:D)->bool=true}
fn bad(i:I,mut j:I)->bool=i.cb()(j)
fn run()->bool=bad(new C(),new D())`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual([['TCE006',1]]);
        expect(document.textDocument.getText(diagnostics[0].range)).toBe('cb');
    });
    test.each([
        ['type I=interface{fn eq(x:Self)->bool} type Host=interface{fn accept(x:interface{fn eq(y:Self)->bool})} fn good(mut h:Host,x:I){h.accept(x)}', false],
        ['type I=interface{fn eq(x:Self)->bool} type Host=interface{fn +(x:interface{fn eq(y:Self)->bool})->int} fn good(h:Host,x:I)->int=h+x', false],
        ['type Host=interface{fn accept(x:Self[])} fn bad(mut h:Host,x:Host[]){h.accept(x)}', true],
        ['type Host=interface{fn +(x:Self[])->int} fn bad(h:Host,x:Host[])->int=h+x', true],
    ])('only receiver-owned Self requires concrete receiver knowledge: %s',async(source,rejected)=>{
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(rejected?[['TCE465',1]]:[]);
    });
    test.each([false,true])('member calls preserve independent parameter/result Self binders (adopted=%s)',async adopted=>{
        for(const concrete of [false,true]) {
            for(const result of [false,true]) {
                const method=result?'fn get()->interface{fn eq(x:Self)->bool}=throw "stop"':'fn accept(x:interface{fn eq(y:Self)->bool}){}';
                const source=`type I=interface{fn eq(x:${concrete?'C':'Self'})->bool}
${adopted?`type M=impl(){${method}} type C=class{impl M()}`:`type C=class{${method}}`}
${result?'fn use(c:C)->I=c.get()':'fn use(c:C,x:I){c.accept(x)}'}`;
                const document=await setup.parseAndValidate(source);
                await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
                expect(document.parseResult.lexerErrors,source).toEqual([]);
                expect(document.parseResult.parserErrors,source).toEqual([]);
                expect((document.diagnostics??[]).map(d=>[d.code,d.severity]),source)
                    .toEqual(concrete?[[result?'TCE041':'TCE021',1]]:[]);
            }
        }
    });
    test.each([false,true])('operator results preserve independent Self binders (adopted=%s)',async adopted=>{
        const method='fn +(x:int)->interface{fn eq(x:Self)->bool}=new D()';
        const source=`type D=class{let v:int=1 fn eq(x:D)->bool=x.v==this.v}
${adopted?`type M=impl(){${method}} type C=class{impl M()}`:`type C=class{${method}}`}
type J=interface{fn eq(x:C)->bool}
fn bad(c:C)->bool{let const j:J=c+1 return j.eq(c)}`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual([['TCE006',1]]);
    });
    test('a returned independent Self contract cannot be rebound to the caller receiver', async()=>{
        const source=`type D=class{let v:int=1 fn eq(x:D)->bool=x.v==this.v}
type C=class{fn get()->interface{fn eq(x:Self)->bool}=new D()}
type J=interface{fn eq(x:C)->bool}
fn bad(c:C)->bool{let const j:J=c.get() return j.eq(c)}`;
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual([['TCE006',1]]);
    });
    test.each([
        ['type I=interface{fn get()->interface{fn eq(x:Self)->bool}} type M=impl(){fn get()->interface{fn eq(x:Self)->bool}=throw "stop"} type C=class{impl M()} fn good(*x:C)->I=x', false],
        ['type I=interface{fn get()->interface{fn eq(x:C)->bool}} type M=impl(){fn get()->interface{fn eq(x:Self)->bool}=throw "stop"} type C=class{impl M()} fn bad(x:C)->I=x', true],
        ...['int', 'string'].flatMap(argument => [
            [`type I=interface{fn accept(xs:interface{fn eq(x:Self)->bool fn value()->int})} type M<T> = impl(){fn accept(xs:interface{fn eq(x:Self)->bool fn value()->T}) {}} type C<U> = class{let v:U?=null impl M<U>()} fn fit(*x:C<${argument}>)->I=x`, argument==='string'],
            [`type I=interface{fn same(*x:Self[],y:int)->Self[]} type M<T> = impl(){fn same(*x:Self[],y:T)->Self[]=x} type C<U> = class{let v:U?=null impl M<U>()} fn fit(*x:C<${argument}>)->I=x`, argument==='string'],
        ] as [string, boolean][]),
    ] as [string, boolean][])('adoption keeps independent result binders and generic slots: %s', async (source, rejected) => {
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document], {validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics.map(d=>[d.code,d.severity])).toEqual(rejected?[['TCE041',1]]:[]);
        if(rejected) expect(document.textDocument.getText(diagnostics[0].range)).toBe('x');
    });
    test.each([
        ['type Chain<T> = struct{v:T,next:Chain<T>?} type I=interface{fn accept(xs:Chain<Self>)} type C=class{fn accept(xs:Chain<C>) {}} fn good(*x:C)->I=x', false],
        ['type I=interface{fn accept(xs:Self[])} type J=interface(I){} type C=class{fn accept(xs:C[]) {}} fn good(*x:C)->J=x', false],
        ['type I=interface{fn own()->Self[]} type C=class{fn own()->C[]=[]} fn good(*x:C)->I=x', false],
        ['type B=class{} type I=interface{fn own()->Self[]} type C=class{fn own()->B[]=[]} fn bad(x:C)->I=x', true],
        ['type I=interface{fn same(*x:Self[])->Self[]} type M=impl I(){fn same(*x:Self[])->Self[]=x} type C<T> = class I{let v:T?=null impl M()} fn good(*x:C<int>)->I=x', false],
    ])('preserves recursive aliases, inheritance, own results and adopted implementations: %s', async (source, rejected) => {
        const document = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics = document.diagnostics ?? [];
        expect(diagnostics.map(d => [d.code, d.severity])).toEqual(rejected ? [['TCE041', 1]] : []);
        if (rejected) expect(document.textDocument.getText(diagnostics[0].range)).toBe('x');
    });
    test.each([
        ['type I=interface{fn accept(xs:Self[])} type C<T> = class{let v:T?=null fn accept(xs:C<T>[]) {}} fn good(*x:C<int>)->I=x', false],
        ['type I=interface{fn accept(xs:Self[])} type C<T> = class{let v:T?=null fn accept(xs:C<string>[]) {}} fn bad(x:C<int>)->I=x', true],
        ['type I=interface{fn accept(xs:Self[])} type C<T> = class{let v:T?=null fn accept(xs:Self[]) {}} fn good(*x:C<int>)->I=x', false],
        ['type Vec<T> = T[] type I=interface{fn accept(xs:Vec<Self>)} type C=class{fn accept(xs:C[]) {}} fn good(*x:C)->I=x', false],
        ['type I=interface{fn accept(xs:const Self[])} type C=class{fn accept(xs:C[]) {}} fn bad(x:C)->I=x', true],
        ['type I=interface{fn accept(xs:interface{fn eq(x:Self)->bool})} type C=class{fn accept(xs:interface{fn eq(x:C)->bool}) {}} fn bad(x:C)->I=x', true],
        ['type I=interface{fn accept(xs:interface{fn eq(x:Self)->bool})} type C=class{fn accept(xs:interface{fn eq(x:Self)->bool}) {}} fn good(*x:C)->I=x', false],
        ['type I=interface{fn accept(xs:interface{fn eq(x:Self)->bool})} type M=impl(){fn accept(xs:interface{fn eq(x:Self)->bool}) {}} type C=class{impl M()} fn good(*x:C)->I=x', false],
        ['type I=interface{fn accept(xs:interface{fn eq(x:C)->bool})} type M=impl(){fn accept(xs:interface{fn eq(x:Self)->bool}) {}} type C=class{impl M()} fn bad(x:C)->I=x', true],
    ])('preserves instances, qualification and independent binders: %s', async (source, rejected) => {
        const document = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics = document.diagnostics ?? [];
        expect(diagnostics.map(d => [d.code, d.severity])).toEqual(rejected ? [['TCE041', 1]] : []);
        if (rejected) {
            expect(document.textDocument.getText(diagnostics[0].range)).toBe('x');
            expect(diagnostics[0].message).toContain('accept');
        }
    });
});
