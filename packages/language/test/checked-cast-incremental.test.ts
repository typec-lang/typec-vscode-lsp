import {expect,test} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {URI} from 'vscode-uri';
import {createTypeCServices,TypeCNodeFileSystem} from '../src/index.js';
import {DEFAULT_MODULE_JSON} from './workspace-test-utils.js';

test('imported cast bodies and argument aliases match clean analysis after edits',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-cast-instances-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library=path.join(root,'src/lib.tc');
    const source=(type:string,body:string)=>`type Value=${type}\nfn cast<T>(*x:T)->T?=${body}`;
    fs.writeFileSync(library,source('opaque','x as? T'));
    fs.writeFileSync(path.join(root,'src/main.tc'),'from lib import Value,cast\nfn use(h:Value)->Value?{let f=cast<Value> return f(h)}');
    const initialize=async()=>{
        const services=createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions={validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'cast-instances'}]);
        return services;
    };
    const snapshot=(services:ReturnType<typeof createTypeCServices>)=>services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            parserErrors:d.parseResult.parserErrors.map(e=>e.message),
            diagnostics:(d.diagnostics??[]).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental=await initialize();
        for(const [type,body,rejected] of [['opaque','x',false],['opaque','x as? T',true],
            ['int','x as? T',false],['opaque','x as? T',true],
            ['opaque','if x is int => x as? T else null',false],
            ['opaque','if x is int => null else x as? T',true],
            ['opaque','if x is int => x as? T else null',false],
            ['opaque','x as? T',true]] as const) {
            fs.writeFileSync(library,source(type,body));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)],[]);
            const actual=snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.parserErrors)).toEqual([]);
            expect(actual.flatMap(d=>d.diagnostics).map(d=>[d.code,d.severity]))
                .toEqual(rejected?[['TCE160',1]]:[]);
        }
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
