import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import { validateWorkspace } from './workspace-test-utils.js';

const setup = setupLanguageServices();

type Found = [code: string, line: number];

async function errorsOf(source: string): Promise<{ found: Found[]; dump: string }> {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    const found = errors.map((d): Found => [String(d.code), d.range.start.line + 1])
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    return { found, dump: JSON.stringify(errors.map(e => [e.code, e.range.start.line + 1, e.message])) };
}

async function expectErrors(source: string, expected: Found[]): Promise<void> {
    const { found, dump } = await errorsOf(source);
    expect(found, dump).toEqual(expected);
}

async function workspaceErrors(files: Record<string, string>, path: string): Promise<Found[]> {
    const diagnostics = await validateWorkspace(files);
    return diagnostics.filter(d => d.severity === 1 && d.path === path)
        .map((d): Found => [String(d.code), d.line + 1])
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
}

describe('enum backing type (3.1.13)', () => {
    const aliases = [
        'type Tiny = byte',
        'type Tiny2 = Tiny',
        'type Word = uint',
        'type Gen<T> = T',
        'namespace N { type Signed = int }',
        'type K1 = enum as int { A = -1, B }',
        '',
    ].join('\n');

    test('int, uint, byte and an alias of one of them are accepted, and the enum is a number of that type', async () => {
        await expectErrors(aliases + [
            'type K2 = enum as uint { A, B = 300 }',
            'type G1 = enum as Gen<byte> { A, B }',
            'type K3 = enum as byte { A, B }',
            'type A1 = enum as Tiny { A, B }',
            'type A2 = enum as Tiny2 { A, B }',
            'type A4 = enum as N.Signed { A = -5, B }',
            'type A5 = enum as Word { A, B = 300 }',
            'fn main() -> int {',
            '    let n: byte = A1.B + (1 as byte)',
            '    let m: byte = A2.B + (1 as byte)',
            '    let w: uint = A5.B + 1u',
            '    let i: int = A4.A + 5',
            '    return 0',
            '}',
        ].join('\n'), []);
    });

    test.each([
        ['string', 'type R = enum as string { A }'],
        ['f64', 'type R = enum as f64 { A }'],
        ['bool', 'type R = enum as bool { A }'],
        ['an enum', 'type R = enum as K1 { A }'],
        ['a type parameter', 'type R<T> = enum as T { A }'],
        ['a nullable', 'type R = enum as int? { A }'],
        ['an array', 'type R = enum as int[] { A }'],
        ['the enum itself', 'type R = enum as R { A }'],
    ])('%s is not a backing type', async (_what, line) => {
        await expectErrors(aliases + line + '\n', [['TCE32005', 7]]);
    });

    test('an alias of something else is refused, the alias of byte beside it is accepted', async () => {
        await expectErrors('type Text = string\ntype Small = byte\ntype R = enum as Text { A }\ntype S = enum as Small { A }\n',
            [['TCE32005', 3]]);
    });

    test('a name that does not resolve is the error of an unknown type anywhere else', async () => {
        const inEnum = await errorsOf('type U = enum as banana { A }\n');
        const inParameter = await errorsOf('fn unknown(x: banana) -> int = 1\n');
        expect(inEnum.found.length, inEnum.dump).toBeGreaterThan(0);
        expect(inEnum.found, inEnum.dump).toEqual(inParameter.found);
        expect(inEnum.found.some(([code]) => code === 'TCE32005')).toBe(false);
    });

    test('the values are checked against the resolved type', async () => {
        await expectErrors(aliases + [
            'type Fits = enum as Tiny { A = 255 }',
            'type Over = enum as Tiny { A = 256 }',
            'type Low = enum as N.Signed { A = -1, B }',
            'type Neg = enum as Word { A = -1, B }',
        ].join('\n') + '\n', [['TCE354', 8], ['TCE354', 10]]);
    });

    test('an operand of an alias-backed enum has the resolved type', async () => {
        await expectErrors(aliases + [
            'type A5 = enum as Word { A, B = 300 }',
            'fn main() -> int {',
            '    let right: uint = A5.B + 1u',
            '    let wrong: int = A5.B + 1u',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE006', 10]]);
    });

    test('an imported alias is a backing type; an imported alias of string is not', async () => {
        const found = await workspaceErrors({
            'src/lib.tc': 'type Small = byte\ntype Wide = int\ntype Text = string\ntype LibEnum = enum as Wide { Neg = -2, Zero = 0 }\n',
            'src/main.tc': [
                'from lib import Small, Text, LibEnum',
                'type A = enum as Small { A, B }',
                'type R = enum as Text { A }',
                'type Over = enum as Small { A = 256 }',
                'fn main() -> int {',
                '    let b: byte = A.B + (1 as byte)',
                '    let l: int = LibEnum.Neg + 2',
                '    let wrong: byte = LibEnum.Neg + 2',
                '    return 0',
                '}',
            ].join('\n') + '\n',
        }, 'src/main.tc');
        expect(found).toEqual([['TCE32005', 3], ['TCE354', 4], ['TCE006', 8]]);
        expect(await workspaceErrors({
            'src/lib.tc': 'type Small = byte\ntype Wide = int\ntype LibEnum = enum as Wide { Neg = -2, Zero = 0 }\n',
            'src/main.tc': 'from lib import Small\ntype A = enum as Small { A, B }\nfn main() -> int = 0\n',
        }, 'src/lib.tc')).toEqual([]);
    });
});

describe('a cast gives no context to an overloaded function name (3.4.2)', () => {
    const head = [
        'type F = fn(int) -> int',
        'type G = fn(string) -> string',
        'fn over(x: int) -> int = x',
        'fn over(x: string) -> string = x',
        'fn single(x: int) -> int = x',
        '',
    ].join('\n');

    test('`over as F` is call.ambiguous; an annotation selects the overload', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let a = over as F',
            '    let b = (over) as G',
            '    let c: F = over',
            '    let d: G = over',
            '    let e = single as F',
            '    let f = (c as F)(1)',
            '    return c(1) + e(1) + f + d("x").length() as int',
            '}',
        ].join('\n') + '\n', [['TCE450', 7], ['TCE450', 8]]);
    });
});

describe('a type declaration may name a tuple (2.5.7)', () => {
    const head = [
        'type Pair = (int, int)',
        'type Again = Pair',
        'type P2<T> = (T, int)',
        'type Arr<T> = T[]',
        'namespace N { type NP = (int, string) }',
        'type Box<T> = struct { v: T }',
        '',
    ].join('\n');

    test('the alias is accepted where the tuple is: a function, coroutine and method result', async () => {
        await expectErrors(head + [
            'fn ok1() -> Pair = (1, 2)',
            'fn ok2() -> Again = ok1()',
            'fn ok3() -> P2<int> = (1, 2)',
            'fn ok4() -> N.NP = (1, "a")',
            'cfn ok6() -> Pair { yield (1, 2)  return (3, 4) }',
            'type I = interface { fn m() -> Pair }',
            'type C = class {',
            '    mut fn init() {}',
            '    fn m() -> Pair = (1, 2)',
            '    static fn s() -> Again = (1, 2)',
            '}',
            'fn main() -> int {',
            '    let (a, b) = ok1()',
            '    let (c, d) = ok2()',
            '    let (e, f) = ok3()',
            '    return a + b + c + d + e + f',
            '}',
        ].join('\n') + '\n', []);
    });

    test.each([
        ['a parameter', 'fn r(x: Again) -> int = 1'],
        ['a parameter through a namespace', 'fn r(x: N.NP) -> int = 1'],
        ['a parameter of a generic alias of a tuple', 'fn r(x: P2<int>) -> int = 1'],
        ['a type argument of a generic alias, as a parameter', 'fn r(x: Arr<Pair>) -> int = 1'],
        ['a type argument of a generic alias, as a result', 'fn r() -> Arr<Again> = []'],
        ['a parameter of a function type', 'fn r(f: fn(p: Again) -> int) -> int = 1'],
        ['a struct field', 'type S = struct { a: Again }'],
        ['a class attribute', 'type K = class { let a: Pair = ok1()  mut fn init() {} }'],
        ['a variant constructor field', 'type V = variant { A(x: Pair), B }'],
        ['a global', 'let const g: Again = ok1()'],
        ['an array element', 'fn r() -> int { let w: Again[] = []  return 0 }'],
        ['a type argument', 'fn r() -> int { let x: Box<Pair>? = null  return 0 }'],
        ['a type argument through a namespace', 'fn r() -> int { let z: Box<N.NP>? = null  return 0 }'],
    ])('%s named by the alias is tuple.misplaced-type', async (_what, line) => {
        const { found, dump } = await errorsOf(head + 'fn ok1() -> Pair = (1, 2)\n' + line + '\n');
        expect(found.filter(([code]) => code === 'TCE499'), dump).toEqual([['TCE499', 8]]);
    });

    test('a tuple alias inside a tuple is tuple.nested; the flat alias beside it is accepted', async () => {
        await expectErrors('type Pair = (int, int)\ntype Flat = (int, int, int)\ntype Nest = (Pair, int)\n', [['TCE500', 3]]);
    });

    test('a written tuple is still refused outside a result and a type declaration', async () => {
        await expectErrors('type Pair = (int, int)\nfn ok() -> (int, int) = (1, 2)\nfn bad(x: (int, int)) -> int = 1\n', [['TCE499', 3]]);
    });

    test('an imported tuple alias is a result type and nothing else', async () => {
        const files = {
            'src/lib.tc': 'type LibPair = (int, int)\nfn libPair() -> LibPair = (20, 22)\n',
            'src/main.tc': [
                'from lib import LibPair, libPair',
                'type Box<T> = struct { v: T }',
                'fn ok() -> LibPair = libPair()',
                'fn r3(x: LibPair) -> int = 1',
                'type V = variant { A(x: LibPair), N }',
                'fn main() -> int {',
                '    let x: Box<LibPair>? = null',
                '    let (a, b) = ok()',
                '    return a + b',
                '}',
            ].join('\n') + '\n',
        };
        expect(await workspaceErrors(files, 'src/main.tc')).toEqual([['TCE499', 4], ['TCE499', 5], ['TCE499', 7]]);
        expect(await workspaceErrors(files, 'src/lib.tc')).toEqual([]);
    });
});

describe('an attribute initializer and a parameter default take the declared type as context (3.4.2)', () => {
    const head = [
        'type F = fn(int) -> int',
        'type G = fn(string) -> string',
        'fn over(x: int) -> int = x',
        'fn over(x: string) -> string = x',
        '',
    ].join('\n');

    test('an overloaded name, a lambda with untyped parameters and an empty literal are typed by it', async () => {
        await expectErrors(head + [
            'type K = class {',
            '    let f: F = over',
            '    let h: G = over',
            '    let g: fn(int) -> int = fn(x) = x + 1',
            '    let g2: F = fn(x) = x + 1',
            '    let xs: int[] = []',
            '    let n: uint = 5',
            '    let static const sf: F = over',
            '    let static const sg: F = fn(x) = x + 1',
            '    let bad: int[] = [1u]',
            '    mut fn init() {}',
            '    fn run(p: F = over) -> int = p(1)',
            '    fn run2(p: F = fn(x) = x + 1) -> int = p(1)',
            '    fn run3(ys: int[] = []) -> int = ys.length as int',
            '    static fn srun(p: F = fn(x) = x + 2) -> int = p(1)',
            '}',
            'fn free1(p: F = over) -> int = p(1)',
            'fn free2(p: F = fn(x) = x + 1) -> int = p(1)',
            'fn free3(ys: int[] = []) -> int = ys.length as int',
            'fn free4(n: uint = 7) -> uint = n',
            'fn main() -> int {',
            '    let k = new K()',
            '    return k.f(1) + k.g(1) + k.g2(1) + k.run() + k.run2() + k.run3() + K.srun() + free1() + free2() + free3() + K.sf(1) + K.sg(1)',
            '}',
        ].join('\n') + '\n', [['TCE006', 14]]);
    });

    test('the restrictions on default values stay (2.5.3)', async () => {
        await expectErrors(head + [
            'type K = class {',
            '    let f: F = over',
            '    mut fn init() {}',
            '    fn usesThis(p: F = fn(x) = this.f(x)) -> int = p(1)',
            '    fn usesParam(q: int, p: F = fn(x) = x + q) -> int = p(1)',
            '    fn usesNeither(q: int, p: F = fn(x) = x + 1) -> int = p(q)',
            '}',
            'fn wrong(n: uint = "seven") -> uint = n',
            'fn right(n: uint = 7) -> uint = n',
            'fn after(a: int = 1, b: int) -> int = a + b',
            'fn before(b: int, a: int = 1) -> int = a + b',
        ].join('\n') + '\n', [['TCE027', 8], ['TCE027', 9], ['TCE026', 12], ['TCE025', 14]]);
    });

    test('a lambda typed by the context is checked against it', async () => {
        await expectErrors(head + [
            'type K = class {',
            '    let good: F = fn(x) = x + 1',
            '    let bad: F = fn(x) = "s"',
            '    mut fn init() {}',
            '}',
        ].join('\n') + '\n', [['TCE006', 7]]);
    });
});

describe('one optional comma after a method (B.5)', () => {
    test.each([
        ['interface, between', 'type T = interface { fn a() -> int, fn b() -> int }'],
        ['interface, after the last', 'type T = interface { fn a() -> int, }'],
        ['class, after a block body and an expression body', 'type T = class { mut fn init() {}, fn a() -> int { return 1 }, fn b() -> int = 2 }'],
        ['class, after a static method and the last method', 'type T = class { mut fn init() {}  static fn s() -> int = 1, fn b() -> int = 2, }'],
        ['class, before an attribute', 'type T = class { mut fn init() {},\n    let x: int = 1 }'],
        ['class, the comma on its own line', 'type T = class { mut fn init() {}\n    fn a() -> int = 1\n    ,\n    fn b() -> int = 2 }'],
        ['class, no comma', 'type T = class { mut fn init() {}  fn a() -> int = 1  fn b() -> int = 2 }'],
        ['implementation', 'type T = impl { fn a() -> int = 1, fn b() -> int { return 2 }, }'],
        ['prototype', 'type T = struct { x: int, y: int, }\nprototype T { fn sum() -> int = this.x + this.y, fn first() -> int { return this.x }, }'],
        ['prototype, no comma', 'type T = struct { x: int }\nprototype T { fn a() -> int = 1  fn b() -> int = 2 }'],
    ])('accepted: %s', async (_what, source) => {
        await expectErrors(source + '\n', []);
    });

    test.each([
        ['class, after an attribute', 'type T = class { let x: int, mut fn init() { this.x = 1 } }'],
        ['class, after the last attribute', 'type T = class { mut fn init() {}  let x: int = 1, }'],
        ['class, before the first member', 'type T = class { , mut fn init() {} }'],
        ['class, two commas', 'type T = class { mut fn init() {}  fn a() -> int = 1,, fn b() -> int = 2 }'],
        ['class, after a static block', 'type T = class { mut fn init() {}  static { }, }'],
        ['interface, two commas', 'type T = interface { fn a() -> int,, fn b() -> int }'],
        ['interface, before the first member', 'type T = interface { , fn a() -> int }'],
        ['implementation, two commas', 'type T = impl { fn a() -> int = 1,, fn b() -> int = 2 }'],
        ['implementation, before the first member', 'type T = impl { , fn a() -> int = 1 }'],
        ['prototype, two commas', 'type T = struct { x: int }\nprototype T { fn a() -> int = 1,, fn b() -> int = 2 }'],
        ['prototype, before the first member', 'type T = struct { x: int }\nprototype T { , fn a() -> int = 1 }'],
    ])('refused: %s', async (_what, source) => {
        const { found, dump } = await errorsOf(source + '\n');
        expect(found.map(([code]) => code), dump).toContain('TCE421');
        expect(found.every(([code]) => code === 'TCE421'), dump).toBe(true);
    });

    test.each([
        ['struct, trailing', 'type T = struct { x: int, y: int, }', true],
        ['struct, two commas', 'type T = struct { x: int,, y: int }', false],
        ['struct, leading', 'type T = struct { , x: int }', false],
        ['variant, trailing', 'type T = variant { A(x: int), B, }', true],
        ['variant, two commas', 'type T = variant { A(x: int),, B }', false],
        ['variant, leading', 'type T = variant { , B }', false],
        ['enum, trailing', 'type T = enum { A, B, }', true],
        ['enum, two commas', 'type T = enum { A,, B }', false],
        ['enum, leading', 'type T = enum { , B }', false],
    ])('the separators of other bodies are their own: %s', async (_what, source, accepted) => {
        const { found, dump } = await errorsOf(source + '\n');
        expect(found.some(([code]) => code === 'TCE421'), dump).toBe(!accepted);
    });

    test('the methods around a comma are members', async () => {
        await expectErrors([
            'type Body = class { mut fn init() {}, fn a() -> int { return 1 }, fn b() -> int = 2 }',
            'type P = struct { x: int, y: int, }',
            'prototype P { fn sum() -> int = this.x + this.y, fn first() -> int { return this.x }, }',
            'fn main() -> int {',
            '    let b = new Body()',
            '    let p: P = { x: 1, y: 2 }',
            '    return b.a() + b.b() + p.sum() + p.first()',
            '}',
        ].join('\n') + '\n', []);
    });
});

describe('type arguments on a variant constructor (2.5.5)', () => {
    const head = [
        'type Payload<T> = variant { Value(v: T), None }',
        'type IntPayload = Payload<int>',
        'type Again = IntPayload',
        'type Plain = variant { One(v: int), Zero }',
        'namespace N { type P = Payload<int> }',
        '',
    ].join('\n');

    test.each([
        ['an alias that gives them all', 'let a = IntPayload.Value<string>("x")'],
        ['the same alias, with the argument it already has', 'let a = IntPayload.Value<int>(1)'],
        ['an alias of that alias', 'let a = Again.Value<int>(1)'],
        ['a variant that is not generic', 'let a = Plain.One<int>(1)'],
        ['an alias in a namespace', 'let a = N.P.Value<int>(1)'],
        ['a constructor without fields, called', 'let a = IntPayload.None<int>()'],
        ['a constructor without fields, not called', 'let a = IntPayload.None<int>'],
    ])('through %s it is type.not-generic', async (_what, line) => {
        await expectErrors(head + 'fn main() -> int {\n    ' + line + '\n    return 0\n}\n', [['TCE141', 7]]);
    });

    test('without type arguments the same constructors are accepted', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let ok1: Payload<int> = IntPayload.Value(1)',
            '    let ok2: Payload<int> = Payload.Value<int>(1)',
            '    let ok3: Plain = Plain.One(1)',
            '    let ok4: IntPayload = IntPayload.None()',
            '    let ok5: Payload<int> = N.P.Value(1)',
            '    let ok6: Payload<int> = Payload.None<int>',
            '    let ok7: Payload<int> = Again.Value(1)',
            '    let ok8: Payload<int> = Again.None',
            '    let ok9: Payload<int> = N.P.None',
            '    return 0',
            '}',
        ].join('\n') + '\n', []);
    });

    test('a constructor reached through an alias has the alias\'s type arguments', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let right: Payload<int> = Again.Value(1)',
            '    let wrong: Payload<string> = Again.Value(1)',
            '    let other: Payload<string> = N.P.Value(1)',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE006', 8], ['TCE006', 9]]);
    });

    test('a wrong count on a generic variant stays generic.argument-count', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let count = Payload.Value<int, int>(1)',
            '    let bare = Payload.None<int, int>',
            '    let right = Payload.Value<int>(1)',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE133', 7], ['TCE476', 8]]);
    });
});

describe('a constructor value belongs to one instance of its variant (3.3.3)', () => {
    const head = [
        'type Payload<T> = variant { Value(v: T), None }',
        'type IntPayload = Payload<int>',
        'type Again = IntPayload',
        'namespace N { type P = Payload<int> }',
        'type Res<T, E> = variant { Ok(v: T), Err(e: E) }',
        'type IntRes = Res<int, int>',
        'fn take(p: Payload<string>) -> int = 1',
        'fn takeInt(p: Payload<int>) -> int = 1',
        '',
    ].join('\n');
    const inMain = (line: string) => head + 'fn main() -> int {\n    ' + line + '\n    return 0\n}\n';

    test.each([
        ['through an alias that fixes the argument', 'let c: Payload<string> = IntPayload.None', 'let c: Payload<int> = IntPayload.None'],
        ['called', 'let c: Payload<string> = IntPayload.None()', 'let c: Payload<int> = IntPayload.None()'],
        ['through an alias of the alias', 'let c: Payload<string> = Again.None', 'let c: Payload<int> = Again.None'],
        ['through a namespace path', 'let c: Payload<string> = N.P.None', 'let c: Payload<int> = N.P.None'],
        ['with its type argument and no call', 'let c: Payload<string> = Payload.None<int>', 'let c: Payload<int> = Payload.None<int>'],
        ['with its type argument and a call', 'let c: Payload<string> = Payload.None<int>()', 'let c: Payload<int> = Payload.None<int>()'],
        ['through the instance', 'let c: Payload<string> = Payload<int>.None', 'let c: Payload<int> = Payload<int>.None'],
        ['as an argument', 'let c = take(IntPayload.None)', 'let c = takeInt(IntPayload.None)'],
        ['with a payload, the other argument fixed by an alias', 'let c: Res<int, string> = IntRes.Ok(1)', 'let c: Res<int, int> = IntRes.Ok(1)'],
        ['with a payload, the other argument written', 'let c: Res<int, string> = Res.Ok<int, int>(1)', 'let c: Res<int, int> = Res.Ok<int, int>(1)'],
    ])('a constructor %s fits its own instance only', async (_what, refused, accepted) => {
        const { found, dump } = await errorsOf(inMain(refused));
        expect(found.length, dump).toBe(1);
        expect(found[0][1], dump).toBe(10);
        expect(['TCE006', 'TCE021'], dump).toContain(found[0][0]);
        await expectErrors(inMain(accepted), []);
    });

    test('a stored constructor value keeps its instance', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let x = IntPayload.None',
            '    let right: Payload<int> = x',
            '    let wrong: Payload<string> = x',
            '    let w = IntRes.Ok(1)',
            '    let right2: Res<int, int> = w',
            '    let wrong2: Res<int, string> = w',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE006', 12], ['TCE006', 15]]);
    });

    test('a constructor reached through the bare generic name takes open arguments from the context', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let a: Payload<string> = Payload.None',
            '    let b: Payload<int> = Payload.None()',
            '    let c = take(Payload.None)',
            '    let d: Res<int, string> = Res.Ok(1)',
            '    let e: Res<int, string> = Res.Err("x")',
            '    return 0',
            '}',
        ].join('\n') + '\n', []);
    });

    test('an argument a constructor leaves open is never and fits any instance; its payload stays invariant', async () => {
        await expectErrors(head + [
            'fn main() -> int {',
            '    let none = Payload.None',
            '    let a: Payload<string> = none',
            '    let b: Payload<int> = none',
            '    let ok = Res.Ok(1)',
            '    let c: Res<int, string> = ok',
            '    let d: Res<int, int> = ok',
            '    let wrong: Res<string, string> = ok',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE006', 16]]);
    });

    test('constructors combined in branches fill each other\'s open arguments (3.4.4)', async () => {
        await expectErrors(head + [
            'fn pick(flag: bool) -> Res<int, string> {',
            '    let r = if flag => Res.Ok(1) else Res.Err("x")',
            '    return r',
            '}',
            'fn wrong(flag: bool) -> Res<int, int> {',
            '    let r = if flag => Res.Ok(1) else Res.Err("x")',
            '    return r',
            '}',
            'fn main() -> int = 0',
        ].join('\n') + '\n', [['TCE031', 15]]);
    });

    test('a constructor of another variant is still matched by its own payload', async () => {
        await expectErrors([
            'type One = variant { Value(value: int) }',
            'type Many = variant { Error(message: string), Value(value: int) }',
            'type Text = variant { Value(value: string) }',
            'fn main() -> int {',
            '    let v: Many = One.Value(3)',
            '    let w: Many = Text.Value("x")',
            '    return 0',
            '}',
        ].join('\n') + '\n', [['TCE006', 6]]);
    });
});
