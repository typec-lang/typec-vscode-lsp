import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { setupLanguageServices } from './test-utils.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

const language = setupLanguageServices();
async function check(source: string) {
    const doc = await language.parseAndValidate(source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    return {doc, errors:(doc.diagnostics ?? []).filter(d => d.severity === 1)};
}

// Spec §2.6.3: the set of required function instances must remain finite.
describe('expanding generic instantiation', () => {
    test.each([
        ['fn grow<T>(mut x:T)->int=grow<T[]>([x]) fn use()->int=grow(1)', 'grow<T[]>([x])'],
        ['fn grow<T>(mut x:T)->int=grow([x]) fn use()->int=grow(1)', 'grow([x])'],
        ['fn first<T>(mut x:T)->int=second([x]) fn second<U>(mut x:U)->int=first(x)', 'second([x])'],
        ['type Weird<T> =struct{v:T,next:Weird<T[]>?} fn depth<T>(w:Weird<T>)->int{let const n=w.next if n==null{return 0} return 1+depth(n!)}', 'depth(n!)'],
        ['type Wrap<T> = struct{x:T} fn grow<T>(mut x:T)->int=grow<Wrap<T>>({x:x})', 'grow<Wrap<T>>({x:x})'],
        ['fn grow<T>(mut x:T)->int {fn inner()->int=grow([x]) return inner()}', 'grow([x])'],
        ['fn grow<T>(mut x:T)->int {let next=fn()->int=grow([x])\nreturn next()}', 'grow([x])'],
        ['type Box<T> = class{let value:T?=null fn grow(mut x:T)->int=new Box<T[]>().grow([x])}', 'new Box<T[]>().grow([x])'],
        ['fn grow<T>(mut x:T)->int {\nlet next=grow<T[]>\nreturn next([x])\n}', 'next([x])'],
        ['type V<T> = variant{Some(v:T)} fn grow<T>(mut x:T)->int=grow(V.Some(x))', 'grow(V.Some(x))'],
        ['type V<T> = variant{Some(v:T)} fn grow<T>(mut x:T)->int=grow<V.Some<T>>(V.Some(x))', 'grow<V.Some<T>>(V.Some(x))'],
        ['fn first<T>(mut x:T)->int{if x is int{return second<T[]>([])}else{return first<T[]>([])}} fn second<U>(mut x:U)->int=first<U>(x)', 'first<T[]>([])'],
        ['fn bad<T>(mut x:T,n:int)->int{if n is int{return bad<T[]>([],n)}return 0}', 'bad<T[]>([],n)'],
        ['type A=class{} fn first<T>(mut x:T)->int{if x is A{return second<T[]>([])}return 0} fn second<U>(mut x:U)->int=second<U[]>([])', 'second<U[]>([])'],
        ['type I=interface{fn get()->int} type Box<T> = class{let value:T?=null fn get()->int=1} fn grow<T>(mut x:T)->int{if x is I{return grow<Box<T>>(new Box<T>())}return 0}', 'grow<Box<T>>(new Box<T>())'],
        ['fn grow<T>(mut x:T?)->int{if x is int?{return grow<T[]>(null)}return 0}', 'grow<T[]>(null)'],
        ['type Box<T> = class{let value:T?=null} fn grow<T>(mut x:Box<T>)->int{if x is Box<T>{return grow<T[]>(new Box<T[]>())}return 0}', 'grow<T[]>(new Box<T[]>())'],
        ['type A=class{} fn grow<T>(mut x:T)->int{if x is A{return grow<T[]>([])}else{return grow<T[]>([])}}', 'grow<T[]>([])'],
        ['type A=class{} type Wrap<T> = T[]? fn grow<T>(mut x:T)->int{if x is A?{return grow<Wrap<T>>(null)}return 0}', 'grow<Wrap<T>>(null)'],
        ['fn first<T>(mut x:T?)->int{if x is int?{return second<T[]>(null)}return 0} fn second<U>(mut x:U?)->int=first<U>(x)', 'second<T[]>(null)'],
        ['fn stop<T>(mut x:T,flag:bool)->int=0 fn grow<T>(mut x:T,flag:bool)->int{let next=if flag=>grow<T[]> else stop<T[]> return next([],flag)}', 'next([],flag)'],
        ['type A=class{} type Box<T> = class{fn grow(mut x:T?)->int{if x is A?{return new Box<T[]>().grow(null)}return 0}}', 'new Box<T[]>().grow(null)'],
        ['type Alias<T> = Box<T> type Box<T> = class{let value:T?=null fn grow(mut x:T?)->int{if x is int?{return make<T[]>().grow(null)}return 0}} fn make<U>()->Alias<U> =new Box<U>()', 'make<T[]>().grow(null)'],
        ['type Box<T> = class{let value:T?=null fn first(mut x:T)->int=new Box<T[]>().last([x]) fn last(mut x:T)->int=0}', 'new Box<T[]>()'],
        ['type Grower<T> = interface{fn grow()->Grower<T[]>} type Cell<T> = class Grower<T>{let v:T mut fn init(mut *v:T){this.v=v} fn grow()->Grower<T[]> = new Cell<T[]>([this.v])}', 'new Cell<T[]>([this.v])'],
    ])('rejects an infinite chain: %s', async (source, site) => {
        const {doc,errors} = await check(source);
        expect(errors.map(d=>d.code)).toContain('TCE498');
        const diagnostic = errors.find(d=>d.code==='TCE498')!;
        expect(doc.textDocument.getText(diagnostic.range)).toBe(site);
        expect(diagnostic.message).toContain('expanding');
    });

    test.each([
        'fn stay<T>(mut x:T)->int=stay(x) fn use()->int=stay(1)',
        'fn swap<T,U>(mut x:T,mut y:U)->int=swap(y,x) fn use()->int=swap(1,true)',
        'fn reset<T>(mut x:T)->int=reset(1)',
        'fn finite<T,U>(mut x:T,mut y:U)->int=finite<U[],int>([y],1)',
        'fn first<T>(mut x:T)->int=second([x]) fn second<U>(mut x:U)->int=first(1)',
        'type Id<T> =T fn stay<T>(mut x:T)->int=stay<Id<T>>(x)',
        'fn stay<T>(mut x:T)->int=stay<T?>(x)',
        'type Read<T> = const T fn stay<T>(mut x:T)->int=stay<Read<T>>(x)',
        'type Weird<T> =struct{v:T,next:Weird<T[]>?}',
        'type Loop<T> = struct{next:Loop<T>?} fn finite<T>(mut x:T)->int=finite<Loop<T>>({next:null})',
        'type First<T> = struct{next:Second<T>?} type Second<U> = struct{next:First<U>?} fn finite<T>(mut x:T)->int=finite<First<T>>({next:null})',
        'fn finite<T>(mut x:T)->int{if x is int{return finite<T[]>([x])} return 0} fn use()->int=finite(1)',
        'fn finite<T>(mut x:T)->int=if x is int => finite<T[]>([x]) else 0',
        'fn finite<T>(mut x:T)->int{\nlet next=finite<T>\nreturn next(x)\n}',
        'fn finite<T,U>(mut x:T,mut y:U)->int{\nlet next=finite<U[],int>\nreturn next([y],1)\n}',
        'type A=class{} fn finite<T>(mut x:T)->int{if x is A{return finite<T[]>([])}return 0}',
        'type A=class{} fn finite<T>(mut x:T)->int{if x is A{return finite<T[]>([])}return 0} fn use(mut x:A?)->int=finite<A?>(x)',
        'fn first<T>(mut x:T)->int{if x is int{return second<T[]>([])}return 0} fn second<U>(mut x:U)->int=first<U>(x)',
        'type A=class{} fn first<T>(mut x:T)->int{if x is A{return second<T[]>([])}return 0} fn second<U>(mut x:U)->int=first<U>(x)',
        'type A=class{} type Next<T> = T[] fn finite<T>(mut x:T)->int{if x is A{return finite<Next<T>>([])}return 0}',
        'type A=class{} type Box<T> = class{let value:T?=null} fn finite<T>(mut x:T)->int{if x is A{return finite<Box<T>>(new Box<T>())}return 0}',
        'fn finite<T>(mut x:T?)->int{if x is int{return finite<T[]>(null)}return 0}',
        'type A=class{} type Wrap<T> = T[]? fn finite<T>(mut x:T)->int{if x is A{return finite<Wrap<T>>(null)}return 0}',
        'type A=class{} type Box<T> = class{fn finite(mut x:T)->int{if x is A{return new Box<T[]>().finite([])}return 0}}',
        'type A=class{} fn finite<T>(mut x:T)->int{fn next()->int=finite<T[]>([]) if x is A{return next()}return 0}',
        'type Alias<T> = Box<T> type Box<T> = class{let value:T?=null fn finite(mut x:T?)->int{if x is int{return make<T[]>().finite(null)}return 0}} fn make<U>()->Alias<U> =new Box<U>()',
        'type Other<T> = class{let v:T mut fn init(mut *v:T){this.v=v}} type Maker<T> = class{fn make(mut *v:T)->Other<T[]> = new Other<T[]>([v])}',
        'type Keep<T> = class{let next:Keep<T[]>?=null fn *peek()->Keep<T[]>? = this.next}',
    ])('accepts finite specialization or a growing type alone: %s', async source => {
        expect((await check(source)).errors).toEqual([]);
    });
});

test.each(['int','uint','byte','f32','f64','bool'])('basic category %s preserves nullable overlap',async kind=>{
    for(const nullable of [false,true]) {
        const source=`fn grow<T>(mut x:T?)->int{if x is ${kind}${nullable?'?':''}{return grow<T[]>(null)}return 0}`;
        const {doc,errors}=await check(source);
        expect(errors.map(d=>d.code)).toEqual(nullable?['TCE498']:[]);
        if(nullable) {
            expect(errors[0].severity).toBe(1);
            expect(doc.textDocument.getText(errors[0].range)).toBe('grow<T[]>(null)');
        }
    }
});

test('imported generic body and alias edits agree with clean analysis', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-expanding-'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'module.json'),JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root,'src/lib.tc');
    const source = (type: string, body: string) => `type Wrap<T> = ${type}\nfn grow<T>(mut x:T)->int=${body}`;
    fs.writeFileSync(library,source('T','grow(x)'));
    fs.writeFileSync(path.join(root,'src/main.tc'),'from lib import grow\nfn use()->int=grow(1)');
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'expanding'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            diagnostics:(d.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        for (const [type,body,expected] of [
            ['T','grow([x])',['TCE498']],
            ['T','grow(1)',[]],
            ['T','grow<Wrap<T>>(x)',[]],
            ['T[]','grow<Wrap<T>>([x])',['TCE498']],
            ['T','grow<Wrap<T>>(x)',[]],
            ['T','grow(x)',[]],
            ['T[]','if x is int => grow<Wrap<T>>([]) else 0',[]],
            ['T[]?','if x is int? => grow<Wrap<T>>(null) else 0',['TCE498']],
            ['T[]?','if x is int => grow<Wrap<T>>(null) else 0',[]],
            ['T[]?','grow<Wrap<T>>(null)',['TCE498']],
        ] as const) {
            fs.writeFileSync(library,source(type,body));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)],[]);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.diagnostics).filter(d=>d.severity===1).map(d=>d.code).sort()).toEqual([...expected]);
        }
    } finally {
        fs.rmSync(root,{recursive:true,force:true});
    }
});
