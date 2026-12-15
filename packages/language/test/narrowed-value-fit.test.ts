import { expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'vscode-uri';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

const language = setupLanguageServices();
const prelude = `type P=struct{x:int}
type Big=struct{x:int,y:int}
fn one<T>(mut x:T)->int=0
fn many<T>(mut x:T[])->int=0
`;
async function check(source:string) {
    const doc = await language.parseAndValidate(prelude+source);
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return {doc, errors:(doc.diagnostics??[]).filter(d=>d.severity===1)};
}

test.each([
    'fn f<T>(mut x:T)->int{if x is int{return one<T>(x)}return 0}',
    'fn f<T>(mut x:T)->int{if x is int{return one<T>((x))}return 0}',
    'fn f<T>(mut x:T)->int{if x is int{return many<T>([x])}return 0}',
    'fn f<T>(mut x:T)->int{if x is int{let y:T=x return one<T>(y)}return 0}',
    'fn f<T>(mut *x:T)->T{if x is int{return x}return x}',
    'fn f<T>(mut *x:T)->T=if x is int => x else x',
    'fn f<T>(mut *x:T)->T=if x is P => x else x',
    'fn f<T>(mut *x:T)->T=do{if x is P{return x}return x}',
    'fn f<T>(mut *x:T)->T=match x{P=>x,_=>x}',
    'fn f<T>(mut x:T)->int{let y:T=x if x is P{y=x}return one<T>(y)}',
    'fn f<T>(mut x:T)->int{while x is P{return many<T>([x])}return 0}',
    'type O<T> = variant{Some(v:T)} fn f<T>(mut *x:T)->O<T>{if x is P{return O.Some<T>(x)}return O.Some<T>(x)}',
    'cfn f<T>(mut *x:T)->T{if x is P{yield x}return x}',
    'fn f<T>(mut *x:T,ch:channel<int>)->T{if x is P{return select{v << ch=>x,_=>x}}return x}',
    'fn f<T>(mut *x:T)->{value:T}{if x is P{return {value:x}}return {value:x}}',
    'fn f<T>(mut x:T)->T{if x is int{return x}throw "unsupported"}',
    'fn f<T>(mut *x:T)->T{if x is P{let g=fn()->T=x return g()}return x}',
    'type C=class{fn f<T>(mut *x:T)->T{if x is P{return x}throw "unsupported"}}',
    'type C=class{fn f<T>(mut *x:T)->T{if x is P{let g=fn()->T=x return g()}return x}}',
    'fn f<T>(mut *x:const T)->const T{if x is P{return x}return x}',
    'fn f<T>(mut x:const T)->int{if x is P{return many<const T>([x])}return 0}',
    'fn f<T>(mut x:const T)->int{if x is P{let const y:const T=x return one<const T>(y)}return 0}',
    'fn f<T>(mut x:T)->int{if x is P{return many<T>([x])}return 0}',
    'fn f<T>(mut *x:T)->T{if x is P{return x}return x} fn use(mut *x:Big)->Big=f<Big>(x)',
    'fn f<T>(mut x:T)->int{if x is int{return many<T>([x])}return 0} fn use()->int=f<int?>(1)',
])('a narrowed value still inhabits its original binding type: %s',async source=>{
    expect((await check(source)).errors).toEqual([]);
});

test.each([
    ['fn f<T>(mut x:T)->int{if x is P{return one<T>({x:1})}return 0}', 'one<T>({x:1})'],
    ['fn f<T>(mut x:T)->int{if x is P{return many<T>([x,{x:1}])}return 0}', 'many<T>([x,{x:1}])'],
    ['fn f<T>(mut x:T)->int{if x is int{let xs:int[]=[x] return many<T>(xs)}return 0}', 'many<T>(xs)'],
    ['fn f<T>(mut x:T)->int{if x is P{let y=x y={x:2} return one<T>(y)}return 0}', 'one<T>(y)'],
    ['fn f<T>(mut x:T)->int{if x is P{let holder={value:x} return one<{value:T}>(holder)}return 0}', 'one<{value:T}>(holder)'],
])('does not turn value evidence into type or slot identity: %s',async(source,call)=>{
    const {doc,errors}=await check(source);
    expect(errors.map(d=>d.code)).toEqual(['TCE021']);
    expect(call).toContain(doc.textDocument.getText(errors[0].range));
});

test('a value fit cannot strip explicit const from the original binding',async()=>{
    const {errors}=await check('fn f<T>(mut x:const T)->int{if x is P{return one<T>(x)}return 0}');
    expect(errors.map(d=>d.code)).toEqual(['TCE480']);
});

test('an unfinished contextual field reports syntax errors without validation exceptions',async()=>{
    const doc=await language.parseAndValidate('type P=struct{x:int} fn f<T>(mut x:T)->{v:T}{if x is P{return {v:}}throw "end"}');
    await language.services.shared.workspace.DocumentBuilder.build([doc],{validation:true});
    expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
    expect((doc.diagnostics??[]).some(d=>d.message.includes('An error occurred during validation'))).toBe(false);
});

test('callee slots and caller qualification edits match clean analysis',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-value-fit-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library=path.join(root,'src/lib.tc'), main=path.join(root,'src/main.tc');
    const libSource=(slot:string)=>`type P=struct{x:int} fn sink<T>(mut x:${slot})->int=0`;
    const mainSource=(qualified:boolean)=>`from lib import P,sink
fn f<T>(mut x:${qualified?'const ':''}T)->int{if x is P{return sink<T>(x)}return 0}`;
    fs.writeFileSync(library,libSource('T'));
    fs.writeFileSync(main,mainSource(false));
    const initialize=async()=>{
        const services=createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions={validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'value-fit'}]);
        return services;
    };
    const snapshot=(services:ReturnType<typeof createTypeCServices>)=>services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            lexerErrors:d.parseResult.lexerErrors.map(e=>e.message),
            parserErrors:d.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(d.diagnostics??[]).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try{
        const incremental=await initialize();
        for(const [slot,qualified,codes] of [
            ['T[]',false,['TCE021']], ['T',false,[]], ['const T',false,[]],
            ['T',true,['TCE480']], ['const T',true,[]], ['T',false,[]],
        ] as const){
            fs.writeFileSync(library,libSource(slot));
            fs.writeFileSync(main,mainSource(qualified));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library),URI.file(main)],[]);
            const actual=snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.lexerErrors)).toEqual([]);
            expect(actual.flatMap(d=>d.parserErrors)).toEqual([]);
            expect(actual.flatMap(d=>d.diagnostics).filter(d=>d.severity===1).map(d=>d.code)).toEqual(codes);
        }
    }finally{fs.rmSync(root,{recursive:true,force:true});}
});
