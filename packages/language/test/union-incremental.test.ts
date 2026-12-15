import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

test('imported bounds, aliases, summaries and interface results match clean diagnostics after edits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-union-context-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root, 'src/lib.tc');
    const lib = (choice:string, bound:string, body:string, result:string, colors:string) => `
        type A=class{let x:int=1}
        type B=class{let y:int=1}
        type Choice=${choice}
        fn keep(mut *p:Choice)->Choice{${body}}
        fn touch<T:${bound}>(mut p:T){if p is A {p.x=2}}
        type I=interface{fn get()->${result}}
        type Red="red"
        type Colors=${colors}`;
    fs.writeFileSync(library, lib('B','A | B','return p','B','Red | "blue"'));
    fs.writeFileSync(path.join(root,'src/decoy.tc'), 'type A=class{let z:int=0}');
    fs.writeFileSync(path.join(root,'src/main.tc'), `from lib import B,Choice,keep,I,Colors
        fn direct(mut p:Choice){let q=p q.y=2}
        fn result(mut p:Choice){let q=keep(p) q.y=2}
        fn explicit(mut p:Choice){let const q=keep(p)}
        fn throughInterface(i:I){let q:const B=i.get()}
        fn color()->Colors="blue"`);
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'union-context'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            diagnostics:(d.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        expect(snapshot(incremental).flatMap(d=>d.diagnostics).filter(d=>d.severity===1)).toEqual([]);
        for (const [choice,bound,body,result,colors,expected] of [
            ['const B','A | B','return p','const B','Red | "blue"',['TCE481','TCE481']],
            ['B','const A | B','return p','B','Red | "blue"',['TCE481']],
            ['B','A | B','let const q=p return q','B','Red | "blue"',['TCE195','TCE481']],
            ['B','A | B','return new B()','const B','Red | "blue"',[]],
            ['B','A | B','return p','B','Red | "green"',['TCE041']],
            ['B | B','A | B','return p','B','Red | "blue"',['TCE494']],
            ['B','A | B','return p','B','Red | "blue"',[]]
        ] as const) {
            fs.writeFileSync(library, lib(choice,bound,body,result,colors));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)], []);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.diagnostics).filter(d=>d.severity===1).map(d=>d.code).sort()).toEqual([...expected].sort());
        }
    } finally {
        fs.rmSync(root, {recursive:true,force:true});
    }
});
