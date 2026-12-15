import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function errors(...lines: string[]) {
    const doc = await setup.parseAndValidate(['type P = struct { n: int }', ...lines].join('\n'));
    return (doc.diagnostics ?? []).filter(d => d.severity === 1)
        .map(d => [d.range.start.line, d.code, d.message]);
}

describe('writes through protected inputs', () => {
    test('a callee can create a protected route through aliased writable inputs', async () => {
        expect(await errors(
            'type Box = struct { v: P }',
            'fn storeFirst(*q: P, mut a: Box, mut b: Box) { a.v = q  b.v.n = 2 }',
            'fn writeFirst(*q: P, mut a: Box, mut b: Box) { b.v.n = 2  a.v = q }',
            'fn unsafe() { let b: Box = {v:{n:0}}  storeFirst({n:1}, b, b) }',
            'fn safe() { let b: Box = {v:{n:0}}  writeFirst({n:1}, b, b) }',
            'fn apart() { storeFirst({n:1}, {v:{n:0}}, {v:{n:0}}) }'
        )).toEqual([[4, 'TCE481', expect.stringContaining('when these arguments alias')]]);
    });

    test('a nested holder may be another argument with a new destination installed during the call', async () => {
        expect(await errors(
            'type Box = struct { v: P }',
            'type Holder = struct { box: Box }',
            'type Outer = struct { inner: Holder }',
            'fn link(mut h: Holder, mut o: Outer, mut *b: Box, mut *y: P) { o.inner.box = b  h.box.v = y }',
            'fn reverse(mut h: Holder, mut o: Outer, mut *b: Box, mut *y: P) { h.box.v = y  o.inner.box = b }',
            'fn safe(q: P) { let o: Outer = {inner:{box:{v:{n:0}}}}  let b: Box = {v:q}  link(o.inner, o, b, {n:1})  b.v.n = 2 }',
            'fn unsafe(q: P) { let o: Outer = {inner:{box:{v:{n:0}}}}  let b: Box = {v:q}  reverse(o.inner, o, b, {n:1})  b.v.n = 2 }'
        )).toEqual([[7, 'TCE481', expect.stringContaining("what parameter 'q' gave")]]);
    });

    test('a definite replacement must precede the write through the other name', async () => {
        expect(await errors(
            'type Box = struct { v: P }',
            'fn after(mut a: Box, mut b: Box, mut *z: P) { b.v = z  a.v.n = 1 }',
            'fn before(mut a: Box, mut b: Box, mut *z: P) { a.v.n = 1  b.v = z }',
            'fn maybe(mut a: Box, mut b: Box, mut *z: P, flag: bool) { if flag { b.v = z }  a.v.n = 1 }',
            'fn safe(mut box: Box, *q: P, mut *z: P) { box.v = q  let alias = box  after(box, alias, z) }',
            'fn unsafe(mut box: Box, *q: P, mut *z: P) { box.v = q  before(box, box, z) }',
            'fn conditional(mut box: Box, *q: P, mut *z: P, flag: bool) { box.v = q  maybe(box, box, z, flag) }'
        )).toEqual([6, 7].map(line => [line, 'TCE481', expect.stringContaining("what parameter 'q' gave")]));
    });

    test('callback handoff respects the result permission of the receiving signature', async () => {
        expect(await errors(
            'type Use<T> = interface { mut fn give(make: fn() -> const T) -> void }',
            'fn readonlyView(p: P, mut u: Use<P>) { u.give(fn() -> P = p) }',
            'fn writableView(p: P, give: fn(fn() -> P) -> void) { give(fn() -> P = p) }',
            'fn getter(make: fn() -> P) { make().n = 1 }'
        )).toEqual([[3, 'TCE481', expect.stringContaining("what parameter 'p' gave")]]);
    });

    test('a known clear replaces the field but keeps a saved alias protected', async () => {
        expect(await errors(
            'type Box = struct { v: P? }',
            'fn clear(mut b: Box) { b.v = null }',
            'fn cleared(p: P) { let b: Box = { v: p }  clear(b)  let q = b.v  if q != null { q.n = 1 } }',
            'fn saved(p: P) { let b: Box = { v: p }  let q = b.v  clear(b)  if q != null { q.n = 1 } }'
        )).toEqual([[4, 'TCE481', expect.stringContaining("what parameter 'p' gave")]]);
    });

    test('a write follows the stored object, including through a helper or a callback result', async () => {
        expect(await errors(
            'fn put(mut xs: P[], *p: P) { xs.push(p) }',
            'fn viaStore(p: P) { let xs: P[] = []  put(xs, p)  xs[0u].n = 1 }',
            'fn viaResult(*p: P, pick: fn(*P) -> P) { pick(p).n = 1 }',
            'fn separate(p: P, pick: fn(P) -> new P) { pick(p).n = 1 }',
            'fn allowed(mut *p: P, pick: fn(*P) -> P) { pick(p).n = 1 }'
        )).toEqual([2, 3].map(line => [line, 'TCE481', expect.stringContaining("what parameter 'p' gave")]));
    });
});

describe('outward references and fresh results', () => {
    test('a parameter may leave through a result, a store, or an indirect call only with permission', async () => {
        expect(await errors(
            'fn identity<T>(*x: T) -> T = x',
            'fn direct(x: P) -> P = identity(x)',
            'fn put(mut dest: P[], *x: P) { dest.push(x) }',
            'fn viaStore(mut dest: P[], x: P) { put(dest, x) }',
            'fn viaCallback(f: fn(*P) -> void, x: P) { f(x) }',
            'fn noFlow(f: fn(P) -> void, x: P) { f(x) }'
        )).toEqual([2, 4, 5].map(line => [line, 'TCE30019', expect.stringContaining('parameter')]));
    });

    test('a starred input still cannot escape through a captured list', async () => {
        const issues = await errors('fn pusher(mut *xs: P[]) -> fn(*P) -> void = fn(*x: P) -> void { xs.push(x) }');
        expect(issues).toContainEqual([1, 'TCE30019', expect.stringContaining('hidden')]);
    });

    test('a new root may contain an input but cannot already have been published', async () => {
        expect(await errors(
            'fn wrap(*x: P) -> new P[] = [x]',
            'fn promise(f: fn() -> new P) -> new P = f()',
            'fn noPromise(f: fn() -> P) -> new P = f()',
            'fn alias(*x: P) -> new P = x',
            'fn published(mut xs: P[]) -> new P { let x: P = { n: 1 }  xs.push(x)  return x }'
        )).toEqual([3, 4, 5].map(line => [line, 'TCE30020', expect.stringContaining('new')]));
    });

    test('receiver flow is explicit on adopted methods', async () => {
        expect(await errors(
            'type M = impl() { fn *self() -> Self = this }',
            'type C = class { impl M() }',
            'type D = class { fn self() -> Self = this }'
        )).toEqual([[3, 'TCE30019', expect.stringContaining('receiver')]]);
    });

    test('a high numbered input keeps its own permission bit', async () => {
        const args = Array.from({ length: 66 }, (_, i) => 'x' + i + ': P').join(', ');
        expect(await errors(
            'fn wide(' + args + ') -> P = x65',
            'fn allowed(' + args.replace('x65:', '*x65:') + ') -> P = x65'
        )).toEqual([[1, 'TCE30019', expect.stringContaining('parameter 66')]]);
    });
});
