import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI, AstUtils } from 'langium';
import { describe, expect, test } from 'vitest';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import * as ast from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

const language = setupLanguageServices();
const prelude = `type I=interface{fn x()->int}
type A=class{fn x()->int=1}
type B=class{let y:int=1 fn x()->int=1}
type P=struct{x:int}
`;
async function check(source:string) {
    const doc = await language.parseAndValidate(prelude + source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    const errors = (doc.diagnostics ?? []).filter(d=>d.severity===1);
    return { doc, errors };
}

// Spec §§2.9.2, 3.4.4: every reachable value path must fit the result.
describe('legal coalescing common types', () => {
    test('rejects the audit escape at the incorrect return promise', async () => {
        const {doc,errors} = await check('fn bad(p:I?)->B=p ?? new B()\nfn use()->int=bad(new A()).y');
        expect(errors.map(d=>d.code)).toEqual(['TCE041']);
        expect(doc.textDocument.getText(errors[0].range)).toBe('p ?? new B()');
    });
    test.each([
        'fn f(*p:I?)->I=p ?? new B()',
        'fn f(*p:B?,*q:I)->I=p ?? q',
        'fn f(*p:A?,*q:B)=p ?? q fn use(mut p:A?,mut q:B)->int=f(p,q).x()',
        'fn f(*p:B?,*q:A)=p ?? q fn use(mut p:B?,mut q:A)->int=f(p,q).x()',
        'fn f(*p:{x:int,y:int}?,*q:{x:int,z:int})->{x:int}=p ?? q',
        'fn f(*p:{x:int,z:int}?,*q:{x:int,y:int})->{x:int}=p ?? q',
        'fn f(p:int?)->int=p ?? 2',
        'fn f(p:uint?)->uint=p ?? 0',
        'fn f(p:int?,q:int?)->int?=p ?? q',
        'fn f(p:int?,q:int?)->int=p ?? q ?? 0',
        'type Maybe=int? type Alias=Maybe fn f(p:Alias)->int=p ?? 0',
        'fn f(p:int?)->int=p ?? throw "missing"',
        'fn f()->int=null ?? 2',
        'fn f(mut *p:int[]?,mut *q:int[])->int[]=p ?? q',
        'prototype P{fn read()->int=1} fn f(mut p:P?)->int=(p ?? {x:1}).read()',
        'fn f<T>(*p:T,*q:T)->T=p ?? q',
        'fn f(*p:P?)->P=p ?? {x:1} fn use(mut p:P?){let q=f(p) q.x=2}',
    ])('accepts a safe result: %s', async source => {
        expect((await check(source)).errors).toEqual([]);
    });
    test.each([
        'fn f(p:int?)=p ?? "s"',
        'fn f(p:int?)=p ?? 2.5',
        'fn f(p:int?,q:uint)=p ?? q',
        'fn f(p:uint?,q:int)=p ?? q',
        'fn f(p:{x:int}?,q:{y:int})=p ?? q',
        'fn f(p:int[]?,q:uint[])=p ?? q',
        'type C=class{fn z()->int=1} fn f(p:A?,q:C)=p ?? q',
    ])('rejects paths with no common type: %s', async source => {
        const {doc,errors} = await check(source);
        expect(errors.map(d=>d.code)).toEqual(['TCE471']);
        expect(doc.textDocument.getText(errors[0].range)).toBe('p ?? ' + source.split('p ?? ')[1]);
    });
    test.each([
        'fn f(mut p:const P?,mut q:P){let const r=p ?? q}',
        'fn f(mut p:P?,mut q:const P){let const r=p ?? q}',
        'fn f(mut *p:const P?,mut *q:P)->const P=p ?? q',
        'fn f(mut *p:P?,mut *q:const P)->const P=p ?? q',
        'fn f(mut p:const P?){let n=p?.x ?? 0 n=2}',
    ])('accepts explicit const and basic copies: %s', async source => {
        expect((await check(source)).errors).toEqual([]);
    });
    test('keeps the nonnullable left type and warns on the unused fallback', async () => {
        const {doc,errors} = await check('fn f(p:int)->int=p ?? "unused"');
        expect(errors).toEqual([]);
        expect(doc.diagnostics?.map(d=>d.code)).toEqual(['TCW041']);
        expect(doc.textDocument.getText(doc.diagnostics![0].range)).toBe('?? "unused"');
    });
    test('qualified common type survives inference and rejects writes', async () => {
        const {doc,errors} = await check('fn f(mut p:const P?,mut q:P){let const r=p ?? q r.x=2}');
        expect(errors.map(d=>d.code)).toEqual(['TCE481']);
        const binary = AstUtils.streamAllContents(doc.parseResult.value).find(n=>ast.isBinaryExpression(n) && n.op==='??');
        expect(binary).toBeDefined();
        expect(language.typeProvider.getType(binary!).toString()).toContain('const');
    });
});

// A const wrapper does not make a nullable generic instance nonnullable.
test('rejects an unrelated fallback behind a qualified type parameter', async () => {
    const {errors} = await check('type MaybeA=A? fn bad<T>(p:const T,q:B)->const T=p ?? q fn use(mut q:B){let const a=bad<MaybeA>(null,q) if a!=null{let n=a.x()}}');
    expect(errors.map(d=>d.code)).toEqual(['TCE471']);
});

test.each([
    'fn f<T>(*p:const T,*q:const T)->const T=p ?? q',
    'fn f(mut p:P?){let const q:const P={x:1} let const r=p ?? q}',
    'fn f(mut p:const (P[])?,mut q:P[]){let const r=p ?? q}',
    'fn f(mut p:P[]?,mut q:const (P[])){let const r=p ?? q}',
    'fn f(mut *p:I?,mut *q:B?)->I?=p ?? q',
    'fn f(mut *p:B?,mut *q:I?)->I?=p ?? q',
    'type Maybe=P? type Alias=Maybe prototype P{fn read()->int=1} fn f(mut p:Alias)->int=(p ?? {x:1}).read()',
    'fn f(mut p:P){let q=null ?? p q.x=2}',
])('preserves qualification and definite short-circuit results: %s', async source => {
    expect((await check(source)).errors).toEqual([]);
});

test('callee and qualifier edits yield the same diagnostics as clean analysis', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-coalescing-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root, 'src/lib.tc');
    const lib = (type:string, body:string) => `${prelude} type Input=${type}
        fn choose(mut *p:Input?,mut *q:B)=${body}`;
    fs.writeFileSync(library, lib('B','p ?? q'));
    fs.writeFileSync(path.join(root,'src/main.tc'), `from lib import Input,B,choose
        fn use(mut *p:Input?,mut *q:B)->B=choose(p,q)`);
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = {validation:true};
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{uri:URI.file(root).toString(),name:'coalescing'}]);
        return services;
    };
    const snapshot = (services:ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d=>d.uri.path.startsWith(root)).map(d=>({file:d.uri.path.slice(root.length),
            diagnostics:(d.diagnostics ?? []).map(({code,severity,message,range})=>({code,severity,message,range}))
        })).toArray().sort((a,b)=>a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        expect(snapshot(incremental).flatMap(d=>d.diagnostics)).toEqual([]);
        for (const [type,body,expected] of [
            ['I','p ?? q',['TCE041']],
            ['const B','p ?? q',['TCE195']],
            ['B','p ?? q',[]],
            ['I','q',[]],
            ['I','p ?? q',['TCE041']],
            ['B','p ?? q',[]],
        ] as const) {
            fs.writeFileSync(library, lib(type,body));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)], []);
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(await initialize()));
            expect(actual.flatMap(d=>d.diagnostics).filter(d=>d.severity===1).map(d=>d.code).sort()).toEqual([...expected].sort());
        }
    } finally {
        fs.rmSync(root, {recursive:true,force:true});
    }
});

test.each([
    'fn f(mut *p:const (A[])?,mut *q:(const A)[])->const (A[])=p ?? q',
    'fn f(mut *p:(const A)[]?,mut *q:const (A[]))->const (A[])=p ?? q',
])('accepts builtin class coalescing and identical readonly array normalization: %s', async source => {
    expect((await check(source)).errors).toEqual([]);
});

// The analysis of permissions reads `p ?? q` as either side, as the compiler's does.
test.each([
    'fn f(mut p:P,mut q:const P?){let r=p ?? q r.x=2}',
    'fn f(mut p:B,mut q:const B){let r=p ?? q r.y=2}',
])('a write through a coalescing with a const side is mutability.const-write: %s', async source => {
    expect((await check(source)).errors.map(d=>d.code)).toEqual(['TCE481']);
});

test.each([
    'fn f(mut p:const (A[])?,mut q:B[])=p ?? q',
    'fn f(mut p:(const A)[]?,mut q:A[])=p ?? q',
    'fn f(mut p:const {x:A}?,mut q:{x:B})=p ?? q',
])('does not widen nested storage types: %s', async source => {
    expect((await check(source)).errors.map(d=>d.code)).toEqual(['TCE471']);
});
