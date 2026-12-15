import { AstUtils } from 'langium';
import { describe, expect, test } from 'vitest';
import * as ast from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    return { document, errors, codes: errors.map(d => String(d.code)), lines: errors.map(d => d.range.start.line) };
}

function dump(errors: { code?: unknown; message: string; range: { start: { line: number } } }[]): string {
    return JSON.stringify(errors.map(e => [e.code, e.range.start.line, e.message]));
}

describe('coroutine forms (2.5.10, 3.1.22)', () => {
    const counter = 'cfn counter(step: int) -> int {\n    yield step  return step\n}\n';

    test('coro f makes an instance whose type is coro(…) -> T', async () => {
        const { document, errors } = await check(`${counter}fn main() -> int {\n    let c = coro counter\n    let h: coro(step: int) -> int = c\n    let list: (coro(int) -> int)[] = [coro counter, coro counter]\n    return c(1)\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
        const decl = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isVariableDeclSingle).find(d => d.name === 'c')!;
        expect(setup.typeProvider.getType(decl).toString()).toBe('coro(step: int) -> int');
    });

    test('coro takes only a coroutine function', async () => {
        const { codes, lines } = await check(`${counter}fn plain(x: int) -> int = x\nfn main() -> int {\n    let a = coro plain\n    let b = coro 5\n    return 0\n}\n`);
        expect(codes).toEqual(['TCE281', 'TCE281']);
        expect(lines).toEqual([5, 6]);
    });

    test('a type parameter needs a cfn bound', async () => {
        const { codes, lines } = await check(`fn bare<F>(f: F) -> int { let co = coro f  return 0 }\nfn bound<F: cfn() -> uint>(f: F) -> int { let co = coro f  return 0 }\n`);
        expect(codes).toEqual(['TCE281']);
        expect(lines).toEqual([0]);
    });

    test('a generic coroutine function needs its type arguments', async () => {
        const { errors, codes, lines } = await check(`cfn gen<T>(x: T) -> T { yield x  return x }\nfn main() -> int {\n    let a = coro gen\n    let b = coro gen<int>\n    return 0\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE470']);
        expect(lines).toEqual([2]);
    });

    test('a method declared with cfn is TCE05040', async () => {
        const { errors, codes, lines } = await check(`type K = class {\n    mut fn init() {}\n    cfn gen() -> uint { yield 1u  return 2u }\n}\n`);
        expect(codes.filter(c => c === 'TCE05040'), dump(errors)).toEqual(['TCE05040']);
        expect(lines[codes.indexOf('TCE05040')]).toBe(2);
        expect(codes).not.toContain('TCE421');
    });

    test('coroutine is an ordinary name and coro is reserved', async () => {
        const plain = await check(`fn main() -> int {\n    let coroutine = 1\n    return coroutine\n}\n`);
        expect(plain.errors, dump(plain.errors)).toEqual([]);
        const reserved = await check(`fn main() {\n    let coro = 1\n}\n`);
        expect(reserved.codes).toEqual(['TCE421']);
    });
});

describe('tuple forms (2.5.7)', () => {
    const g = 'fn g() -> (int, int) = (1, 2)\n';

    test('tuple values parse in every tail position', async () => {
        const { errors } = await check(`${g}fn a(c: bool) -> (int, int) = if c => (1, 2) else g()\nfn b(k: int) -> (int, int) {\n    return match k { 0 => (0, 0), _ => g() }\n}\nfn d(k: int) -> (int, int) = do { return match k { 0 => (1, 2), _ => g() } }\nfn e() -> (int, int) = let x = 1 in (x, 2)\nfn main() -> int {\n    let (p, q) = e()\n    let (r, s) = g()\n    return p + q + r + s\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a tuple type parses anywhere and is rejected outside a result', async () => {
        const { errors, codes, lines } = await check(`fn f(p: (int, int)) -> int = 1\ntype S = struct { t: (int, int) }\ntype A = (int, int)[]\nfn bad() -> (int, (int, int)) = (1, (2, 3))\n`);
        expect(codes, dump(errors)).toEqual(['TCE499', 'TCE499', 'TCE499', 'TCE500', 'TCE500']);
        expect(lines).toEqual([0, 1, 2, 3, 3]);
    });

    test('a tuple value whose value is kept is tuple.misplaced-value', async () => {
        const { errors, codes, lines } = await check(`${g}fn run(n: int) -> int {\n    let t = (1, 2)\n    let (a, b) = match n {\n        0 => (1, 2),\n        _ => g()\n    }\n    let (c, d) = (1, 2)\n    return a + b + c + d\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE501', 'TCE501', 'TCE501', 'TCE501']);
        expect(lines).toEqual([2, 4, 5, 7]);
    });

    test('foreach takes a tuple result apart', async () => {
        const { errors } = await check(`cfn pair(a: int) -> (int, string) {\n    yield (a, "x")  return (a, "x")\n}\nfn main() -> int {\n    let b = coro pair\n    foreach (x, y) in b(1) { let n: int = x  let s: string = y }\n    return 0\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a match expression arm takes several patterns', async () => {
        const { errors } = await check(`type Pair = variant { Both(left: int, right: int), Single(v: int), Empty }\nfn f(p: Pair) -> int = match p {\n    Pair.Single(v), Pair.Both(v, _) => v,\n    _ => 0\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a destructured name read in its own tuple is used before its declaration', async () => {
        const { errors, codes } = await check(`fn main() -> int {\n    let (a, b) = (1, a)\n    return 0\n}\n`);
        // the written tuple is taken apart by `let` too: tuple.misplaced-value (2.5.7)
        expect(codes, dump(errors)).toEqual(['TCE501', 'TCE371']);
    });
});

describe('inbox forms (3.1.25.1, 3.10.5)', () => {
    test('inbox<T>(n) gives a sender and a unique receive end', async () => {
        const { document, errors } = await check(`from std.concurrent.primitives import ChannelStatus\nfn take(rx: inbox<int>) -> int {\n    let (v, st) = rx.recv()\n    if st != ChannelStatus.Ok { return 0 }\n    return v\n}\nfn main() -> int {\n    let (tx, rx) = inbox<int>(8u)\n    let s = tx.send(1)\n    let (big, bs) = inbox<int>(18446744073709551615)\n    return take(rx)\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
        const rx = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isDestructuringElement).find(d => d.name === 'rx')!;
        expect(setup.typeProvider.getType(rx).toString()).toBe('inbox<int>');
    });

    test('a capacity is a uint and a negative literal is out of range', async () => {
        const { errors, codes, lines } = await check(`fn f(signed: int, small: byte) {\n    let (a, b) = inbox<int>(signed)\n    let (c, d) = inbox<int>(small)\n    let (e, g) = inbox<int>(-1)\n    let (h, i) = inbox<int>(-0)\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE274', 'TCE274', 'TCE115']);
        expect(lines).toEqual([1, 2, 3]);
    });

    test('an inbox is not a receiver and not a message type', async () => {
        const { errors, codes, lines } = await check(`fn f(r: receiver<int>) -> int = 0\nfn main() -> int {\n    let (tx, rx) = inbox<int>(1u)\n    let ch = channel<inbox<int>>(1u)\n    let (a, b) = inbox<void>(1u)\n    return f(rx)\n}\n`);
        expect(codes.filter(c => c === 'TCE502'), dump(errors)).toEqual(['TCE502', 'TCE502']);
        expect(lines.filter((_, i) => codes[i] === 'TCE502')).toEqual([3, 4]);
        expect(lines).toContain(5);
    });

    test('inbox is reserved', async () => {
        const { codes } = await check(`fn main() {\n    let inbox = 1\n}\n`);
        expect(codes).toEqual(['TCE421']);
    });
});

describe('channel builders (2.9.29)', () => {
    test('with ch.send { … } and with ch.send => … give a ChannelStatus', async () => {
        const { errors } = await check(`from std.concurrent.primitives import ChannelStatus\nfn f(ch: sender<int>, n: int) -> int {\n    with ch.send { return 1 }\n    let s = with ch.send { return n + 1 }\n    let u: ChannelStatus = with ch.send => n * 2\n    return 5\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
    });

    test('a builder supplies one fitting message on every path', async () => {
        const { errors, codes, lines } = await check(`fn f(ch: sender<int>, ready: bool) {\n    with ch.send { if ready { return 1 } }\n    with ch.send { return }\n    with ch.send { return "one" }\n    with ch.send => "one"\n    with ch.send { let x = 1 }\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE292', 'TCE032', 'TCE503', 'TCE503', 'TCE292']);
        expect(lines).toEqual([1, 2, 3, 4, 5]);
    });

    test('with is reserved and process.pid() is a uint', async () => {
        const reserved = await check(`fn main() {\n    let with = 1\n}\n`);
        expect(reserved.codes).toEqual(['TCE421']);
        const pid = await check(`fn main() -> int {\n    let p: uint = process.pid()\n    return 0\n}\n`);
        expect(pid.errors, dump(pid.errors)).toEqual([]);
    });
});

describe('shared handles and when (2.9.28, 3.10.4)', () => {
    const header = 'type Box = class {\n    let v: int\n    mut fn init(v: int) { this.v = v }\n}\nfn newList() -> Box[] = []\n';

    test('shared spawn gives a shared<T>; when binds its payload', async () => {
        const { document, errors } = await check(`${header}fn main() -> int {\n    let s = shared spawn newList()\n    when s as xs { xs.push(new Box(1)) }\n    let n = when s as xs => xs.length\n    s.close()\n    let (v, st) = s.p.await()\n    return 0\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
        const s = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isVariableDeclSingle).find(d => d.name === 's')!;
        expect(setup.typeProvider.getType(s).toString()).toBe('shared<Box[]>');
    });

    test('when takes a shared handle and captures only values that cross', async () => {
        const { errors } = await check(`${header}fn f(s: shared<Box[]>, b: Box, n: int) {\n    when s as xs { xs.push(b) }\n    when s as xs { xs.push(new Box(n)) }\n    when b as x { x.v = 1 }\n}\n`);
        const shared = errors.filter(e => /^TCE50[5-9]$/.test(String(e.code)));
        expect(shared.map(e => [e.code, e.range.start.line]), dump(errors)).toEqual([['TCE506', 6], ['TCE505', 8]]);
    });

    test('a when expression gives back values that cross or fresh basic containers', async () => {
        const { errors, codes, lines } = await check(`fn f(s: shared<int[]>) {\n    let a = when s as xs => [...xs]\n    let b = when s as xs => xs\n    let c = when s as xs => [[1]]\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE507', 'TCE507']);
        expect(lines).toEqual([2, 3]);
    });

    test('an owner body does not wait, directly or through a call', async () => {
        const { errors, codes, lines } = await check(`from std.concurrent.primitives import ChannelStatus\nfn wait(ch: channel<int>) -> int {\n    let (v, st) = ch.recv()\n    return if st == ChannelStatus.Ok => v else 0\n}\nfn f(s: shared<int[]>, t: shared<int[]>, ch: channel<int>) {\n    when s as xs { xs[0u] = wait(ch) }\n    when s as xs { let p = spawn wait(ch) }\n    when s as xs { when t as ys { ys[0u] = 1 } }\n    when s as xs { let v = when t as ys => ys[0u] }\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE508', 'TCE508']);
        expect(lines).toEqual([6, 9]);
    });

    test('the payload does not reach a spawned process', async () => {
        const { errors, codes } = await check(`fn read(a: int[]) -> int = a[0u]\nfn calm(x: int) -> int = x\nfn f(s: shared<int[]>, c: shared<int>) {\n    when s as xs { let p = spawn read(xs) }\n    when c as n { let p = spawn calm(n) }\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE509']);
    });
});

describe('declaration and pattern forms (Appendix B)', () => {
    test('interface members may be separated by commas; a body, field or static member is function.interface-default', async () => {
        const ok = await check(`type Pet = interface { fn name() -> string, fn age() -> int }\n`);
        expect(ok.errors, dump(ok.errors)).toEqual([]);
        const { errors, codes, lines } = await check(`type I = interface {\n    let x: int\n    static fn a() -> int\n    fn b() -> int = 1\n    fn c() -> int { return 1 }\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE029', 'TCE029', 'TCE029', 'TCE029']);
        expect(lines).toEqual([1, 2, 3, 4]);
    });

    test('an ordinary method can read its receiver but needs mut fn to write it', async () => {
        const { errors, codes, lines } = await check(`type A = class {
    let n: int
    mut fn init() { this.n = 0 }
    fn get() -> int = this.n
    fn bad() { this.n = 1 }
    mut fn set() { this.n = 2 }
}`);
        expect(codes, dump(errors)).toEqual(['TCE481']);
        expect(lines).toEqual([4]);
        expect(errors[0].message).toBe("'bad' writes its receiver and needs 'mut fn'");
    });

    test('receiver protection follows aliases and calls through this', async () => {
        const { errors, lines } = await check(`type C = class {
    let n: int = 0
    mut fn bump() { this.n = this.n + 1 }
    fn indirect() { this.bump() }
    fn alias() { let c = this  c.n = 1 }
}`);
        expect(lines, dump(errors)).toEqual([3, 4]);
        expect(errors.map(e => e.message)).toEqual([
            "'indirect' writes its receiver and needs 'mut fn'",
            "'alias' writes its receiver and needs 'mut fn'"
        ]);
    });

    test('an empty instance initializer still requires a writable receiver', async () => {
        const { errors, codes } = await check('type C = class { fn init() {} }');
        expect(codes, dump(errors)).toEqual(['TCE568']);
        expect(errors[0].message).toBe("declare the initializer with 'mut fn init'");
    });

    test('callback handoff distinguishes writable and read-only getters', async () => {
        const { errors, lines } = await check(`type Point = struct { x: int }
type C = class {
    let p: Point = { x: 0 }
    fn give(f: fn(fn() -> Point) -> void) { f(fn() -> Point = this.p) }
    fn read(f: fn(fn() -> const Point) -> void) { f(fn() -> const Point = this.p) }
    fn copy(f: fn(fn() -> Point) -> void) { f(fn() -> Point = { x: this.p.x }) }
}`);
        expect(lines, dump(errors)).toEqual([3]);
        expect(errors[0].message).toBe("'give' writes its receiver and needs 'mut fn'");
    });

    test('the obsolete pure modifier is rejected on both reading and writing methods', async () => {
        const { errors, codes, lines } = await check(`type A = class {\n    let n: int\n    mut fn init() { this.n = 0 }\n    pure fn get() -> int = this.n\n    pure fn bad() { this.n = 1 }\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE421', 'TCE421']);
        expect(lines).toEqual([3, 4]);
    });

    test('-> const infers the result and is incomplete without a body', async () => {
        const { document, errors, codes, lines } = await check(`type P = struct { x: f64 }\nfn expose(p: P) -> const = p\nfn mixed(p: P, flag: bool) -> const {\n    if flag { return p }\n    return { x: 2.0 }\n}\ntype Value = fn() -> const\nfn double(x: int) = x * 2\n`);
        expect(codes, dump(errors)).toEqual(['TCE493']);
        expect(lines).toEqual([6]);
        const expose = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isFunctionDeclaration).find(f => f.name === 'expose')!;
        expect(setup.typeProvider.getType(expose).toString()).toContain('const');
    });

    test('rest groups are arrays inside; defaults beside them and main with one are refused', async () => {
        const ok = await check(`fn collect(...(indices: uint, values: string)) -> uint = indices.length + values.length\n`);
        expect(ok.errors, dump(ok.errors)).toEqual([]);
        const { errors, codes } = await check(`fn badDefault(label: string = "items", ...(ids: uint)) -> uint = ids.length\nfn badComponent(...(ids: uint = 0u)) -> uint = ids.length\nfn main(...(args: string)) -> int = 0\n`);
        expect(codes, dump(errors)).toEqual(['TCE516', 'TCE516', 'TCE515']);
    });

    test('patterns, constraints, joins and literals', async () => {
        const { errors } = await check(`type Color = enum { Red, Green }\ntype Pt = { x: int, y: int }\ntype Pt3 = Pt & { @x: int, z: int }\nfn pos<T || +T -> T>(a: T) -> T = +a\nfn text<T || #T -> string>(a: T) -> string = #a\nfn f(c: Color, xs: int[]) -> int {\n    let a = match c { Color.Red, Color.Green => 1 }\n    let b = match xs { [...rest] => 1 }\n    let s = string.validate(b"h")\n    let p3: Pt3 = { x: 1, y: 2, z: 3 }\n    let x = 1\n    let y = 2\n    let q: Pt = {x, y: y}\n    return a + b + pos(1) + q.x\n}\n`);
        expect(errors, dump(errors)).toEqual([]);
    });

    test('select arms: one default, last, and present in the expression form', async () => {
        const { errors, codes, lines } = await check(`fn f(a: channel<int>) -> int {\n    let r1 = select { v << a => v, _ => 1, _ => 2 }\n    select { _ { } v << a { } }\n    let r2 = select { _ => 3 }\n    select { }\n    let r3 = select { v << a => v }\n    return r1 + r2 + r3\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE513', 'TCE512', 'TCE514', 'TCE511']);
        expect(lines).toEqual([1, 2, 4, 5]);
    });
});

describe('named rules for forms the spec parses (Appendix A)', () => {
    test('empty struct, enum and variant declarations and `{}` literals', async () => {
        const { errors, codes, lines } = await check(`type Point = struct { x: int }\ntype E = struct { }\ntype N = enum { }\ntype V = variant {}\nfn f() {\n    let q: Point = {}\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE518', 'TCE519', 'TCE520', 'TCE521']);
        expect(lines).toEqual([1, 2, 3, 5]);
    });

    test('logical, equality, assignment and coalescing operators are not declared (2.9.13)', async () => {
        const { errors, codes, lines } = await check(`type C = class {\n    mut fn init() {}\n    fn &&(o: C) -> bool = true\n    fn eq | ==(o: C) -> bool = true\n    fn ??(o: C) -> C = this\n    fn +=(o: int) -> int = 1\n}\nfn both<T || (T && T) -> bool>(a: T, b: T) -> bool = true\nfn eqOk<T || (T == T) -> bool>(a: T, b: T) -> bool = a == b\n`);
        expect(codes, dump(errors)).toEqual(['TCE522', 'TCE522', 'TCE522', 'TCE522', 'TCE522']);
        expect(lines).toEqual([2, 3, 4, 5, 7]);
    });

    test('an empty index is index.too-many; a value without [] cannot be indexed', async () => {
        const { errors, codes, lines } = await check(`fn g() -> int = 3\nfn f(xs: int[]) -> int {\n    let a = xs[]\n    let b = g[]\n    return 0\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE151', 'TCE013']);
        expect(lines).toEqual([2, 3]);
    });

    test('rest and alternative patterns', async () => {
        const { errors, codes, lines } = await check(`type Pair = variant { I(v: int), S(v: string), N }\nfn f(xs: int[], h: Pair) -> int {\n    let a = match xs { [...r, v] => v, _ => 0 }\n    let b = match xs { [x], [x, _] => x, [y, ..._] => y, _ => 0 }\n    let c = match xs { [a1, _], [_, b1] => 1, _ => 0 }\n    let d = match h { Pair.I(v), Pair.S(v) => 1, _ => 0 }\n    return a + b + c + d\n}\n`);
        expect(codes, dump(errors)).toEqual(['TCE525', 'TCE526', 'TCE526']);
        expect(lines).toEqual([2, 4, 5]);
    });

    test('join overrides need a left field and a subtype', async () => {
        const { errors, codes, lines } = await check(`type Kind = "unary" | "binary"\ntype Node = { kind: Kind }\ntype Bin = Node & { @kind: "binary" }\ntype Unknown = Node & { @line: int }\ntype Alone = struct { @kind: int }\ntype Wider = Node & { @kind: string }\n`);
        expect(codes, dump(errors)).toEqual(['TCE527', 'TCE527', 'TCE528']);
        expect(lines).toEqual([3, 4, 5]);
    });

    test('payload defaults, lambda defaults, generic interface methods and process members', async () => {
        const { errors, codes } = await check(`type V = variant { A(value: int = 0) }\ntype I = interface { fn g<T>(x: T) -> T }\nfn apply(f: fn(int) -> int, x: int) -> int = f(x)\nfn main() -> int {\n    let z = apply(fn(n: int = 4) = n * 2, 3)\n    let n = process.nothing()\n    return z\n}\n`);
        expect(codes, dump(errors)).toEqual(expect.arrayContaining(['TCE523', 'TCE065', 'TCE029', 'TCE016']));
    });
});
