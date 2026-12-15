import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { setupLanguageServices } from './test-utils.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

const language = setupLanguageServices();
const prelude = `type P=struct{x:int}
type C=class{let x:int=1}
type I=interface{fn x()->int}
type V=variant{Some(x:int),None}
type Handle=opaque
type Ptr=opaque<ptr>
type Color=enum{Red,Blue}
type Verb="get" | "put"
`;
async function check(source:string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return {doc,errors:(doc.diagnostics ?? []).filter(d=>d.severity===1)};
}

test('rejects each illegal component in the audit tuple at its own range', async () => {
    const {doc,errors} = await check('extern lib from "lib"{fn get()->(V,int?)}');
    expect(errors.map(d=>d.code)).toEqual(['TCE301','TCE174']);
    expect(errors.map(d=>doc.textDocument.getText(d.range))).toEqual(['V','int?']);
});

test.each(['int','uint','byte','f32','f64','bool','string','int[]','Color','Verb','Handle','Ptr',
    'string?','int[]?','Ptr?','const (int[])','const (P[])','P','P?','const P'])('accepts ABI type %s as a parameter and tuple result', async type => {
    expect((await check(`extern lib from "lib"{fn get(mut x:${type})->(${type},int)}`)).errors).toEqual([]);
});

test.each(['C','I','V','fn(int)->int','process<int>','channel<int>','sender<int>','receiver<int>',
    'V?','const C'])('rejects non-ABI component %s', async type => {
    const {doc,errors} = await check(`extern lib from "lib"{fn get()->(${type},int)}`);
    expect(errors.map(d=>d.code)).toEqual(['TCE301']);
    expect(doc.textDocument.getText(errors[0].range)).toBe(type);
});

test.each(['int?','bool?','Color?','Handle?','int?[]'])('rejects nullable basic %s in every ABI position', async type => {
    for (const signature of [`fn get(x:${type})->void`,`fn get()->${type}`,`fn get()->(int,${type})`]) {
        const {errors} = await check(`extern lib from "lib"{${signature}}`);
        expect(errors.map(d=>d.code)).toEqual(['TCE174']);
    }
});

test('aliases cannot hide invalid tuple elements or nullable integer handles', async () => {
    const {doc,errors} = await check('type Alias=V type Again=Alias type H=Handle type Maybe=H? extern lib from "lib"{fn get()->(Again,Maybe)}');
    expect(errors.map(d=>d.code)).toEqual(['TCE301','TCE174']);
    expect(errors.map(d=>doc.textDocument.getText(d.range))).toEqual(['Again','Maybe']);
});

test('void is allowed only as a standalone result', async () => {
    expect((await check('extern lib from "lib"{fn get()->void}')).errors).toEqual([]);
    expect((await check('extern lib from "lib"{fn get()->(void,int)}')).errors.map(d=>d.code)).toEqual(['TCE301']);
});

test('nested tuples do not become nested native result signatures', async () => {
    const doc = await language.parseAndValidate('extern lib from "lib"{fn get()->(int,(int,string))}');
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.parserErrors).toEqual([]);
    expect(doc.diagnostics?.filter(d=>d.code==='TCE500').map(d=>d.range.start.character)).toEqual([37]);
    expect(doc.diagnostics?.some(d=>d.code==='TCE301')).toBe(true);
});

test.each([
    ['fn get()', ['TCE496'], ['get']],
    ['fn get(x)->int', ['TCE495'], ['x']],
    ['fn get(x:int=1)->int', ['TCE497'], ['1']],
    ['fn get(x=1)->int', ['TCE497','TCE495'], ['1','x']],
    ['fn get()->int fn get()->int', ['TCE370'], ['get']],
    ['fn get(x:int,x:int)->int', ['TCE083'], ['x']],
] as const)('requires a complete unique C signature: %s', async (signature,codes,ranges) => {
    const {doc,errors} = await check(`extern lib from "lib"{${signature}}`);
    expect(errors.map(d=>d.code)).toEqual(codes);
    expect(errors.map(d=>doc.textDocument.getText(d.range))).toEqual(ranges);
});

test('valid aliases and separate extern namespaces remain accepted', async () => {
    expect((await check('type H=Ptr type Maybe=H? type Buffer=const (byte[]) extern a from "a"{fn get(mut x:Buffer)->(Maybe,Buffer)} extern b from "b"{fn get()->int}')).errors).toEqual([]);
});

test('imported ABI alias edits match a clean full analysis', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ffi-signatures-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root, 'src/lib.tc');
    const lib = (type:string) => `${prelude} type Item=${type}`;
    fs.writeFileSync(library, lib('int'));
    fs.writeFileSync(path.join(root,'src/main.tc'), 'from lib import Item extern native from "lib"{fn get()->(Item,int)}');
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'ffi-signatures'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            diagnostics:(d.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        expect(snapshot(incremental).flatMap(d=>d.diagnostics)).toEqual([]);
        for (const [type,expected] of [
            ['V',['TCE301']], ['int?',['TCE174']], ['const (byte[])',[]],
            ['Ptr?',[]], ['Handle?',['TCE174']], ['int',[]],
        ] as const) {
            fs.writeFileSync(library, lib(type));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)], []);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.diagnostics).filter(d=>d.severity===1).map(d=>d.code)).toEqual(expected);
        }
    } finally {
        fs.rmSync(root, {recursive:true,force:true});
    }
});

test('generic native declarations remain syntax errors', async () => {
    const doc = await language.parseAndValidate('extern lib from "lib"{fn get<T>(x:T)->T}');
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
    expect(doc.diagnostics?.some(d=>d.code==='TCE421')).toBe(true);
});
