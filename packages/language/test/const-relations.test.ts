import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

const setup = setupLanguageServices();
const definitions = `
type Point = struct { x:int }
type Big = struct { x:int, y:int }
type Box<T> = struct { item:T }
`;

test('callee and interface qualifier edits agree with clean analysis while the caller stays unchanged', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qualified-contract-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root, 'src/lib.tc');
    const lib = (result: string, method: string) => `type Point=struct{x:int}\nfn produce()->${result} Point={x:1}\ntype Factory=interface{fn get()->${method} Point}`;
    fs.writeFileSync(library, lib('', ''));
    fs.writeFileSync(path.join(root, 'src/main.tc'), 'from lib import Point,produce,Factory\nfn use(){let value:Point=produce()}\nfn fromFactory(mut factory:Factory)->Point=factory.get()');
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = { validation: true };
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{ uri: URI.file(root).toString(), name: 'contracts' }]);
        return services;
    };
    const snapshot = (services: ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d => d.uri.path.startsWith(root)).map(d => ({
            file: d.uri.path.slice(root.length),
            diagnostics: (d.diagnostics ?? []).map(({ code, severity, message, range }) => ({ code, severity, message, range }))
        })).toArray().sort((a, b) => a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        expect(snapshot(incremental).flatMap(d => d.diagnostics).filter(d => d.severity === 1)).toEqual([]);
        for (const [result, method] of [['const', ''], ['', 'const'], ['const', 'const'], ['', '']]) {
            fs.writeFileSync(library, lib(result, method));
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)], []);
            const clean = await initialize();
            const actual = snapshot(incremental);
            expect(actual).toEqual(snapshot(clean));
            const escapes = actual.flatMap(d => d.diagnostics).filter(d => d.code === 'TCE195');
            const returns = escapes.filter(d => d.message.startsWith('Function return type mismatch'));
            expect(escapes.length - returns.length).toBe(Number(result !== ''));
            expect(returns.length).toBe(Number(method !== ''));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

async function errors(source: string) {
    const doc = await setup.parseAndValidate(definitions + source);
    await setup.services.shared.workspace.DocumentBuilder.build([doc], { validation: true });
    expect(doc.parseResult.parserErrors).toEqual([]);
    return (doc.diagnostics ?? []).filter(d => d.severity === 1);
}

test('a qualified slot remains replaceable while a write through it reports const-write', async () => {
    const diagnostics = await errors('fn f(mut b:Box<const Point>) { b.item={x:1} b.item.x=2 }');
    expect(diagnostics.map(d => d.code)).toEqual(['TCE481']);
    expect(diagnostics[0].message).toContain('b.item');
    expect(diagnostics[0].message).toContain('const (Point)');
});

describe('qualified storage and access', () => {
    test.each([
        ['readonly identity through nested aliases', 'type A=Point[] type A2=A type L=const A2 type R=const (const Point[]) fn f(mut *xs:L[])->R[]=xs'],
        ['readonly literal scalar context', 'type FloatPoint=struct{x:f64} fn f()->const FloatPoint={x:1}'],
        ['qualified target alias', 'type Read=const Point fn f(mut *p:Point)->Read=p'],
        ['qualified target alias construction', 'type Read=const Point fn f()->Read={x:1}'],
        ['qualified nested target alias', 'type Read=const Point type Alias=Read fn f(mut *p:Point)->Alias=p'],
        ['generic readonly formal inference', 'fn read<T>(p:const T) {} fn use(mut p:Point) { read(p) }'],
        ['generic qualified mut substitution', 'fn keep<T>(mut *p:T)->T=p fn use(mut p:const Point) { let const q = keep(p) }'],
        ['readonly array spread', 'fn f(mut *a:const (Point[]))->const Point[] = [...a]'],
        ['readonly array iteration copies scalar', 'fn f(mut a:const (Point[])) { foreach p in a { let x=p.x x=2 } }'],
        ['readonly array qualifier cast', 'fn f(mut *a:const Point[])->const (Point[]) = a as const (Point[])'],
        ['readonly cast', 'fn f(mut *p:Point)->const Point = p as const Point'],
        ['permission preserving cast', 'type C=class{let x:int=1} fn f(mut *c:const C)->const C = c as C'],
        ['permission preserving checked cast', 'type C=class{let x:int=1} fn f(mut *c:const C)->const C? = c as? C'],
        ['mutable array to readonly', 'fn f(mut *a:Point[]) -> const (Point[]) = a'],
        ['qualified elements to readonly', 'fn f(mut *a:const Point[]) -> const (Point[]) = a'],
        ['readonly normalization', 'fn f(mut *a:const (const Point[])) -> const (Point[]) = a'],
        ['empty readonly array', 'fn f() -> const (Point[]) = []'],
        ['explicit receiving annotation', 'fn f(mut p:const Point) { let q:const Point = p q = p }'],
        ['unannotated binding takes the const type', 'fn f(mut p:const Point) { let q = p q = p }'],
        ['qualified generic slot replacement', 'fn f(mut b:Box<const Point>, mut *p:const Point) { b.item = p }'],
        ['qualified array slot replacement', 'fn f(mut a:const Point[], mut *p:const Point) { a[0u] = p }'],
        ['copied field', 'fn f(mut p:const Point) { let x = p.x x = 2 }'],
        ['copied element', 'fn f(mut a:const (int[])) { let x = a[0u] x = 2 }'],
        ['retained explicit element permission', 'fn f(mut p:const Point) { let a = [p] let q:const Point = a[0u] }'],
        ['qualified literal slot', 'fn f(mut *p:const Point) -> Box<const Point> = {item:p}'],
        ['covariant reference result', 'fn f(mut *cb:fn()->Point) -> fn()->const Point = cb'],
        ['contravariant reference parameter', 'fn f(mut *cb:fn(p:const Point)->void) -> fn(p:Point)->void = cb']
    ])('accepts %s', async (_name, source) => {
        expect(await errors(source)).toEqual([]);
    });

    test.each([
        ['readonly array cast widening', 'fn f(mut a:const (Big[]))->const (Point[]) = a as Point[]'],
        ['readonly checked array cast widening', 'fn f(mut a:const (Big[]))->const (Point[])? = a as? Point[]'],
        ['checked cast escape', 'type C=class{let x:int=1} fn f(mut *c:const C)->C? = c as? C'],
        ['type test escape', 'type C=class{let x:int=1} fn f(mut c:const C)->C { if c is C { return c } throw \"no\" }'],
        ['readonly array spread escape', 'fn f(mut *a:const (Point[]))->Point[] = [...a]'],
        ['readonly array iteration write', 'fn f(mut a:const (Point[])) { foreach p in a { p.x=2 } }'],
        ['writable element qualification', 'fn f(mut a:Point[]) -> const Point[] = a'],
        ['writable element removal', 'fn f(mut *a:const Point[]) -> Point[] = a'],
        ['readonly element shape widening', 'fn f(mut a:Big[]) -> const (Point[]) = a'],
        ['readonly array removal', 'fn f(mut *a:const (Point[])) -> Point[] = a'],
        ['qualified generic referent write', 'fn f(mut b:Box<const Point>) { b.item.x = 2 }'],
        ['qualified array referent write', 'fn f(mut a:const Point[]) { a[0u].x = 2 }'],
        ['deep field write', 'fn f(mut b:const Box<Point>) { b.item.x = 2 }'],
        ['readonly element write', 'fn f(mut a:const (int[])) { a[0u] = 2 }'],
        ['mutable assignment escape', 'fn f(mut p:const Point, mut q:Point) { q = p }'],
        ['reference result removes permission', 'fn f(mut *cb:fn()->const Point) -> fn()->Point = cb'],
        ['reference parameter strengthens permission', 'fn f(mut *cb:fn(p:Point)->void) -> fn(p:const Point)->void = cb']
    ])('rejects %s', async (_name, source) => {
        expect((await errors(source)).length).toBeGreaterThan(0);
    });
});

describe('qualified generic contracts', () => {
    const contracts = `
        type Holder<T> = class {
            let item:T
            mut fn init(mut *item:T) { this.item=item }
            fn *get()->T = this.item
            mut fn apply(cb:fn(mut x:T)->void) { cb(this.item) }
        }
        type Has<T> = interface { fn *get()->T }
    `;
    test.each([
        ['returned alias with qualified receiver binding', 'fn f(mut h:const Holder<Point>) { let p:const Point=h.get() }'],
        ['returned alias with unannotated binding', 'fn f(mut h:const Holder<Point>) { let p=h.get() }'],
        ['fresh result from readonly receiver', 'type Maker=class{fn fresh()->Point={x:1}} fn f(mut m:const Maker){let p=m.fresh() p.x=2}'],
        ['nominal identity', 'fn f(mut *h:const Holder<Point>)->const Holder<Point> = h'],
        ['interface generic result', 'fn f(mut *h:Holder<const Point>)->Has<const Point> = h'],
        ['class slot replacement', 'fn f(mut h:Holder<const Point>, mut *p:const Point) { h.item=p }'],
        ['qualified initializer', 'fn f(mut p:const Point) { let h=new Holder<const Point>(p) }'],
        ['qualified callback substitution', 'fn f(mut h:Holder<const Point>, cb:fn(mut x:const Point)->void) { h.apply(cb) }'],
        ['copied generic normalization', 'type Read<T> =const T fn f(mut x:Read<int>)->int=x'],
        ['recursive qualified identity', 'type A<T> =struct{value:const T,next:A<T[]>?} type B<T> =struct{value:const T,next:B<T[]>?} fn f(mut *a:A<Point>[])->B<Point>[]=a'],
        ['readonly implementation slot', 'type Read=impl(const item:const Point){fn touch(){}} type Host=class{let item:Point mut fn init(mut *p:Point){this.item=p} impl Read(item)}'],
        ['writable implementation qualified slot', 'type Write=impl(item:const Point){fn touch(){}} type Host=class{let item:const Point mut fn init(mut *p:const Point){this.item=p} impl Write(item)}']
    ])('accepts %s', async (_name, source) => {
        expect(await errors(contracts + source)).toEqual([]);
    });
    test.each([
        ['nominal argument qualification', 'fn f(mut h:const Holder<Point>)->const Holder<const Point> = h'],
        ['interface result permission removal', 'fn f(mut *h:Holder<const Point>)->Has<Point> = h'],
        ['class referent mutation', 'fn f(mut h:Holder<const Point>) { h.item.x=2 }'],
        ['outer qualification deep access', 'fn f(mut h:const Holder<Point>) { h.item.x=2 }'],
        ['callback parameter permission removal', 'fn f(mut h:Holder<const Point>, cb:fn(mut x:Point)->void) { h.apply(cb) }'],
        ['recursive qualifier mismatch', 'type A<T> =struct{value:const T,next:A<T[]>?} type B<T> =struct{value:T,next:B<T[]>?} fn f(mut *a:A<Point>[])->B<Point>[]=a'],
        ['writable implementation qualifier mismatch', 'type Write=impl(item:const Point){fn touch(){}} type Host=class{let item:Point mut fn init(mut *p:Point){this.item=p} impl Write(item)}']
    ])('rejects %s', async (_name, source) => {
        expect((await errors(contracts + source)).length).toBeGreaterThan(0);
    });
});

describe('explicit qualification feeds existing return summaries', () => {
    const keeper = `type Keeper=class {
        let item:Point
        mut fn init(mut *p:Point) { this.item=p }
        fn *mixed(flag:bool)->Point { if flag {return this.item} return {x:1} }
        fn *loop(flag:bool)->Point { let p=this.item while flag {p=this.item break} return p }
        fn *recur(n:int)->Point { if n==0 {return this.item} return this.recur(n-1) }
    }`;
    test.each(['mixed(true)', 'loop(true)', 'recur(2)'])('propagates receiver permission through %s', async call => {
        expect(await errors(keeper + `fn f(mut k:Keeper) {let p=k.${call} p.x=2}`)).toEqual([]);
        expect(await errors(keeper + `fn f(mut k:const Keeper) {let p:const Point=k.${call}}`)).toEqual([]);
        const rejected = await errors(keeper + `fn f(mut k:const Keeper) {let p=k.${call} p.x=2}`);
        expect(rejected.map(d => d.code)).toEqual(['TCE481']);
    });
    test('known lambda retains the qualified capture through a returned alias', async () => {
        const source = keeper + 'fn f(mut k:const Keeper) { let get=fn()->const Point=k.mixed(true) let p=get() p.x=2 }';
        expect((await errors(source)).map(d => d.code)).toContain('TCE481');
        expect(await errors(source.replace(' p.x=2', ''))).toEqual([]);
        expect((await errors(source.replace('->const Point', '->Point').replace(' p.x=2', ''))).map(d => d.code)).toEqual(['TCE195']);
    });
});
