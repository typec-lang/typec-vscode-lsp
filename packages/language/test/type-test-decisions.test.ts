import { expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'vscode-uri';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';
import { AstUtils } from 'langium';
import { isFunctionDeclaration } from '../src/generated/ast.js';

const language = setupLanguageServices();
const prelude = `type A=class{fn read()->int=1}
type B=class{fn other()->int=2}
type I=interface{fn read()->int}
type J=interface{fn other()->int}
type P=struct{x:int}
type V=variant{One(x:int),Two()}
type Words="yes"|"no"
`;
async function check(source:string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return {doc,diagnostics:doc.diagnostics ?? []};
}

test.each([
    ['fn f(n:int)->bool=n is int',true],
    ['fn f(n:int)->bool=n is uint',false],
    ['fn f(n:int[])->bool=n is int[]',true],
    ['fn f(n:int[])->bool=n is uint[]',false],
    ['fn f(n:P)->bool=n is P',true],
    ['fn f(n:A)->bool=n is A',true],
    ['fn f(n:A)->bool=n is B',false],
    ['fn f(n:A)->bool=n is I',true],
    ['fn f(n:B)->bool=n is I',false],
    ['fn f(n:A?)->bool=n is A?',true],
    ['fn f(n:A?)->bool=n is B',false],
    ['fn f(n:Words)->bool=n is Words',true],
    ['fn f(n:Words)->bool=n is "other"',false],
    ['fn f(n:V.One)->bool=n is V.One',true],
    ['fn f(n:V.One)->bool=n is V.Two',false],
    ['fn f(n:V.One?)->bool=n is V.Two',false],
    ['type Box<T> = class{let value:T?=null} fn f(n:Box<int>)->bool=n is Box<uint>',false],
    ['type Box<T> = class{let value:T?=null} fn f(n:Box<const A>)->bool=n is Box<A>',false],
    ['type O<T> = variant{Some(v:T),None()} fn f(n:O.Some<int>)->bool=n is O.Some<uint>',false],
    ['type O<T> = variant{Some(v:T),None()} fn f(n:O<int>)->bool=n is O.Some<uint>',false],
    ['type O<T> = variant{Some(v:T),None()} fn f(n:O.Some<int>)->bool=n is O.Some',true],
    ['type C=class{fn id<T>(*x:T)->T=x} fn f(n:C)->bool=n is C',true],
    ['type Get<T> = interface{fn get()->T} type Box<T> = class{let value:T?=null fn get()->int=1} type Provider=interface{fn make()->Get<int>} type Factory=class{fn make()->Box<string> = new Box<string>()} fn f(x:Factory)->bool=x is Provider',true],
    ['type Get<T> = interface{fn get()->T} type Box<T> = class{let value:T?=null fn get()->string="x"} type Provider=interface{fn make()->Get<int>} type Factory=class{fn make()->Box<string> = new Box<string>()} fn f(x:Factory)->bool=x is Provider',false],
])('reports a decided concrete type test: %s',async(source,answer)=>{
    const {doc,diagnostics} = await check(source);
    expect(diagnostics.map(d=>[d.code,d.severity])).toEqual([['TCW021',2]]);
    expect(diagnostics[0].message).toContain(`always ${answer}`);
    expect(doc.textDocument.getText(diagnostics[0].range)).toBe(source.split(' is ')[1]);
});

test.each([
    'fn f(n:I)->bool=n is A',
    'fn f(n:I)->bool=n is J',
    'fn f(n:A?)->bool=n is A',
    'fn f(n:V)->bool=n is V.One',
    'fn f(n:string)->bool=n is Words',
    'fn f(n:Words)->bool=n is "yes"',
    'fn f<T>(n:T)->bool=n is int',
    'fn f<T>(n:T[])->bool=n is int[]',
    'fn f<T>(n:const T)->bool=n is A',
    'fn f(n:V.One?)->bool=n is V.One',
    'fn f(n:Words)->bool=n is "yes"|"maybe"',
    'type R<T> = struct{v:T} fn f<T>(n:R<T>)->bool=n is P',
    'type O<T> = variant{Some(v:T),None()} fn f(n:O<int>)->bool=n is O.Some',
    'fn f<T>(n:interface{fn read()->T})->bool=n is A',
])('leaves runtime and generic-dependent tests quiet: %s',async source=>{
    expect((await check(source)).diagnostics).toEqual([]);
});

test.each([
    'fn f(n:{value:Missing})->bool=n is {value:int}',
    'type R=struct{value:Missing} fn f(n:R[])->bool=n is R[]',
    'type C=class{fn read()->Missing=1} fn f(n:C)->bool=n is I',
])('does not decide a test from an unresolved nested type: %s',async source=>{
    const {diagnostics} = await check(source);
    expect(diagnostics.some(d=>d.severity===1)).toBe(true);
    expect(diagnostics.filter(d=>d.code==='TCW021')).toEqual([]);
});

test.each([
    ['type C=class{fn f(x:Self)->bool=x is C}',true],
    ['type C=class{fn f()->bool=this is Self}',true],
    ['type C=class{fn f(x:const Self)->bool=x is C}',true],
    ['type C=class{fn f(x:Self)->bool=x is B}',false],
    ['type C=class{fn f(x:Self[])->bool=x is C[]}',true],
    ['type C=class{fn f(x:{v:Self})->bool=x is {v:C}}',true],
    ['type C=class{fn f(x:fn()->Self)->bool=x is fn()->C}',true],
    ['type C=class{fn f(x:Self[])->bool=x is B[]}',false],
    ['type SelfList=interface{fn same(*x:Self[])->Self[]} type C=class SelfList{fn same(*x:Self[])->Self[]=x fn f()->bool=this is SelfList}',true],
])('concrete class Self uses its own membership context: %s',async(source,answer)=>{
    const {diagnostics}=await check(source);
    expect(diagnostics.map(d=>[d.code,d.severity])).toEqual([['TCW021',2]]);
    expect(diagnostics[0].message).toContain(`always ${answer}`);
});

test.each([
    'type C<T> = class{fn keep(*x:T)->T=x fn f(x:Self)->bool=x is C<int>}',
    'type C<T> = class{let v:T?=null fn f(x:Self[])->bool=x is C<int>[]}',
])('Self in a generic class retains its free class arguments: %s',async source=>{
    const {diagnostics}=await check(source);
    expect(diagnostics).toEqual([]);
});

test('method Self specialization does not rewrite an independent interface contract', async()=>{
    const {diagnostics}=await check(`
        type Equal=interface{fn eq(x:Self)->bool fn feed(x:Equal)}
        type Concrete=interface{fn eq(x:C)->bool fn feed(x:Concrete)}
        type C=class{fn eq(x:C)->bool=true fn feed(x:Concrete){}}
        fn bad(x:C)->Equal=x
    `);
    expect(diagnostics.map(d=>[d.code,d.severity])).toEqual([['TCE041',1]]);
});

test.each([
    'fn f(x:DriftA<int>[])->bool=x is DriftB<int>[]',
    'fn f(x:{value:DriftA<int>})->bool=x is {value:DriftB<int>}',
    'fn f(x:channel<DriftA<int>>)->bool=x is channel<DriftB<int>>',
    'fn f(x:channel<DriftA<int>>)->bool=x is sender<DriftB<int>>',
    'fn f(x:channel<DriftA<int>>)->bool=x is receiver<DriftB<int>>',
    'fn f(x:sender<DriftA<int>>)->bool=x is sender<DriftB<int>>',
    'fn f(x:receiver<DriftA<int>>)->bool=x is receiver<DriftB<int>>',
    'fn f(x:process<DriftA<int>>)->bool=x is process<DriftB<int>>',
    'fn f(x:fn(v:DriftA<int>)->int)->bool=x is fn(v:DriftB<int>)->int',
    'fn f(x:fn()->DriftA<int>)->bool=x is fn()->DriftB<int>',
    'type I=interface{fn use(x:DriftB<int>)} type C=class{fn use(x:DriftA<int>){}} fn f(x:C)->bool=x is I',
    'type I<T> = interface{fn next()->I<T?>} type C<T> = class{fn next()->C<T[]> = throw "end"} fn f(x:C<int>)->bool=x is I<int>',
    'type Box<T> = class{let value:T?=null} type I=interface{fn get()->Box<DriftB<int>>} type C=class{fn get()->Box<DriftA<int>> = new Box<DriftA<int>>()} fn f(x:C)->bool=x is I',
    'type O<T> = variant{Some(v:T),None()} type I=interface{fn get()->O<DriftB<int>>} type C=class{fn get()->O.Some<DriftA<int>> = throw "empty"} fn f(x:C)->bool=x is I',
])('an unfinished comparison cannot establish a false type-test decision: %s',async source=>{
    const doc=await language.parseAndValidate(`
type DriftA<T> = struct{v:int,next:DriftA<T[]>?}
type DriftB<T> = struct{v:int,next:DriftB<T?>?}
${source}`);
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    expect(doc.diagnostics??[]).toEqual([]);
});

test.each(['Left','Left | Other'])('an unfinished generic bound %s cannot prove a return mismatch',async bound=>{
    const doc=await language.parseAndValidate(`
type DriftA<T> = struct{v:int,next:DriftA<T[]>?}
type DriftB<T> = struct{v:int,next:DriftB<T?>?}
type Left=interface{fn read()->DriftA<int>}
type Right=interface{fn read()->DriftB<int>}
type Other=interface{fn read()->string}
fn f<T:${bound}>(mut x:T)->Right=x`);
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    expect((doc.diagnostics??[]).map(d=>d.code)).toEqual(['TCE041']);
    const fn=AstUtils.streamAst(doc.parseResult.value).find(n=>isFunctionDeclaration(n)&&n.name==='f');
    expect(fn&&isFunctionDeclaration(fn)).toBe(true);
    if(!fn||!isFunctionDeclaration(fn)) return;
    const provider=language.services.TypeC.typing.TypeProvider;
    const result=language.services.TypeC.typing.TypeUtils.isAssignable(
        provider.getType(fn.header.args[0]),provider.getType(fn.header.returnType!));
    expect(result.success).toBe(false);
    expect(result.incomplete).toBe(true);
});

test('a later generic-bound alternative can establish a fit after an unfinished comparison',async()=>{
    const doc=await language.parseAndValidate(`
type DriftA<T> = struct{v:int,next:DriftA<T[]>?}
type DriftB<T> = struct{v:int,next:DriftB<T?>?}
type Unknown=interface{fn read()->DriftB<int>}
type Good=interface{fn read()->DriftA<int>}
fn accept<T:Unknown|Good>(mut *x:T)->T=x
fn use(mut *x:Good)->Good=accept<Good>(x)`);
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    expect(doc.diagnostics??[]).toEqual([]);
});

test('imported Self signature and permission edits match clean analysis', async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-self-edits-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library=path.join(root,'src/lib.tc');
    const source=(implementation:string,contract:string)=>`type B=class{}
type A=class{fn accept(xs:${implementation}[]) {}}
type I=interface{fn accept(xs:${contract}[])}`;
    fs.writeFileSync(library,source('Self','Self'));
    fs.writeFileSync(path.join(root,'src/main.tc'),`from lib import A,I
fn fit(*x:A)->I=x
fn membership(x:A)->bool=x is I`);
    const initialize=async()=>{
        const services=createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions={validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'self-edits'}]);
        return services;
    };
    const snapshot=(services:ReturnType<typeof createTypeCServices>)=>services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            parserErrors:d.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(d.diagnostics??[]).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental=await initialize();
        for(const [implementation,contract,accepted] of [
            ['B','Self',false],['Self','const Self',false],
            ['const Self','const Self',true],['Self','Self',true],
        ] as const){
            fs.writeFileSync(library,source(implementation,contract));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)],[]);
            const actual=snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.parserErrors)).toEqual([]);
            const diagnostics=actual.flatMap(d=>d.diagnostics);
            expect(diagnostics.filter(d=>d.severity===1).map(d=>d.code)).toEqual(accepted?[]:['TCE041']);
            const warnings=diagnostics.filter(d=>d.severity===2);
            expect(warnings.map(d=>d.code)).toEqual(['TCW021']);
            expect(warnings[0].message).toContain(`always ${accepted}`);
        }
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('imported class, interface and qualification edits match a clean analysis', async()=>{
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'tc-type-tests-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root,'src/lib.tc');
    const source = (result:string, contract:string, qualified:boolean) =>
        `type A=class{let value:int=0 fn read()->${result}=${result==='int'?'1':'"x"'}}
type I=interface{fn read()->${contract}}
type Read=${qualified?'const ':''}A`;
    fs.writeFileSync(library,source('int','int',false));
    fs.writeFileSync(path.join(root,'src/main.tc'),`from lib import A,I,Read
fn staticTest(x:A)->bool=x is I
fn dynamicTest(x:I)->bool=x is A
fn write(mut x:Read){if x is A {x.value=2}}`);
    const initialize = async()=>{
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'type-tests'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            parserErrors:d.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(d.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        for (const [result,contract,qualified] of [
            ['string','int',false], ['string','string',false], ['string','string',true],
            ['int','string',true], ['int','int',true], ['int','int',false],
        ] as const) {
            fs.writeFileSync(library,source(result,contract,qualified));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)],[]);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.parserErrors)).toEqual([]);
            const diagnostics = actual.flatMap(d=>d.diagnostics);
            expect(diagnostics.filter(d=>d.severity===1).map(d=>d.code)).toEqual(qualified?['TCE481']:[]);
            const warnings = diagnostics.filter(d=>d.severity===2);
            // the decided tests, and the condition of `if x is A`, which is always true
            expect(warnings.map(d=>d.code)).toEqual(Array(result===contract?3:4).fill('TCW021'));
            expect(warnings.filter(d=>d.message.includes('always false'))).toHaveLength(result===contract?0:2);
        }
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
