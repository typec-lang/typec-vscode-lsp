import {expect,test} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {URI} from 'vscode-uri';
import {createTypeCServices,TypeCNodeFileSystem} from '../src/index.js';
import {DEFAULT_MODULE_JSON} from './workspace-test-utils.js';

test.each(['direct','argument','base-signature'] as const)('imported Self result projections match clean analysis after %s edits',async mode=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-self-views-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library=path.join(root,'src/lib.tc');
    const source=(result:string)=>mode==='direct'?`type I=interface{fn get()->${result}}`:
        mode==='argument'?`type Base<T> = interface{fn get()->T} type I=interface(Base<${result}>) {}`:
        `type Base<T> = interface{fn own()->T fn get()->${result.startsWith('interface')?result:result.replace(/Self/g,'T')}} type I=interface(Base<Self>) {}`;
    fs.writeFileSync(library,source('Self'));
    fs.writeFileSync(path.join(root,'src/main.tc'),'from lib import I\nfn use(i:I){let const _value=i.get()}');
    const initialize=async()=>{
        const services=createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions={validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'self-views'}]);
        return services;
    };
    const snapshot=(services:ReturnType<typeof createTypeCServices>)=>services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            parserErrors:d.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(d.diagnostics??[]).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental=await initialize();
        for(const [result,rejected] of [['fn(Self)->bool',true],['fn()->Self',false],
            ['Self[]',true],['interface{fn eq(x:Self)->bool}',false]] as const) {
            fs.writeFileSync(library,source(result));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)],[]);
            const actual=snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.parserErrors)).toEqual([]);
            expect(actual.flatMap(d=>d.diagnostics).map(d=>[d.code,d.severity]))
                .toEqual(rejected?[['TCE006',1]]:[]);
        }
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
