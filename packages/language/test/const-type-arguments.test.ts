import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';
import { setupLanguageServices } from './test-utils.js';

const language = setupLanguageServices();
const prelude = 'type P=struct{x:int}\nfn id<T>(mut *x:T)->T=x\n';
async function check(source: string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return {doc, errors:(doc.diagnostics ?? []).filter(d=>d.severity===1)};
}

test.each([
    'fn use(mut p:P){let const q=id<const P>(p)}',
    'fn use(mut p:P){let const q=id<(const P)>(p)}',
    'fn use(mut p:P[]){let const q=id<const (P[])>(p)}',
    'fn use(mut p:(const P)[]){let const q=id<(const P)[]>(p)}',
    'fn use(mut p:P?){let const q=id<const P?>(p)}',
    'fn stay<T>(mut x:T)->int=stay<const T>(x)',
    'type Box<T> = class{let value:T?=null} fn use(mut p:Box<const P>){let q=id<Box<const P>>(p)}',
    'fn use(mut p:P){\nlet f=id<const P>\nlet const q=f(p)\n}',
    'type C=class{fn get<T>(mut *x:T)->T=x} fn use(mut c:C,mut p:P){let const q=c.get<const P>(p)}',
    'fn use(mut p:P){let const q=id<const P>(p) let x=1 let y=2 let z=x<y}',
    'fn use(){let f=id<fn()->(const P,P)>}',
])('accepts qualified type arguments: %s', async source => {
    expect((await check(source)).errors).toEqual([]);
});

test.each([
    ['fn use(mut p:P){let const q=id<const P>(p) q.x=2}','TCE481'],
    ['fn use(mut p:P){let const q=id<const const P>(p)}','TCE491'],
    ['fn use(mut p:P[]){let const q=id<(const P)[]>(p)}','TCE021'],
    ['fn use(){let f=id<const (P,P)>}','TCE499'],
    ['fn use(){let f=id<fn(x:const (P,P))->void>}','TCE499'],
    ['fn use(){let f=id<fn()->(const (P,P),P)>}','TCE500'],
    ['fn use(){let f=id<fn()->const (P,P)>}','TCE499'],
    ['type Callback=fn()->const const (P,P)','TCE499'],
])('qualification still reaches semantic diagnostics: %s', async (source,code) => {
    const {errors} = await check(source);
    expect(errors.map(d=>d.code)).toEqual([code]);
});

test.each([
    'fn use(mut p:P){let q=id<const>(p)}',
    'fn use(mut p:P){let q=id<const P(p)}',
    'fn use(mut p:P){let q=id<const P,>(p)}',
])('rejects incomplete qualified type lists: %s', async source => {
    const doc = await language.parseAndValidate(prelude + source);
    expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
});

test('qualified argument edits match clean parsing and diagnostics', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'tc-const-arguments-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const file = path.join(root,'src/main.tc');
    const source = (argument:string) => prelude + `fn use(mut p:P){let q=id<${argument}>(p) q.x=2}`;
    fs.writeFileSync(file,source('P'));
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'const-arguments'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => {
        const doc = services.shared.workspace.LangiumDocuments.getDocument(URI.file(file))!;
        return {parseErrors:doc.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(doc.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))};
    };
    try {
        const incremental = await initialize();
        for (const argument of ['const P','(const P)','const','P','const P','P']) {
            fs.writeFileSync(file,source(argument));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(file)],[]);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            if (argument === 'const') expect(actual.parseErrors.length).toBeGreaterThan(0);
            else {
                expect(actual.parseErrors).toEqual([]);
                expect(actual.diagnostics.filter(d=>d.severity===1).map(d=>d.code)).toEqual(argument==='P'?[]:['TCE481']);
            }
        }
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
