import { AstUtils, URI } from 'langium';
import { expectCompletion } from 'langium/test';
import { describe, expect, test } from 'vitest';
import * as ast from '../src/generated/ast.js';
import { StdlibScheme, TCWorkspaceManager } from '../src/workspace/tc-workspace-manager.js';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { validateWorkspace } from './workspace-test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1 && d.code !== undefined);
    const found = errors.map(d => `${d.code}@${d.range.start.line + 1}`).sort();
    const typeOf = (name: string) => {
        const decl = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isVariableDeclSingle).find(d => d.name === name)!;
        return setup.typeProvider.getType(decl).toString();
    };
    return { document, errors, found, typeOf };
}

describe('copy() on strings and byte arrays (3.1.4, 3.1.9)', () => {
    test('a string copy is a string, a byte array copy a byte array', async () => {
        const { found, typeOf } = await check(`fn main() -> int {
    let s = "abc"
    let t = s.copy()
    let xs: byte[] = [1, 2]
    let ys = xs.copy()
    let bad: int = s.copy()
    let bad2: string[] = xs.copy()
    return 0
}
`);
        expect(typeOf('t')).toBe('string');
        expect(typeOf('ys')).toBe('byte[]');
        expect(found).toEqual(['TCE006@6', 'TCE006@7']);
    });

    test('an array of another element type has no copy', async () => {
        const { errors } = await check(`type P = struct { x: int }
fn main() -> int {
    let xs: int[] = [1, 2]
    let ys = xs.copy()
    let ps: P[] = [{ x: 1 }]
    let qs = ps.copy()
    return 0
}
`);
        const lines = errors.filter(e => /copy/.test(e.message)).map(e => e.range.start.line + 1);
        expect(lines).toEqual([4, 6]);
    });
});

describe('a reserved word as a method name (B.2)', () => {
    test('after fn in a class, interface, impl, prototype and extern, and after a dot', async () => {
        const { errors, found } = await check(`type I = interface {
    fn match(x: int) -> int
    fn in() -> int
}
type C = class {
    let v: int
    mut fn init() { this.v = 1 }
    fn match(x: int) -> int = x
    fn new() -> int = 1
    static fn class() -> int = 2
    fn is | as() -> int = 3
    fn *+ | if(o: C) -> C = this
    fn for | plain() -> int = 4
    fn return() -> int = 5
    fn let() -> int = 6
    fn do() -> int = 7
    fn in<T>(x: T) -> T = x
    fn local() -> int = 8
    fn with | when() -> int = 9
}
type S = struct { x: int }
prototype S {
    fn if() -> int = this.x
}
type M = impl {
    fn while() -> int = 1
}
extern lib from "libx" = {
    fn return(x: int) -> int
}
fn main() -> int {
    let c = new C()
    let s: S = { x: 1 }
    let a = c.match(1) + c.new() + c.is() + c.as() + c.for() + c.plain() + C.class()
    let b = c.return() + c.let() + c.do() + c.in<int>(1) + c.local() + c.with() + c.when()
    c.do()
    c.let()
    let d = c.if(c)
    return a + b + s.if() + lib.return(1) + d.v
}
`);
        expect(errors.map(e => e.message)).toEqual([]);
        expect(found).toEqual([]);
    });

    test.each([
        ['a struct field', 'type S = struct { for: int }\n'],
        ['a function', 'fn return() -> int = 1\n'],
    ])('not %s', async (_what, source) => {
        const { document } = await check(source);
        expect(document.parseResult.parserErrors.length).toBeGreaterThan(0);
    });

    test.each([
        ['an attribute', 'match', 2, 'type C = class {\n    let match: int\n    mut fn init() { this.match = 1 }\n}\n'],
        ['a static const attribute', 'if', 2, 'type C = class {\n    let static const if: int = 1\n    mut fn init() { }\n}\n'],
        ['a variant constructor', 'if', 1, 'type V = variant { if(x: int), Other }\n'],
        ['a variant constructor without a payload', 'for', 1, 'type V = variant { One, for }\n'],
        ['a parameter', 'while', 1, 'fn f(while: int) -> int = 1\n'],
        ['a mut parameter', 'do', 1, 'fn f(a: int, mut do: int) -> int = a\n'],
        ['a parameter of a lambda', 'if', 2, 'fn main() -> int {\n    let f = fn(if: int) -> int = 1\n    return f(0)\n}\n'],
        ['a variable', 'match', 2, 'fn main() -> int {\n    let match = 1\n    return 0\n}\n'],
        ['a const variable with a type', 'while', 2, 'fn main() -> int {\n    let const while: int = 3\n    return 0\n}\n'],
    ])('not %s: one error at the word', async (_what, word, line, source) => {
        const { document, errors } = await check(source);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(errors.map(e => `${e.code}@${e.range.start.line + 1}: ${e.message}`)).toEqual(
            [`TCE421@${line}: '${word}' is a reserved word and cannot be used as a name.`]);
        const at = errors[0].range;
        expect(source.split('\n')[at.start.line].slice(at.start.character, at.end.character)).toBe(word);
    });

    test('the rest of the file is parsed and checked after a reserved word used as a name', async () => {
        const { document, found } = await check(`type C = class {
    let match: int = 1
    mut fn init() { }
}
fn first(mut do: int) -> int {
    let const while: int = 3
    let x: int = "s"
    return 0
}
fn second() -> int {
    let y: string = 1
    return 0
}
`);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(found).toEqual(['TCE006@11', 'TCE006@7', 'TCE421@2', 'TCE421@5', 'TCE421@6']);
    });

    test('a reserved word keeps its meaning where no name is declared', async () => {
        const { found } = await check(`type St = struct { n: int }
fn pick(c: bool, *a: St, *b: St) -> St = if c => a else b
fn main() -> int {
    let const s: St = { n: 1 }
    let n = match s.n { 1 => 2, _ => 3 }
    let t = pick(true, s, { n: 2 })
    return n + t.n
}
`);
        expect(found).toEqual([]);
    });

    test('a statement ends before a line starting with ( after a reserved method name', async () => {
        const { found } = await check(`type C = class {
    mut fn init() { }
    fn for() -> int = 1
}
fn run(c: C) -> int {
    let a = 2
    c.for()
    (a + 1)
    for let i = 0; i < 2; i += 1 { }
    return a
}
`);
        expect(found).toEqual([]);
    });
});

describe('Self in a struct prototype (3.1.19)', () => {
    test('denotes the struct type with the prototype\'s type arguments', async () => {
        const { found, typeOf } = await check(`type P = struct { x: int }
prototype P {
    fn same(o: Self) -> bool = this.x == o.x
    fn me() -> Self = this
    fn twice() -> Self { let s: Self = this
        return s }
}
type Box<T> = struct { v: T }
prototype Box {
    fn me() -> Self = this
    fn fresh(v: T) -> Self = { v: v }
    fn list() -> Self[] = [this]
    fn +(o: Self) -> Self = o
}
fn main() -> int {
    let p: P = { x: 1 }
    let q = p.me()
    let ok: bool = p.same(q)
    let b: Box<string> = { v: "a" }
    let c = b.fresh("z")
    let d = b.list()
    let e = b + c
    let bad: Box<int> = b.me()
    let bad2: int = p.me()
    return 0
}
`);
        expect(typeOf('q')).toBe('P');
        expect(typeOf('c')).toBe('Box<string>');
        expect(typeOf('d')).toBe('Box<string>[]');
        expect(typeOf('e')).toBe('Box<string>');
        expect(found).toEqual(['TCE006@23', 'TCE006@24']);
    });

    test('still an error outside a class, interface, impl or struct prototype', async () => {
        const { found } = await check('fn outside(x: Self) -> int = 1\ntype S = struct { next: Self? }\n');
        expect(found).toContain('TCE250@1');
        expect(found).toContain('TCE250@2');
    });
});

describe('a void condition (2.9.8)', () => {
    test('is expr.void-value, once, wherever a condition stands', async () => {
        const { found } = await check(`fn nothing() -> void { }
fn main() -> int {
    if nothing() { }
    while nothing() { }
    let a = if nothing() => 1 else 2
    let b = !nothing()
    let c = nothing() && true
    let d = true || nothing()
    for let i = 0; nothing(); i += 1 { }
    let m = match 1 { x if nothing() => 1, _ => 2 }
    let n: int = 3
    if n { }
    return 0
}
`);
        expect(found).toEqual(['TCE094@12', 'TCE334@10', 'TCE334@3', 'TCE334@4', 'TCE334@5', 'TCE334@6', 'TCE334@7', 'TCE334@8', 'TCE334@9']);
    });
});

describe('the value of an assignment (2.9.24)', () => {
    const number = `type N = class { let n: int
    mut fn init(n: int) { this.n = n }
    fn +(o: N) -> N = new N(this.n + o.n) }
type M = class { let n: int
    mut fn init(n: int) { this.n = n }
    fn +(o: M) -> M? = null }
`;
    test('has the declared type of its target, not the type it is narrowed to', async () => {
        const { found, typeOf } = await check(`${number}fn run(b: N) -> int {
    let s: string? = "a"
    let a: N? = new N(1)
    let i: int? = 1
    let x: int = 1
    let text: string = "t"
    if s != null && a != null && i != null {
        let k = s += "b"
        let t = a += b
        let j = i += 1
        let u = s = "c"
    }
    let y = x += 1
    let z = text += 1
    return 0
}
`);
        expect(typeOf('k')).toBe('string?');
        expect(typeOf('t')).toBe('N?');
        expect(typeOf('j')).toBe('int?');
        expect(typeOf('u')).toBe('string?');
        expect(typeOf('y')).toBe('int');
        expect(typeOf('z')).toBe('string');
        expect(found).toEqual([]);
    });

    test('a compound assignment stores into the declared slot of a narrowed field', async () => {
        const { found } = await check(`${number}type H = class {
    let f: M?
    mut fn init() { this.f = null }
    fn bump(o: M) { if this.f != null { this.f += o } }
}
fn plain(mut a: M, b: M) { a += b }
`);
        expect(found).toEqual(['TCE011@12']);
    });

    test('an operator result that may be null ends the narrowing of the target', async () => {
        const { found } = await check(`${number}fn kept(mut a: N?, b: N) -> int { if a != null { a += b  return a.n } return 0 }
fn lost(mut a: M?, b: M) -> int { if a != null { a += b  return a.n } return 0 }
`);
        // the member read of a nullable is the one error; its value keeps the member's type (Appendix A)
        expect(found).toEqual(['TCE070@8']);
    });
});

describe('a value whose type is an error elsewhere (2.5.1)', () => {
    test('takes no part in the common type of returns, makes an if or match value an error, and adds no second error', async () => {
        const { found, typeOf } = await check(`fn bad() = 1 - "x"
fn a2(c: bool) = if c => bad() else "s"
fn a3(c: bool) {
    if c { return bad() }
    return "s"
}
fn a4(c: bool) = match c { true => bad(), _ => "s" }
fn a5(c: bool) = [bad(), "s"]
fn a6(c: bool) {
    let f = fn() { if c { return bad() }  return "s" }
    return f()
}
fn a7(c: bool, n: string?) = n ?? bad()
fn a8(c: bool) = if c => (1 & 2.0) else "s"
fn a9(c: bool) = if c => -"x" else 1
type K = class {
    mut fn init() {}
    fn a2(c: bool) = if c => this.bad() else "s"
    fn bad() = 1 - "x"
    fn a4(c: bool) { if c { return this.bad() }  return "s" }
}
fn main() -> int {
    let k = new K()
    let r2 = a2(true)
    let r3 = a3(true)
    let r4 = a4(true)
    let r5 = a5(true)
    let r6 = a6(true)
    let r8 = a8(true)
    let r9 = a9(true)
    let m2 = k.a2(true)
    let m4 = k.a4(true)
    return 0
}
`);
        expect(found).toEqual(['TCE013@1', 'TCE013@15', 'TCE013@19', 'TCE381@14']);
        // an if or match value with a branch of an error type is an error type, as the compiler's join gives
        expect(typeOf('r2')).toMatch(/^<error/);
        expect(typeOf('r3')).toBe('string');
        expect(typeOf('r4')).toMatch(/^<error/);
        expect(typeOf('r5')).toBe('string[]');
        expect(typeOf('r6')).toBe('string');
        expect(typeOf('r8')).toMatch(/^<error/);
        expect(typeOf('r9')).toMatch(/^<error/);
        expect(typeOf('m2')).toMatch(/^<error/);
        expect(typeOf('m4')).toBe('string');
    });

    test('values with types of their own still need a common type', async () => {
        const { found } = await check(`fn take(x: int) -> int = x
fn good() = 1
fn b1(c: bool) = if c => good() else "s"
fn b2(c: bool) {
    if c { return 1 }
    return "one"
}
fn b3(c: bool) = if c => take("no") else "s"
fn b4(c: bool, u: uint) = if c => -u else "s"
fn b5(c: bool) {
    if c { return 1 - "x" }
    if !c { return 2 }
    return "two"
}
`);
        expect(found).toEqual(['TCE013@11', 'TCE021@8', 'TCE040@13', 'TCE040@6', 'TCE382@9', 'TCE471@3', 'TCE471@8', 'TCE471@9']);
    });
});

describe('an instance whose argument fits several overloads equally (2.6.5)', () => {
    const prelude = `type A = interface { fn a() -> int }
type B = interface { fn b() -> int }
type AB = class A, B {
    mut fn init() { }
    fn a() -> int = 1
    fn b() -> int = 2
}
type OnlyA = class A { mut fn init() {} fn a() -> int = 3 }
fn only(x: A) -> int = 1
fn only(x: B) -> int = 2
fn show<T>(x: T) -> int = only(x)
fn outer<T>(x: T) -> int = show(x)
fn via<K: A | B>(k: K) -> int = only(k)
fn exact(x: AB) -> int = 0
fn exact(x: A) -> int = 1
fn pickExact<T>(x: T) -> int = exact(x)
type Box<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn run() -> int = only(this.v)
}
`;
    test('is call.ambiguous at the call that creates the instance', async () => {
        const { errors, found } = await check(`${prelude}fn main() -> int {
    let ab = new AB()
    let x = show(ab)
    let bx = new Box<AB>(ab)
    let d = outer(ab)
    let v = via(ab)
    let f = show<AB>
    return 0
}
`);
        expect(found).toEqual(['TCE450@24', 'TCE450@25', 'TCE450@26', 'TCE450@27', 'TCE450@28']);
        expect(errors[0].message).toContain("ambiguous call to 'only' on line 11 in the instance show<AB>");
    });

    test('an instance with one best overload is accepted', async () => {
        const { found } = await check(`${prelude}fn main() -> int {
    let a = show(new OnlyA())
    let b = via(new OnlyA())
    let c = pickExact(new AB())
    let d = new Box<OnlyA>(new OnlyA())
    return a + b + c + d.run()
}
`);
        expect(found).toEqual([]);
    });
});

describe('a spread override under a target type (2.9.11)', () => {
    test('a value that changes the copied field\'s type is literal.spread-override-type alone', async () => {
        const { found } = await check(`type Point = struct { x: int, y: int }
type Kind = "a" | "b"
type Tag = struct { kind: Kind, n: int }
fn take(p: Point) -> int = p.x
fn give(q: { x: string, y: int }) -> Point = { ...q, x: 5 }
fn run(p: Point, t: Tag, q: { x: string, y: int }) -> int {
    let a: Point = { ...p, x: "s" }
    let b = { ...p, x: "s" }
    let c: Point = { ...p, x: 5 }
    let e: Point = { ...q, x: 5 }
    let g: Point? = { ...q, x: 5 }
    let t3: Tag = { ...t, kind: "c" }
    let t4: Tag = { ...t, kind: "b" }
    return take({ ...q, x: 5 })
}
`);
        expect(found).toEqual(['TCE087@10', 'TCE087@11', 'TCE087@12', 'TCE087@14', 'TCE087@5', 'TCE087@7', 'TCE087@8']);
    });

    test('without a target, a value beside a spread is typed by the copied field', async () => {
        const { found, typeOf } = await check(`type F = struct { x: f64, y: int }
type N = struct { x: int?, y: int[], z: byte }
fn run(p: F, n: N) -> f64 {
    let b = { ...p, x: 1 }
    let first = { x: 1, ...p }
    let d = { ...n, x: null, y: [], z: 3 }
    let k: f64 = b.x + first.x
    let u = { ...p, x: 1u }
    let i: int = 1
    let g = { ...p, x: i }
    let s = { x: "s", ...p }
    return k
}
`);
        expect(found).toEqual(['TCE087@10', 'TCE087@11', 'TCE087@8']);
        expect(typeOf('b')).toBe('struct { x: f64, y: int }');
        expect(typeOf('d')).toBe('struct { x: int?, y: int[], z: byte }');
    });

    test('a copied field that does not fit the target is still type.mismatch', async () => {
        const { found } = await check(`type Point = struct { x: int, y: int }
fn run(q: { x: string, y: int }) -> int {
    let f: Point = { ...q, y: "s" }
    let d: Point = { x: "s", y: 2 }
    return 0
}
`);
        expect(found).toEqual(['TCE006@3', 'TCE006@4', 'TCE087@3']);
    });
});

describe('a static field holds const data or a shared handle (3.1.17)', () => {
    test('a static that is neither is class.mutable-static, and every static is assigned once', async () => {
        const { found } = await check(`fn make() -> int[] = [1]
type Reg = class {
    let static count: int = 0
    let static items: int[] = []
    let static const limit: int = 0
    let static const names: string[] = ["a"]
    let static view: const (int[]) = [1]
    let static h: shared<int[]> = shared spawn make()
    let static hn: shared<int[]>? = null
    mut fn init() { }
    fn m() {
        Reg.count = 2
        Reg.h = shared spawn make()
        Reg.limit = 3
    }
}
fn main() -> int = 0
`);
        expect(found).toEqual(['TCE196@12', 'TCE196@13', 'TCE196@14', 'TCE33011@3', 'TCE33011@4']);
    });
});

describe('the target of a message builder (3.10.3)', () => {
    test('a target that is not the send of a channel or sender is builder.invalid-target, once', async () => {
        const { found } = await check(`type Box = class {
    mut fn init() { }
    fn send(x: int) -> int = x
}
fn ok(ch: channel<int>, s: sender<int>) {
    with ch.send => 1
    with s.send { return 2 }
}
fn bad(ch: channel<int>, s: sender<int>, r: receiver<int>, b: Box, n: int, xs: int[]) {
    with ch.trySend => 1
    with ch.nothing => 1
    with s.nothing { return 1 }
    with r.send => 1
    with r.recv => 1
    with b.send => 1
    with b.missing => 1
    with n.send => 1
    with xs.push => 1
}
fn main() -> int = 0
`);
        expect(found).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18].map(line => `TCE34026@${line}`));
    });

    test('a target whose receiver is unknown reports the receiver only', async () => {
        const { errors } = await check(`fn bad() {
    with missing.send => 1
}
fn main() -> int = 0
`);
        expect(errors.map(e => e.code)).not.toContain('TCE34026');
        expect(errors.map(e => e.code)).not.toContain('TCE016');
        expect(errors.every(e => e.range.start.line === 1 && e.range.start.character === 9)).toBe(true);
    });
});

describe('instances of a generic class (2.6.3)', () => {
    test('an endless chain is refused, also through a method with type parameters of its own', async () => {
        const { found } = await check(`type Cell<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn grow() -> int {
        let c = new Cell<T[]>([this.v])
        return 1
    }
}
type D<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn a() -> int = this.m(1)
    fn m<U>(u: U) -> int {
        let d = new D<T[]>([this.v])
        return 1
    }
}
type A<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn f() -> int { let b = new B<T[]>([this.v])  return 1 }
}
type B<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn g() -> int { let a = new A<T>(this.v)  return 1 }
}
fn main() -> int = new Cell<int>(1).grow() + new D<int>(1).a() + new A<int>(1).f()
`);
        expect(found).toEqual(['TCE498@14', 'TCE498@21', 'TCE498@5']);
    });

    test('a method with type parameters of its own is judged where it is used; one larger instance is accepted', async () => {
        const { found } = await check(`type One<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn wrap<U>(u: U) -> One<U[]> = new One<U[]>([u])
    fn larger<U>(u: U) -> int {
        let c = new One<T[]>([this.v])
        return 1
    }
}
type Fixed<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn once() -> int {
        let c = new Fixed<int[]>([1])
        return 1
    }
}
type Outer<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn f() -> int { let b = new Inner<T[]>([this.v])  return b.g() }
}
type Inner<T> = class {
    let v: T
    mut fn init(*v: T) { this.v = v }
    fn g() -> int = 1
}
fn main() -> int {
    let o = new One<int>(1)
    let w = o.wrap("a")
    return o.larger("b") + w.larger(1) + new Fixed<string>("a").once() + new Outer<int>(1).f()
}
`);
        expect(found).toEqual([]);
    });
});

describe('the message-local copy of a builder capture (3.10.3)', () => {
    test('a captured let const local fits the message type; a const type written in a type does not', async () => {
        const { found } = await check(`type Msg = struct { id: int, name: string }
fn captured(cm: sender<Msg>) {
    let const one: Msg = { id: 1, name: "n" }
    with cm.send => one
    with cm.send { return one }
    with cm.send { let alias = one  return alias }
}
fn writtenConst(cm: sender<Msg>, p: const Msg) {
    let one: const Msg = { id: 1, name: "n" }
    with cm.send => one
    with cm.send => p
}
fn constMessage(cm: sender<const Msg>) {
    let one: const Msg = { id: 1, name: "n" }
    with cm.send => one
}
fn main() -> int = 0
`);
        expect(found).toEqual(['TCE503@10', 'TCE503@11']);
    });

    test('the copy is written inside the builder; the local stays read-only outside it', async () => {
        const { found } = await check(`type Msg = struct { id: int, name: string }
fn bump(mut m: Msg) { m.id = 3 }
fn copy(cm: sender<Msg>) {
    let const one: Msg = { id: 1, name: "n" }
    with cm.send {
        let t = one
        t.id = 2
        bump(t)
        return t
    }
    with cm.send {
        one.id = 2
        return one
    }
    with cm.send {
        let f = fn() -> Msg { let t = one  t.id = 4  return t }
        return f()
    }
    one.id = 5
    let u = one
    u.id = 6
}
fn constData(cm: sender<Msg>) {
    let const one: Msg = { id: 1, name: "n" }
    let const two = one
    with cm.send {
        let t = two
        t.id = 2
        return { id: 1, name: "n" }
    }
}
fn parameter(cm: sender<Msg>, p: Msg) {
    with cm.send {
        p.id = 2
        return p
    }
}
fn main() -> int = 0
`);
        // the parameter `p` read in the builder is its copy too; line 16 is the analysis' (a lambda in the builder)
        expect(found).toEqual(['TCE481@16', 'TCE481@19', 'TCE481@21', 'TCE481@28']);
    });
});

describe('variant in a type expression (B.2)', () => {
    test('variant followed by { is a variant type; elsewhere variant is a name', async () => {
        const { document, found } = await check(`type Shape = variant { Circle(r: int), Dot }
type Box<T> = struct { v: T }
type G = Box<variant { A, B }>
type N = variant { A, B }?
type Arr = variant { A, B }[]
type F = fn(v: variant { A }) -> variant { B }
type H = struct { variant: int }
type K = class {
    let n: int
    mut fn init(variant: int) { this.n = variant }
    fn variant() -> int = this.n
}
fn take(s: variant { A, B }) -> int = 1
fn next(variant: int) -> int = variant + 1
fn cond(variant: bool, xs: int[]) -> int {
    if variant { return 1 }
    while variant { break }
    foreach x in xs { }
    return match variant { true => 1, _ => 2 }
}
fn main() -> int {
    let variant = 1
    let s: variant { Circle(r: int), Dot } = Shape.Circle(variant)
    let h: H = { variant: 2 }
    let ok = s is variant { Circle(r: int), Dot }
    let r = match s { Shape.Circle(r) => r, _ => 0 }
    return next(variant) + h.variant + new K(3).variant() + r
}
`);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(found).toEqual([]);
    });
});

describe('a return that would discard a const qualification (3.7.1)', () => {
    test('is mutability.const-escape, also for a nested qualification; another mismatch keeps its code', async () => {
        const { found } = await check(`type St = struct { n: int }
type Other = struct { s: string }
type Box<T> = struct { v: T }
type K = class {
    let xs: (const St)[] = []
    mut fn init() { }
    fn get() -> St[] = this.xs
}
fn direct(c: const St) -> St {
    return c
}
fn element(xs: (const St)[]) -> St[] {
    return xs
}
fn deeper(xs: (const St)[][]) -> St[][] {
    return xs
}
fn field(h: { v: const St }) -> { v: St } {
    return h
}
fn argument(b: Box<const St>) -> Box<St> {
    return b
}
fn body(xs: (const St)[]) -> St[] = xs
fn lambda() -> int {
    let f = fn(xs: (const St)[]) -> St[] = xs
    return 0
}
fn otherElement(xs: (const Other)[]) -> St[] {
    return xs
}
fn other(xs: Other[]) -> St[] {
    return xs
}
fn added(xs: St[]) -> (const St)[] {
    return xs
}
fn notReturn(xs: (const St)[]) -> int {
    let ys: St[] = xs
    return 0
}
fn main() -> int = 0
`);
        expect(found).toEqual(['TCE031@30', 'TCE031@33', 'TCE031@36',
            'TCE195@10', 'TCE195@13', 'TCE195@16', 'TCE195@19', 'TCE195@22', 'TCE195@24', 'TCE195@26', 'TCE195@39', 'TCE195@7']);
    });
});

describe('a let const pointer opaque handle (3.1.15.1)', () => {
    test('is refused for a mut parameter through copies and aliases, as mutability.const-write', async () => {
        const { found } = await check(`type P = opaque<ptr>
type I = opaque
type Holder = struct { p: P }
extern lib from "x" = {
    fn mkp() -> P
    fn mkpn() -> P?
    fn mki() -> I
    fn change(mut p: P) -> void
    fn read(p: P) -> int
    fn changeI(mut i: I) -> void
}
fn takes(mut p: P) { lib.change(p) }
fn same(*p: P) -> P = p
fn pair(*p: P) -> (P, int) = (p, 1)
fn refused(c: bool) {
    let const p = lib.mkp()
    lib.change(p)
    takes(p)
    let q = p
    lib.change(q)
    let r = q
    takes(r)
    let (b, m) = pair(p)
    lib.change(b)
    lib.change(same(p))
    lib.change(p as P)
    let e = if c => p else lib.mkp()
    lib.change(e)
    let const xs: P[] = [lib.mkp()]
    let [x0, x1] = xs
    lib.change(x0)
    foreach x in xs { lib.change(x) }
    let const h: Holder = { p: lib.mkp() }
    let { p: hp } = h
    lib.change(hp)
    lib.change(h.p)
    let const pn = lib.mkpn()
    let d = pn ?? lib.mkp()
    lib.change(d)
}
fn accepted() {
    let const p = lib.mkp()
    let k = lib.read(p)
    let q = lib.mkp()
    let r = q
    lib.change(r)
    let const i = lib.mki()
    let j = i
    lib.changeI(j)
}
fn main() -> int = 0
`);
        // the analysis of permissions gives these, as the compiler's does (analysis-rules 16.8)
        expect(found).toEqual([17, 18, 20, 22, 24, 25, 26, 28, 31, 32, 35, 36, 39].map(line => `TCE481@${line}`).sort());
    });
});

describe('inbox and import as names (B.2)', () => {
    const declarations = [
        'type V = variant { inbox, Ok }',
        'type V = variant { Ok, import }',
        'type C = class { let inbox: int = 0  mut fn init() { } }',
        'type C = class { let import: int = 0  mut fn init() { } }',
        'fn f(inbox: int) -> int = 1',
        'fn f(import: int) -> int = 1',
        'fn f() { let inbox = 1 }',
        'fn f() { let import = 2 }',
        'let const inbox = 1',
        'let const import = 2',
    ];
    for (const declaration of declarations) {
        test(`refused: ${declaration}`, async () => {
            const { errors } = await check(`${declaration}\nfn main() -> int = 0\n`);
            expect(errors.filter(e => e.range.start.line === 0).map(e => e.code)).toContain('TCE421');
        });
    }

    test('allowed as a method name and after a dot', async () => {
        const { document, found } = await check(`type I = interface { fn inbox() -> int  fn import() -> int }
type C = class I {
    mut fn init() { }
    fn inbox() -> int = 1
    fn import() -> int = 2
    fn all() -> int = this.inbox() + this.import()
}
fn main() -> int {
    let c = new C()
    let i: I = c
    let (tx, rx) = inbox<int>(4u)
    return c.inbox() + c.import() + i.inbox() + i.import()
}
`);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(found).toEqual([]);
    });
});

describe('the owner intrinsics of std.concurrent.shared (3.10.4)', () => {
    const manager = setup.services.shared.workspace.WorkspaceManager;
    if (!(manager instanceof TCWorkspaceManager)) throw new Error('WorkspaceManager must be an instance of TCWorkspaceManager');
    const owner = () => setup.services.shared.workspace.LangiumDocuments.all.find(d => d.uri.toString() === `${StdlibScheme}:/concurrent/shared.tc`)!;
    const intrinsicErrors = async (uri: string, text: string) => {
        await setup.initialized;
        await clearFileDocuments(setup.services.TypeC);
        const document = await setup.parse(text, { documentUri: uri });
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        const errors = (document.diagnostics ?? []).filter(d => d.severity === 1 && /process' has no member '(sharedSpawn|closeOnDrop)'/.test(d.message));
        await setup.services.shared.workspace.DocumentBuilder.update([], [document.uri]);
        return errors.map(d => d.code);
    };

    test('the standard library module itself uses them', async () => {
        await setup.initialized;
        const document = owner();
        expect(manager.isStdlibModule(document, ['concurrent', 'shared'])).toBe(true);
        const calls = AstUtils.streamAllContents(document.parseResult.value).filter(ast.isProcessStaticCall).toArray();
        expect(calls.map(c => c.member)).toEqual(['sharedSpawn', 'closeOnDrop']);
        expect(calls.map(c => setup.typeProvider.getType(c).toString())).toEqual(['process<U>', 'void']);
    });

    test('opening the loaded stdlib source from disk preserves owner intrinsics only for its original text', async () => {
        await setup.initialized;
        const text = owner().textDocument.getText();
        const uri = URI.parse(new URL('../stdlib/concurrent/shared.tc', import.meta.url).href).toString();
        expect(await intrinsicErrors(uri, text)).toEqual([]);
        expect(await intrinsicErrors(uri, text + '\nfn extra() -> int = 1\n')).toEqual(['TCE016', 'TCE016']);
    });

    test('a user file is refused', async () => {
        const { errors } = await check(`fn th() -> int = 1
fn main() -> int {
    let (tx, rx) = inbox<fn(mut int) -> void>(4u)
    let p = process.sharedSpawn(rx, th)
    process.closeOnDrop(p, tx)
    return 0
}
`);
        expect(errors.map(e => `${e.code}@${e.range.start.line + 1}`)).toEqual(['TCE016@4', 'TCE016@5']);
    });

    test('a file named and placed like the module, with its text, is refused', async () => {
        const text = owner().textDocument.getText();
        expect(await intrinsicErrors('file:///project/std/concurrent/shared.tc', text)).toEqual(['TCE016', 'TCE016']);
        expect(await intrinsicErrors('file:///project/src/concurrent/shared.tc', text)).toEqual(['TCE016', 'TCE016']);
        expect(await intrinsicErrors(`${StdlibScheme}:/user/concurrent/shared.tc`, text)).toEqual(['TCE016', 'TCE016']);
        expect(await intrinsicErrors(`${StdlibScheme}:/concurrent/shared.tc/concurrent/shared.tc`, text)).toEqual(['TCE016', 'TCE016']);
    });

    test('a namespace named like the module is refused', async () => {
        expect(await intrinsicErrors('file:///project/src/app.tc', `namespace std { namespace concurrent { namespace shared {
    fn th() -> int = 1
    fn start() -> int {
        let (tx, rx) = inbox<fn(mut int) -> void>(4u)
        let p = process.sharedSpawn(rx, th)
        process.closeOnDrop(p, tx)
        return 0
    }
} } }
fn main() -> int = 0
`)).toEqual(['TCE016', 'TCE016']);
    });

    test('other text under the module\'s own address is not the module', async () => {
        await setup.initialized;
        const real = owner();
        const other = setup.services.shared.workspace.LangiumDocumentFactory.fromString(`${real.textDocument.getText()}\nfn extra() -> int = 1\n`, real.uri);
        expect(manager.isStdlibModule(other, ['concurrent', 'shared'])).toBe(false);
        expect(manager.isStdlibModule(real, ['concurrent', 'primitives'])).toBe(false);
    });

    test('a project file std/concurrent/shared.tc is refused in a workspace', async () => {
        const text = owner().textDocument.getText();
        const diagnostics = await validateWorkspace({
            'src/std/concurrent/shared.tc': text,
            'src/concurrent/shared.tc': text,
            'src/main.tc': 'fn main() -> int = 0\n'
        });
        const refused = diagnostics.filter(d => /process' has no member '(sharedSpawn|closeOnDrop)'/.test(d.message)).map(d => `${d.path}:${d.code}`).sort();
        expect(refused).toEqual(['src/concurrent/shared.tc:TCE016', 'src/concurrent/shared.tc:TCE016',
            'src/std/concurrent/shared.tc:TCE016', 'src/std/concurrent/shared.tc:TCE016']);
    });

    test('completion does not offer them', async () => {
        for (const text of ['fn main() {\n    process.<|>\n}\n', 'fn main() {\n    let ab = 2\n    let c = <|>\n}\n', 'fn main() {\n    process.sh<|>\n}\n']) {
            await expectCompletion(setup.services.TypeC)({
                text,
                index: 0,
                assert: completions => {
                    const labels = completions.items.map(item => item.label);
                    expect(labels).not.toContain('sharedSpawn');
                    expect(labels).not.toContain('closeOnDrop');
                },
                disposeAfterCheck: true,
            });
        }
    });
});

describe('an overloaded namespace function used as a value (2.5.4, 3.9)', () => {
    const prelude = `namespace L {
    fn v(x: int) -> string = "int"
    fn v(x: string) -> int = 6
    fn one(x: int) -> int = 7
    namespace M {
        fn w(x: int) -> string = "int"
        fn w(x: string) -> int = 6
    }
}
type F = fn(x: string) -> int
fn app(f: fn(x: string) -> int) -> int = f("s")
fn pick(f: fn(x: bool) -> int) -> int = 1
fn pick(f: fn(x: string) -> int) -> int = 2
fn id<T>(*t: T) -> T = t
`;
    test('is the overload of its expected function type, by path and nested path', async () => {
        const { found, typeOf } = await check(`${prelude}type C = class {
    let f: F
    mut fn init() { this.f = L.v }
    fn m() -> fn(x: int) -> string { return L.M.w }
}
fn gen<T>(t: T) -> int {
    let g: F = L.v
    return g("a")
}
fn main() -> int {
    let d: F = L.v
    let e = L.one
    let f: fn(x: int) -> string = L.M.w
    let n: F? = L.v
    let arr: F[] = [L.v, L.M.w]
    let s: { f: F } = { f: L.v }
    let t: F = if true => L.v else L.M.w
    let u: F = match 1 { 1 => L.v, _ => L.M.w }
    let h = fn() -> F = L.v
    let p = pick(L.v)
    let q = fn(x: string) -> int = L.v(x) + L.M.w("a")
    d = L.M.w
    return app(L.v) + app(L.M.w) + d("a") + e(1) + p
}
`);
        expect(found).toEqual([]);
        expect(typeOf('p')).toBe('int');
    });

    test('without one overload of the expected type it is call.ambiguous, once', async () => {
        const { found, errors } = await check(`${prelude}type C = class {
    mut fn init() {}
    fn bad() -> fn(x: bool) -> int { return L.M.w }
}
fn gen<T>(t: T) -> int {
    let g = L.M.w
    return 0
}
fn main() -> int {
    let a = L.v
    let b: fn(x: bool) -> int = L.v
    let c: int = L.v
    let m: fn(x: int, y: int) -> int = L.M.w
    let u = L.v as F
    return 0
}
`);
        expect(found).toEqual(['TCE450@17', 'TCE450@20', 'TCE450@24', 'TCE450@25', 'TCE450@26', 'TCE450@27', 'TCE450@28']);
        expect(errors.find(e => e.range.start.line === 24)?.message).toContain("no single overload has the parameter types of 'fn(x: bool) -> int'");
    });

    test('a bare overloaded name under a cast has no expected type', async () => {
        const { found } = await check(`fn v(x: int) -> int = 5
fn v(x: string) -> int = 6
fn one(x: int) -> int = 7
type F = fn(x: string) -> int
type G = fn(x: int) -> int
fn main() -> int {
    let u = v as F
    let w = one as G
    return 0
}
`);
        expect(found).toEqual(['TCE450@7']);
    });
});

describe('a bare name as a type pattern is a written type (2.11.5, 2.9.17)', () => {
    const prelude = `type I = interface { fn g() -> int }
type GI<T> = interface { fn h() -> T }
type V<T> = variant { A(x: T), B }
type D<T> = class { let v: T  mut fn init(*v: T) { this.v = v }  fn g() -> int = 3 }
type AL<T> = D<T>
type Z = D<int>
type P = class { mut fn init() {}  fn g() -> int = 1 }
type Im = impl { fn m() -> int = 1 }
`;
    test('a generic type without its arguments is type.argument-count, an implementation impl.not-a-type', async () => {
        const { found } = await check(`${prelude}fn a(i: I, d: D<int>, v: V<int>) -> int {
    match i {
        D { return 1 }
        GI { return 2 }
        AL { return 3 }
        Im { return 4 }
        _ { }
    }
    match d {
        D { return 1 }
    }
    match v {
        V { return 1 }
        _ { }
    }
    return match i {
        D => 1,
        Im => 2,
        _ => 0
    }
}
fn nested(xs: I[], s: { x: I }) -> int {
    match xs {
        [D] { return 1 }
        [Im, _] { return 2 }
        _ { }
    }
    match s {
        { x: D } { return 1 }
        _ { }
    }
    match s.x {
        D, Im { return 1 }
        _ { return 0 }
    }
}
`);
        expect(found).toEqual(['TCE140@11', 'TCE140@12', 'TCE140@13', 'TCE140@18', 'TCE140@21', 'TCE140@25', 'TCE140@32', 'TCE140@37',
            'TCE140@41', 'TCE463@14', 'TCE463@26', 'TCE463@33', 'TCE463@41']);
    });

    test('a type that takes no arguments, an alias with them and a type parameter are accepted; a binding is not a type', async () => {
        const { found } = await check(`${prelude}fn a<T>(i: I, t: T) -> int {
    match i {
        P { return 1 }
        Z { return 2 }
        D<string> { return 3 }
        T { return 4 }
        other { return 5 }
    }
}
`);
        expect(found).toEqual([]);
    });
});

describe('overloads that differ only in a const at the top of a parameter type (2.5.4, 3.1.29)', () => {
    const prelude = `type Pt = { x: int }
type Qt = { x: int }
type CQ = const Qt
type Cls = class { mut fn init() {} }
`;
    test('functions, in a namespace and in a block, under two names of one struct', async () => {
        const { found } = await check(`${prelude}fn a(p: Pt) -> int = 1
fn a(p: const Pt) -> int = 2
fn b(p: Pt) -> int = 1
fn b(p: const Qt) -> int = 2
fn c(p: Pt) -> int = 1
fn c(p: CQ) -> int = 2
fn d(p: Pt, q: const Pt) -> int = 1
fn d(p: const Pt, q: Pt) -> int = 2
fn e(p: Cls) -> int = 1
fn e(p: const Cls) -> int = 2
fn f(p: Pt[]) -> int = 1
fn f(p: const (Qt[])) -> int = 2
fn g(mut p: Pt) -> int = 1
fn g(p: const Qt) -> int = 2
namespace N {
    fn a(p: Pt, n: int) -> int = 1
    fn a(p: const Qt, n: int) -> int = 2
}
fn main() -> int {
    fn inner(p: Pt) -> int = 1
    fn inner(p: const Qt) -> int = 2
    return 0
}
`);
        expect(found).toEqual(['TCE05004@10', 'TCE05004@12', 'TCE05004@14', 'TCE05004@16', 'TCE05004@18', 'TCE05004@21', 'TCE05004@25',
            'TCE05004@6', 'TCE05004@8']);
    });

    test('methods of a class, an interface and an implementation', async () => {
        const { found } = await check(`${prelude}type K = class {
    mut fn init() {}
    fn m(a: Pt) -> int = 1
    fn m(a: const Qt) -> int = 2
}
type I = interface {
    fn m(a: Pt) -> int
    fn m(a: const Qt) -> int
}
type Im = impl {
    fn m(a: Pt) -> int = 1
    fn m(a: const Qt) -> int = 2
}
type A = impl { fn put(x: const Pt) -> int = 1 }
type H = class {
    impl A()
    mut fn init() {}
    fn put(x: Qt) -> int = 2
}
`);
        expect(found).toEqual(['TCE05004@12', 'TCE05004@16', 'TCE05004@22', 'TCE05004@8']);
    });

    test('a const below an array or a nullable is another type; two const parameters of one type are duplicates', async () => {
        const { found } = await check(`${prelude}fn a(p: Pt[]) -> int = 1
fn a(p: const Qt[]) -> int = 2
fn b(p: Pt?) -> int = 1
fn b(p: const Qt?) -> int = 2
fn c(p: const Pt) -> int = 1
fn c(p: const Qt) -> int = 2
fn d(p: Pt) -> int = 1
fn d(p: const { y: int }) -> int = 2
`);
        expect(found).toEqual(['TCE060@10']);
    });
});

describe('type arguments that make two methods of an instance one signature (3.9, 2.3.2)', () => {
    const prelude = `type Pt = { x: int }
type Qt = { x: int }
type G<T> = class { mut fn init() {}  fn get(x: T) -> int = 1  fn get(x: Pt) -> int = 2 }
type G2<T> = class { let v: T  mut fn init(*v: T) { this.v = v }  fn get(x: T) -> int = 1  fn get(x: Pt) -> int = 2 }
type J<X> = interface { fn get(x: X) -> int  fn get(x: Pt) -> int }
type A2<P> = impl { fn put(x: P) -> int = 1  fn put(x: int) -> int = 2 }
type A3<P> = impl { fn put(x: P) -> int = 1 }
`;
    test('the instance is reported where it is written, in every type position', async () => {
        const { found, errors } = await check(`${prelude}type Al = G<Qt>
type J2 = interface J<Qt> { fn other() -> int }
type St = struct { g: G<Pt>? }
type Vr = variant { A(g: G<Pt>?), N }
fn p(j: J<Qt>) -> int = 1
fn r() -> J<Qt>? = null
fn arr(j: J<Qt>[]) -> int = 1
fn fnty(f: fn(j: J<Qt>) -> int) -> int = 1
fn main() -> int {
    let b = new G<Pt>()
    let c: G<{ x: int }>? = null
    let pt: Pt = { x: 1 }
    let e = new G2(pt)
    let l = null as G<Pt>?
    let m = fn(x: G<Pt>?) -> int = 1
    return 0
}
`);
        expect(found).toEqual(['TCE060@10', 'TCE060@11', 'TCE060@12', 'TCE060@13', 'TCE060@14', 'TCE060@15', 'TCE060@17', 'TCE060@18',
            'TCE060@20', 'TCE060@21', 'TCE060@22', 'TCE060@8', 'TCE060@9']);
        expect(errors.find(e => e.range.start.line === 7)?.message).toContain("'G<Qt>' has two 'get' methods");
    });

    test('an adoption whose type arguments make two of its methods one signature is reported once, at the adoption', async () => {
        const { found } = await check(`${prelude}type H3 = class {
    impl A2<int>()
    mut fn init() {}
}
type H4 = class {
    impl A2<string>()
    mut fn init() {}
}
`);
        expect(found).toEqual(['TCE060@9']);
    });

    test('adopted and class methods of a generic class are one set in each instance', async () => {
        const { found } = await check(`${prelude}type GA<T> = class {
    impl A3<T>()
    mut fn init() {}
    fn put(x: int) -> int = 2
}
type GB<T> = class {
    impl A3<T>()
    impl A3<int>()
    mut fn init() {}
}
type Alias<T> = GA<T>
fn main() -> int {
    let a: GA<int>? = null
    let b: GB<int>? = null
    let c: Alias<int>? = null
    let ok: GA<string>? = null
    return 0
}
`);
        expect(found).toEqual(['TCE060@20', 'TCE060@21', 'TCE060@22']);
    });

    test('other type arguments, generic code and a pair the declaration already has are not reported at the instance', async () => {
        const { found } = await check(`${prelude}type Dup<T> = class { mut fn init() {}  fn a(x: T) -> int = 1  fn a(x: T) -> int = 2 }
type Step<T> = interface { fn f(x: Step<T>) -> int  fn f(x: Step<T?>) -> int }
type W<T> = class { let g: G<T>?  mut fn init() { this.g = null } }
fn gen<T>(g: G<T>?, j: J<T[]>?) -> int = 1
fn main() -> int {
    let a = new G<int>()
    let b: J<string>? = null
    let c: G<{ y: int }>? = null
    let d: Dup<int>? = null
    let e: G<Pt[]>? = null
    return a.get(1)
}
`);
        expect(found).toEqual(['TCE061@8']);
    });
});

describe('an override replaces the adopted method of its parameter types, whatever their names (3.1.18.4, 2.3.2)', () => {
    test('a call reaches the override: the adopted method is no candidate', async () => {
        const { found } = await check(`type Pt = { x: int }
type Qt = { x: int }
type A<P> = impl { fn put(x: P) -> int = 1 }
type An = impl { fn put(x: Pt) -> int = 1  fn put(x: int) -> int = 3 }
type Am = impl { fn put(mut x: Pt) -> int = 1 }
type H2 = class {
    impl A<Pt>()
    mut fn init() {}
    override fn put(x: Qt) -> int = 2
}
type H3 = class {
    impl An()
    mut fn init() {}
    override fn put(x: { x: int }) -> int = 2
}
type H4 = class {
    impl A<Pt[]>()
    mut fn init() {}
    override fn put(x: Qt[]) -> int = 2
}
type H5 = class {
    impl Am()
    mut fn init() {}
    override fn put(x: Qt) -> int = 2
}
type H6 = class {
    impl A<Pt>()
    mut fn init() {}
    override fn put(x: { y: int }) -> int = 2
}
fn main() -> int {
    let q: Qt = { x: 1 }
    let p: Pt = { x: 1 }
    return new H2().put({ x: 1 }) + new H2().put(q) + new H2().put(p) + new H3().put(q) + new H3().put(1) +
        new H4().put([q]) + new H5().put(p)
}
`);
        expect(found).toEqual(['TCE068@29']);
    });
});

describe('an overloaded function as an argument of an overloaded method call (3.9 step 3, 2.5.4)', () => {
    const prelude = `fn v(x: int) -> int = 5
fn v(x: string) -> int = 6
namespace L { fn w(x: int) -> int = 7  fn w(x: string) -> int = 8 }
type C = class {
    mut fn init() {}
    fn m(f: fn(x: bool) -> int) -> int = 1
    fn m(f: fn(x: string) -> int) -> int = 2
    fn both(f: fn(x: int) -> int) -> int = 1
    fn both(f: fn(x: string) -> int) -> int = 2
    fn none(f: fn(x: bool) -> int) -> int = 1
    fn none(f: fn(x: f64) -> int) -> int = 2
    fn two(f: fn(x: int) -> int, n: int) -> int = 1
    fn two(f: fn(x: string) -> int, n: string) -> int = 2
    static fn s(f: fn(x: bool) -> int) -> int = 1
    static fn s(f: fn(x: string) -> int) -> int = 2
}
type I = interface {
    fn m(f: fn(x: bool) -> int) -> int
    fn m(f: fn(x: string) -> int) -> int
}
type D = class {
    let n: int
    mut fn init(f: fn(x: bool) -> int) { this.n = 1 }
    mut fn init(f: fn(x: string) -> int) { this.n = 2 }
}
type Gc<T> = class {
    mut fn init() {}
    fn m(f: fn(x: T) -> int) -> int = 1
    fn m(f: fn(x: bool) -> int) -> int = 2
}
`;
    test('the candidate the name fits is called: instance, static, interface, init, generic instance and optional call', async () => {
        const { found, errors } = await check(`${prelude}fn viaI(i: I) -> int = i.m(v)
fn opt(cn: C?, g: (fn(f: fn(x: string) -> int) -> int)?) -> int = (cn?.m(v) ?? 0) + (g?(v) ?? 0)
fn main() -> int {
    let c = new C()
    let g = new Gc<string>()
    return c.m(v) + new C().m(v) + c.m(L.w) + c.two(v, 1) + c.two(L.w, "s") + C.s(v) + new D(v).n + g.m(v)
}
`);
        expect(errors.map(e => e.message)).toEqual([]);
        expect(found).toEqual([]);
    });

    test('two candidates the name fits are call.ambiguous; when none does, the name alone is the error', async () => {
        const { found } = await check(`${prelude}fn main() -> int {
    let c = new C()
    let a = c.both(v)
    let b = c.none(v)
    return a + b
}
`);
        expect(found).toEqual(['TCE450@33', 'TCE450@33', 'TCE450@34']);
    });
});

describe('a tuple type through a name (2.5.7, 2.3.2)', () => {
    const prelude = `type B<T> = class { let v: T?  mut fn init() { this.v = null } }
type GA<T> = struct { v: T }
fn pair() -> (int, int) = (1, 2)
`;
    test('a function result only: not a parameter, variable, field, element, nullable or type argument', async () => {
        const { found } = await check(`${prelude}type Pair = (int, int)
type P3 = Pair
type P2<T> = (T, int)
type FP = fn(x: Pair) -> int
type I = interface { fn m(x: Pair) -> int  fn r() -> Pair }
type Cl = class {
    let a: Pair? = null
    mut fn init() {}
    fn m(x: P3) -> int = 1
    fn r() -> Pair = pair()
}
type S = struct { a: Pair }
type W = variant { A(x: Pair), N }
type Al = GA<Pair>
fn nest() -> (int, Pair) = (1, pair())
fn nul() -> Pair? = null
fn byName(x: Pair) -> int = 1
fn byGen(x: P2<int>) -> int = 1
fn locals() -> int {
    let xs: Pair[] = []
    let b = new B<Pair>()
    let l = fn(p: Pair) -> int = 1
    let t = 1 is Pair
    let g: GA<P2<int>>? = null
    return 0
}
`);
        expect(found).toEqual(['TCE499@10', 'TCE499@12', 'TCE499@15', 'TCE499@16', 'TCE499@17', 'TCE499@19',
            'TCE499@20', 'TCE499@21', 'TCE499@23', 'TCE499@24', 'TCE499@25', 'TCE499@26', 'TCE499@27', 'TCE499@7', 'TCE499@8', 'TCE500@18']);
    });

    test('the name is a result type, of a function, a method, a function type and a lambda, and its value is destructured', async () => {
        const { found } = await check(`${prelude}type Pair = (int, int)
type P3 = Pair
type FT = fn(x: int) -> Pair
type Cl = class {
    mut fn init() {}
    fn r() -> Pair = pair()
}
fn named() -> Pair = (1, 2)
fn named3() -> P3 = named()
cfn co() -> Pair { yield (1, 2)  return (3, 4) }
fn main() -> int {
    let l = fn() -> Pair = (1, 2)
    let (a, b) = named()
    let (c, d) = named3()
    let (e, f) = new Cl().r()
    let (g, h) = l()
    return a + b + c + d + e + f + g + h
}
`);
        expect(found).toEqual([]);
    });
});
