import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    return { errors, found: errors.map(d => `${d.range.start.line}:${d.code}`) };
}

function dump(errors: { code?: unknown; message: string; range: { start: { line: number } } }[]): string {
    return JSON.stringify(errors.map(e => [e.code, e.range.start.line, e.message]));
}

describe('spawn entries (2.9.26, 3.1.23)', () => {
    test('a method call, a call operator or a builtin method is process.spawn-method', async () => {
        const { errors, found } = await check([
            'type Doubler = class { mut fn init() {}  fn ()(x: int) -> int = x * 2 }',
            'type Counter = class { let n: int  mut fn init() { this.n = 5 }  fn get() -> int = this.n  static fn make(x: int) -> int = x }',
            'type Pt = struct { x: int, f: fn(k: int) -> int }',
            'namespace mathx { fn twice(x: int) -> int = x * 2 }',
            'fn twice(x: int) -> int = x * 2',
            'fn main() -> int {',
            '    let d = new Doubler()',
            '    let k = new Counter()',
            '    let a = spawn d(3)',
            '    let b = spawn k.get()',
            '    let c = spawn Counter.make(1)',
            '    let t = spawn twice(3)',
            '    let e = spawn t.pid()',
            '    let pt: Pt = { x: 2, f: twice }',
            '    let f = spawn pt.f(3)',
            '    let g = spawn mathx.twice(3)',
            '    let h = spawn (fn() -> int = k.get())()',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['8:TCE540', '9:TCE540', '10:TCE540', '12:TCE540']);
    });

    test('a tuple result, an extern or a coroutine function is process.invalid-entry', async () => {
        const { errors, found } = await check([
            'extern mylib from "mylib" = { fn take(a: int, b: int) -> int }',
            'fn pair() -> (int, int) = (1, 2)',
            'cfn gen() -> int { yield 1  return 2 }',
            'fn main() -> int {',
            '    let t = spawn pair()',
            '    let t2 = spawn (fn() -> (int, int) = pair())()',
            '    let x = spawn mylib.take(1, 2)',
            '    let x2 = spawn (fn() -> int = mylib.take(1, 2))()',
            '    let g = spawn gen()',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['4:TCE271', '5:TCE271', '6:TCE271', '8:TCE271']);
    });
});

describe('status-paired results (3.10.3)', () => {
    const head = 'from std.concurrent.primitives import ChannelStatus, ProcessStatus\nfn other() -> ChannelStatus = ChannelStatus.Ok\n';

    test('a proven Ok status makes the result usable', async () => {
        const { errors } = await check(head + [
            'fn a(ch: channel<int>) -> int { let (v, st) = ch.recv()  if st == ChannelStatus.Ok { return v }  return 0 }',
            'fn b(rx: receiver<int>) -> int { let (v, st) = rx.tryRecv()  if st != ChannelStatus.Ok { return 0 }  return v }',
            'fn c(ch: channel<int>) -> int { let n = 0  while true { let (v, st) = ch.recv()  if st != ChannelStatus.Ok { break }  n = n + v }  return n }',
            'fn d(ch: channel<int>, p: process<int>) -> int { let (x, s1) = ch.recv()  let (y, s2) = p.await()  if s1 == ChannelStatus.Ok && s2 == ProcessStatus.Ok { return x + y }  return 0 }',
            'fn e(ch: channel<int>) -> int { let (v, st) = ch.recv()  let copy = st  if copy == ChannelStatus.Ok { return v }  return 0 }',
            'fn f(ch: channel<int>) -> int { let (v, st) = ch.recv()  return match st { ChannelStatus.Ok => v, _ => 0 } }',
            'fn g(ch: channel<int>) -> int { let (v, st) = ch.recv()  if st != ChannelStatus.Ok { return 0 }  st = other()  return v }',
            'fn h(ch: channel<int>) -> int { let (v, st) = ch.recv()  v = 3  return v }',
            'fn i(ch: channel<int>) -> int { let kept = ChannelStatus.Closed  let n = 0  while n < 3 { let (v, st) = ch.recv()  kept = st  if kept == ChannelStatus.Ok { n = n + v }  n = n + 1 }  return n }'
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a result used without its own Ok status is concurrency.unchecked-result', async () => {
        const { errors, found } = await check(head + [
            'fn a(ch: channel<int>) -> int { let (v, st) = ch.recv()  return v }',
            'fn b(ch: channel<int>) -> int { let (v, st) = ch.recv()  if st == ChannelStatus.Closed { return v }  return 0 }',
            'fn c(a: channel<int>, b: channel<int>) -> int { let (x, s1) = a.recv()  let (y, s2) = b.recv()  if s2 == ChannelStatus.Ok { return x }  return 0 }',
            'fn d(ch: channel<int>) -> int { let (v, st) = ch.recv()  st = other()  if st == ChannelStatus.Ok { return v }  return 0 }',
            'fn e(ch: channel<int>, f: bool) -> int { let (v, st) = ch.recv()  if f { if st != ChannelStatus.Ok { return 0 } }  return v }',
            'fn g(ch: channel<int>) -> int { let (v, _) = ch.recv()  return v }',
            'fn h(ch: channel<int>) -> int { let (v, st) = ch.recv()  let f = fn() -> int = v  return f() }',
            'fn i(ch: channel<int>) -> int { let kept = ChannelStatus.Closed  let n = 0  while n < 3 { let (v, st) = ch.recv()  if kept == ChannelStatus.Ok { return v }  kept = st  n = n + 1 }  return 0 }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['2:TCE545', '3:TCE545', '4:TCE545', '5:TCE545', '6:TCE545', '7:TCE545', '8:TCE545', '9:TCE545']);
    });

    test('only the case Ok of the status enum proves a result: a field, a local or another enum of that name does not', async () => {
        const { errors, found } = await check([
            'type St = struct { n: int }',
            'type ChannelStatus = enum { Bad, Empty, Ok }',
            'type ProcessStatus = enum { Running, Ok }',
            'fn a(c: channel<St>) -> int { let (v, st) = c.tryRecv()  if st == ChannelStatus.Ok { return v.n }  return 0 }',
            'fn b(p: process<St>) -> int { let (v, st) = p.await()  if st == ProcessStatus.Ok { return v.n }  return 0 }',
            'fn c(c: channel<St>, d: channel<St>) -> int { let (w, other) = d.tryRecv()  let holder = { Ok: other }  let (v, st) = c.tryRecv()  if st == holder.Ok { return v.n }  return 0 }',
            'fn d(c: channel<St>, d: channel<St>) -> int { let (w, other) = d.tryRecv()  let ProcessStatus = { Ok: other }  let (v, st) = c.tryRecv()  if st == ProcessStatus.Ok { return v.n }  return 0 }',
            'fn e(c: channel<St>) -> int { let (v, st) = c.tryRecv()  return match st { ChannelStatus.Ok => v.n, _ => 0 } }'
        ].join('\n'));
        expect(found.filter(f => f.endsWith('TCE545')), dump(errors)).toEqual(['3:TCE545', '4:TCE545', '5:TCE545', '6:TCE545', '7:TCE545']);
    });

    test('the case Ok of the imported status enum proves it, in a comparison and in a match arm', async () => {
        const { errors } = await check(head + [
            'type St = struct { n: int }',
            'fn a(c: channel<St>) -> int { let (v, st) = c.tryRecv()  if st == ChannelStatus.Ok { return v.n }  return match st { ChannelStatus.Ok => v.n, _ => 0 } }',
            'fn b(p: process<St>) -> int { let (v, st) = p.await()  if ProcessStatus.Ok == st { return v.n }  return 0 }'
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });
});

describe('inbox receive ends (3.10.5)', () => {
    const head = [
        'from std.concurrent.primitives import ChannelStatus',
        'fn take(rx: inbox<int>) -> int { let (v, st) = rx.recv()  return if st == ChannelStatus.Ok => v else 0 }',
        'fn keep(rx: inbox<int>) -> inbox<int> = rx',
        'fn hand(rx: inbox<int>) -> process<int> = spawn take(rx)',
        'fn dup<T>(x: T) -> T = x',
        'fn twice(a: inbox<int>, b: inbox<int>) {}'
    ].join('\n') + '\n';

    test('passing the end on transfers it once, on every path', async () => {
        const { errors, found } = await check(head + [
            'fn a(f: bool) -> int { let (tx, rx) = inbox<int>(4u)  if f { return take(rx) }  let (v, st) = rx.tryRecv()  return 0 }',
            'fn b() -> int { let (tx, rx) = inbox<int>(4u)  let r2 = keep(rx)  let w = spawn take(r2)  return 0 }',
            'fn c() { let i = 0  while i < 3 { let (tx, rx) = inbox<int>(4u)  let a = take(rx)  i = i + 1 } }',
            'fn d(f: bool) { let (tx, rx) = inbox<int>(4u)  if f { let a = take(rx) }  let (v, st) = rx.tryRecv() }',
            'fn e() { let (tx, rx) = inbox<int>(4u)  let i = 0  while i < 3 { let a = take(rx)  i = i + 1 } }',
            'fn g() { let (tx, rx) = inbox<int>(4u)  twice(rx, rx) }',
            'fn h() { let (tx, rx) = inbox<int>(4u)  let a = dup(rx) }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['9:TCE543', '10:TCE543', '11:TCE543', '12:TCE543']);
    });

    test('an end is not sent, stored or captured', async () => {
        const { errors, found } = await check(head + [
            'fn a(ch: channel<int>) {',
            '    let (tx, rx) = inbox<int>(8u)',
            '    let f = fn() -> int = take(rx)',
            '    let arr = [rx]',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['8:TCE543', '9:TCE543']);
    });

    test('a claimed end does not go to another process', async () => {
        const { errors, found } = await check(head + [
            'fn a() { let (tx, rx) = inbox<int>(4u)  let (v, st) = rx.tryRecv()  let w = spawn take(rx) }',
            'fn b(f: bool) { let (tx, rx) = inbox<int>(4u)  if f { let (v, st) = rx.tryRecv() }  let w = spawn take(rx) }',
            'fn c() { let (tx, rx) = inbox<int>(4u)  let (v, st) = rx.tryRecv()  let w = hand(rx) }',
            'fn d() { let (tx, rx) = inbox<int>(4u)  let (v, st) = rx.tryRecv()  let r2 = rx  let w = spawn take(r2) }',
            'fn e() { let (tx, rx) = inbox<int>(4u)  select { v << rx { } _ { } }  let w = spawn take(rx) }',
            'fn g(f: bool) { let (tx, rx) = inbox<int>(4u)  if f { select { v << rx { } _ { } }  return }  let w = spawn take(rx) }',
            'fn h() { let (tx, rx) = inbox<int>(4u)  let (v, st) = rx.tryRecv()  let r2 = keep(rx)  let w = spawn take(r2) }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['6:TCE544', '7:TCE544', '8:TCE544', '9:TCE544', '10:TCE544', '12:TCE544']);
    });
});

describe('channel builder captures and reach (3.10.3)', () => {
    test('a captured outer value is lightweight', async () => {
        const { errors, found } = await check([
            'type Point = struct { x: int, y: int }',
            'type Line = struct { from: Point, to: Point }',
            'type Labeled = struct { id: int, name: string, note: string? }',
            'type Counter = class { let n: int  mut fn init() { this.n = 0 } }',
            'type R = class { let v: int  mut fn init() { this.v = 1 }  fn b(ch: channel<int>) { with ch.send { return this.v } } }',
            'fn main() -> int {',
            '    let a = [1]',
            '    let c = channel<int[]>(1)',
            '    with c.send { return a }',
            '    let text = "t"',
            '    let s = channel<string>(1)',
            '    with s.send { return text }',
            '    let outer: Labeled = { id: 1, name: "one", note: null }',
            '    let l = channel<Labeled>(1)',
            '    with l.send => outer',
            '    let line: Line = { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } }',
            '    let lc = channel<Line>(1)',
            '    with lc.send { return line }',
            '    let counter = new Counter()',
            '    let cc = channel<int>(1)',
            '    with cc.send { return counter.n }',
            '    with cc.send { let own = new Counter()  return own.n }',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['4:TCE34023', '8:TCE34023', '17:TCE34023', '20:TCE34023']);
    });

    test('a builder runs only code known when compiling', async () => {
        const { errors, found } = await check([
            'type Get = interface { fn get() -> int }',
            'type C = class Get { let n: int  mut fn init(n: int) { this.n = n }  fn get() -> int = this.n }',
            'let const G: string = "s"',
            'let const N: int = 3',
            'type K = class { let f: int  mut fn init(a: int) { if G == G { this.f = a } else { this.f = 0 } } }',
            'type M = class { let f: int  mut fn init(a: int) { this.f = a + N } }',
            'fn dflt() -> int { let g: Get = new C(1)  return g.get() }',
            'fn withDefault(a: int, b: int = dflt()) -> int = a + b',
            'fn work() -> int = 1',
            'fn main() -> int {',
            '    let ch = channel<int>(1u)',
            '    with ch.send { let g: Get = new C(4)  return g.get() }',
            '    with ch.send { let c = new C(4)  return c.get() }',
            '    with ch.send => new K(4).f',
            '    with ch.send => new M(4).f',
            '    with ch.send => withDefault(1)',
            '    with ch.send => withDefault(1, 2)',
            '    with ch.send { let p = spawn work()  return 1 }',
            '    with ch.send { let read = fn() -> int = 2  return read() }',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['11:TCE34024', '13:TCE34024', '15:TCE34024', '17:TCE34024']);
    });

    test('a pure method picked at run time is not proof', async () => {
        const { errors, found } = await check([
            'type Get = interface { fn get() -> int }',
            'type C = class Get { mut fn init() { }  fn get() -> int = 1 }',
            'fn through<T: Get>(x: T) -> int = x.get()',
            'fn main() -> int {',
            '    let ch = channel<int>(1u)',
            '    with ch.send { let g: Get = new C()  return g.get() }',
            '    with ch.send => through<Get>(new C())',
            '    with ch.send { let c = new C()  return c.get() }',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['5:TCE34024', '6:TCE34024']);
    });

    test('a module-level object, or a part of one, given as the message is an outside reference', async () => {
        const { errors, found } = await check([
            'let const names: string[] = ["a"]',
            'fn first() -> string = names[0u]',
            'fn main() -> int {',
            '    let all = channel<string[]>(1u)',
            '    let one = channel<string>(1u)',
            '    let n = channel<int>(1u)',
            '    with all.send => names',
            '    with all.send { return names }',
            '    with one.send => first()',
            '    with one.send { let f = fn() -> const (string[]) { return names }  return "x" }',
            '    with one.send => names[0u]',
            '    with one.send { if names.length > 1u { return names[1u] }  return "none" }',
            '    with n.send => names.length as int',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['6:TCE503', '6:TCE34025', '7:TCE503', '7:TCE34025', '8:TCE34024', '9:TCE34024', '10:TCE34025', '11:TCE34025', '12:TCE34024']);
    });
});

describe('ordinary sends take lightweight values (3.10.3)', () => {
    const types = [
        'type Color = enum { Red, Green }',
        'type Flat = struct { id: int, text: string, note: string?, color: Color }',
        'type Nested = struct { id: int, inner: Flat }',
        'type Shape = variant { Dot(x: int), Tag(name: string, w: int?), Empty() }',
        'type Deep = variant { Leaf(x: int), Node(inner: Flat) }',
        'type Box = class { let v: int  mut fn init(v: int) { this.v = v } }',
        'type Pair<T> = struct { key: string, value: T }'
    ].join('\n') + '\n';

    test('numbers, strings, enums, flat structs and variants and their nullable forms are sent', async () => {
        const { errors } = await check(types + [
            'fn ok(*flat: Flat, *shape: Shape, color: Color, ns: string?, *nf: Flat?, *p: Pair<int>, ready: channel<int>) {',
            '    let a = channel<int>(1u)  let s1 = a.send(1)',
            '    let c = channel<Flat>(1u)  let s2 = c.send(flat)',
            '    let d = channel<Shape>(1u)  let s3 = d.trySend(shape)',
            '    let e = channel<Color>(1u)  let s4 = e.send(color)',
            '    let f = channel<string?>(1u)  let s5 = f.send(ns)',
            '    let g = channel<Flat?>(1u)  let s6 = g.send(nf)',
            '    let h = channel<Pair<int>>(1u)  let s7 = h.send(p)',
            '    select { c >> flat { } v << ready { } }',
            '    let (tx, rx) = inbox<Flat>(4u)  let s8 = tx.send(flat)',
            '}',
            'fn later<T>(*v: T, *p: Pair<T>) { let ch = channel<T>(1u)  let s1 = ch.send(v)  let cp = channel<Pair<T>>(1u)  let s2 = cp.send(p) }'
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });

    test('nested aggregates, arrays, classes, functions and channels are refused', async () => {
        const { errors, found } = await check(types + [
            'fn bad(nested: Nested, deep: Deep, xs: int[], box: Box, f: fn() -> int, inner: channel<int>, pb: Pair<Box>, ready: channel<int>) {',
            '    let a = channel<Nested>(1u)  let s1 = a.send(nested)',
            '    let b = channel<Deep>(1u)  let s2 = b.send(deep)',
            '    let c = channel<int[]>(1u)  let s3 = c.trySend(xs)',
            '    let d = channel<Box>(1u)  let s4 = d.send(box)',
            '    let e = channel<fn() -> int>(1u)  let s5 = e.send(f)',
            '    let g = channel<channel<int>>(1u)  let s6 = g.send(inner)',
            '    let h = channel<Pair<Box>>(1u)  let s7 = h.send(pb)',
            '    select {',
            '        a >> nested { }',
            '        v << ready { }',
            '    }',
            '    let r = select { c >> [1, 2] => 1, _ => 0 }',
            '    let (tx, rx) = inbox<Nested>(4u)  let s8 = tx.send(nested)',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['8:TCE34022', '9:TCE34022', '10:TCE34022', '11:TCE34022', '12:TCE34022', '13:TCE34022',
            '14:TCE34022', '16:TCE34022', '19:TCE34022', '20:TCE34022']);
    });

    const generic = [
        'fn relay<T>(ch: channel<T>, *v: T) { let s = ch.send(v) }',
        'fn tryRelay<T>(ch: sender<T>, v: T) { let s = ch.trySend(v) }',
        'fn offer<T>(ch: channel<T>, *v: T) {',
        '    select {',
        '        ch >> v { }',
        '    }',
        '}',
        'fn outer<T>(ch: channel<T>, v: T) { relay<T>(ch, v) }',
        'fn both<A, B>(a: channel<A>, b: channel<B>, x: A, *y: B) { relay<A>(a, x)  relay<B>(b, y) }',
        'type Relay<T> = class {',
        '    let ch: channel<T>',
        '    mut fn init(*ch: channel<T>) { this.ch = ch }',
        '    fn put(v: T) { let s = this.ch.send(v) }',
        '}'
    ].join('\n') + '\n';

    test('a generic instance is judged after substitution, at the call that creates it', async () => {
        const { errors, found } = await check(types + generic + [
            'fn main() -> int {',
            '    let boxes = channel<Box>(1u)',
            '    let arrays = channel<int[]>(1u)',
            '    let nested = channel<Nested>(1u)',
            '    let ints = channel<int>(1u)',
            '    let flat: Flat = { id: 1, text: "a", note: null, color: Color.Red }',
            '    relay<Box>(boxes, new Box(1))',
            '    relay(arrays, [1])',
            '    tryRelay<Nested>(nested, { id: 1, inner: flat })',
            '    offer<Box>(boxes, new Box(2))',
            '    outer<Box>(boxes, new Box(3))',
            '    both<int, Box>(ints, boxes, 1, new Box(4))',
            '    let r = new Relay<Box>(boxes)',
            '    r.put(new Box(5))',
            '    return 0',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['27:TCE34022', '28:TCE34022', '29:TCE34022', '30:TCE34022', '31:TCE34022', '32:TCE34022', '33:TCE34022', '34:TCE34022']);
        expect(errors[0].message).toContain("In the instance relay<Box>, the send on line 8 passes a 'Box'");
        expect(errors[4].message).toContain('In the instance relay<Box>');
    });

    test('a message type that no type argument makes lightweight is refused in the generic code (2.6.5)', async () => {
        const { errors, found } = await check(types + [
            'fn arr<T>(ch: channel<T[]>, v: T[]) { let s = ch.send(v) }',
            'fn pairs<T>(ch: sender<Pair<T>[]>, v: Pair<T>[]) { let s = ch.trySend(v) }',
            'type Wrap<T> = struct { inner: Flat, value: T }',
            'fn wrapped<T>(ch: channel<Wrap<T>>, v: Wrap<T>) { let s = ch.send(v) }',
            'fn offered<T>(ch: channel<T[]>, v: T[]) {',
            '    select {',
            '        ch >> v { }',
            '    }',
            '}',
            'fn fine<T>(ch: channel<Pair<T>>, v: Pair<T>, one: channel<T>, w: T) { let s = ch.send(v)  let t = one.send(w) }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['7:TCE34022', '8:TCE34022', '10:TCE34022', '13:TCE34022']);
        expect(errors[0].message).toContain("'T[]' is not");
    });

    test('an instance of a generic class is judged where `new` creates it, with every method it has', async () => {
        const { errors, found } = await check(types + generic + [
            'type Lazy<T> = class {',
            '    let ch: channel<T>',
            '    mut fn init(*ch: channel<T>) { this.ch = ch }',
            '    fn put<U>(c: channel<U>, u: U) { let s = c.send(u) }',
            '}',
            'fn takes(r: Relay<Box>) -> int = 1',
            'fn main() -> int {',
            '    let boxes = channel<Box>(1u)',
            '    let ints = channel<int>(1u)',
            '    let r = new Relay<Box>(boxes)',
            '    let ri = new Relay<int>(ints)',
            '    let l = new Lazy<Box>(boxes)',
            '    return takes(r)',
            '}'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['30:TCE34022']);
        expect(errors[0].message).toContain("In the instance put<Box>, the send on line 20 passes a 'Box'");
    });

    test('instances that send lightweight values, and the generic bodies themselves, are clean', async () => {
        const { errors } = await check(types + generic + [
            'fn main() -> int {',
            '    let ints = channel<int>(1u)',
            '    let flats = channel<Flat>(1u)',
            '    let flat: Flat = { id: 1, text: "a", note: null, color: Color.Red }',
            '    relay<int>(ints, 1)',
            '    relay<Flat>(flats, flat)',
            '    tryRelay<int>(ints, 2)',
            '    offer<Flat>(flats, flat)',
            '    outer<int>(ints, 3)',
            '    both<int, Flat>(ints, flats, 1, flat)',
            '    let r = new Relay<int>(ints)',
            '    r.put(5)',
            '    return 0',
            '}'
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });
});

/** The sharing errors come from the analysis over operations: only certain ones, as the compiler gives them. */
describe('sharing with spawned processes (3.10.1, 3.10.2, 3.10.4)', () => {
    const head = [
        'from std.concurrent.primitives import ProcessStatus',
        'fn read(xs: int[]) -> uint = xs.length',
        'fn fill(mut xs: int[]) { xs.push(1) }',
        'fn pass(*xs: int[]) -> uint { let q = spawn read(xs)  let (c, s) = q.await()  return 0u }',
        'fn forget(*xs: int[]) { spawn read(xs) }'
    ].join('\n') + '\n';

    test('a joined child ends the sharing; reads and fresh objects stay free', async () => {
        const { errors } = await check(head + [
            'type Box = struct { xs: int[], ys: int[] }',
            'fn a() { let xs = [1]  let p = spawn read(xs)  let n = xs.length  let fresh = [1]  fresh.push(2)  let (c, s) = p.await()  xs.push(3) }',
            'fn b(c: bool) { let xs = [1]  let p = spawn read(xs)  if c { let (n, s) = p.await() } else { let (n, s) = p.await() }  xs.push(3) }',
            'fn d() { let xs = [1]  let n = pass(xs)  xs.push(3) }',
            'fn e() { let b: Box = { xs: [1], ys: [2] }  let p = spawn read(b.xs)  b.ys.push(1) }',
            'fn g(n: int) { let i = 0  while i < n { let xs = [i]  xs.push(1)  spawn read(xs)  i = i + 1 } }'
        ].join('\n'));
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a write another process certainly still reads is sharing.shared-write', async () => {
        const { errors, found } = await check(head + [
            'fn a() { let xs = [1]  let alias = xs  let p = spawn read(xs)  alias.push(3)  let (c, s) = p.await() }',
            'fn b() { let xs = [1]  let p = spawn read(xs)  fill(xs)  let (c, s) = p.await() }',
            'fn c() { let xs = [1]  let p = spawn read(xs)  let q = spawn read(xs)  let (n, s) = p.await()  xs.push(3) }',
            'fn d() { let xs = [1]  let p = spawn read(xs)  p.kill(1u)  xs.push(3) }',
            'fn e() { let xs = [1]  let p = spawn pass(xs)  let (n, s) = p.await()  xs.push(3) }',
            'fn g() { let xs = [1]  forget(xs)  xs.push(3) }',
            'fn h() { let xs = [1]  let p = spawn (fn() { xs.push(1) })() }'
        ].join('\n'));
        // e: the child awaited the process it started, so the await of the child ends the sharing
        expect(found, dump(errors)).toEqual(['5:TCE541', '6:TCE541', '7:TCE541', '8:TCE541', '10:TCE541', '11:TCE541', '11:TCE481']);
    });

    test('an end of sharing that is not certain gives no error (sharing.unproved-safety is not reported)', async () => {
        const { errors, found } = await check(head + [
            'fn a(c: bool) { let xs = [1]  let ys = [1]  let p = spawn read(xs)  if c { p = spawn read(ys) }  let (n, s) = p.await()  xs.push(3) }',
            'fn b(c: bool) { let xs = [1]  let p: process<uint>? = null  if c { p = spawn read(xs) }  p?.await()  xs.push(3) }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual([]);
    });

    test('a final payload is frozen; a process started by code the call may run is not certain', async () => {
        const { errors, found } = await check(head + [
            'fn makeList() -> int[] = [1]',
            'fn a() { let s = shared spawn makeList()  s.close()  let (v, st) = s.p.await()  if st != ProcessStatus.Ok { return }  v.push(4) }',
            'type Sink = interface { fn keep(*xs: int[]) -> void }',
            'type Good = class Sink { mut fn init() {}  fn keep(xs: int[]) -> void { let n = xs.length } }',
            'type Bad = class Sink { mut fn init() {}  fn keep(*xs: int[]) -> void { forget(xs) } }',
            'fn b(mut s: Sink) { let xs = [1]  s.keep(xs)  xs.push(2) }'
        ].join('\n'));
        expect(found, dump(errors)).toEqual(['6:TCE541']);
    });
});
