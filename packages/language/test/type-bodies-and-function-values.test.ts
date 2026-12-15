import { AstUtils } from 'langium';
import { describe, expect, test } from 'vitest';
import * as ast from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    return { document, errors, found: errors.map(d => [String(d.code), d.range.start.line + 1]) };
}

function dump(errors: { code?: unknown; message: string; range: { start: { line: number } } }[]): string {
    return JSON.stringify(errors.map(e => [e.code, e.range.start.line + 1, e.message]));
}

describe('a type body holds its members only (B.5)', () => {
    const after = 'fn late() -> int {\n    let s: string = 1\n    return 0\n}\n';

    test.each([
        ['class', 'type C = class {\n    let total: int = 1\n    42\n    mut fn init() {}\n    fn m() -> int = 42\n}\n', 3],
        ['class, after a modifier', 'type C = class {\n    mut fn init() {}\n    local zzz\n    fn m() -> int = 42\n}\n', 3],
        ['interface', 'type I = interface {\n    "x"\n    fn m() -> int\n}\n', 2],
        ['implementation', 'type Im = impl {\n    fn a() -> int = 1\n    42\n    fn m() -> int = 42\n}\n', 3],
        ['prototype', 'type P = struct { x: int }\nprototype P {\n    42\n    fn m() -> int = 42\n}\n', 3],
        ['variant', 'type V = variant {\n    42 A(x: int), B }\n', 2],
        ['enum', 'type E = enum {\n    7 X, Y }\n', 2],
        ['struct', 'type S = struct {\n    42 x: int }\n', 2],
        ['extern', 'extern Lib from "lib" = {\n    42\n    fn f() -> int\n}\n', 2],
        ['namespace', 'namespace N {\n    fn a() -> int = 1\n    42\n    fn b() -> int = 2\n}\n', 3],
    ])('%s: the token is one error and the declarations after the body are checked', async (_kind, body, line) => {
        const { errors, found } = await check(body + after);
        const bodyLines = body.split('\n').length - 1;
        expect(found, dump(errors)).toEqual([['TCE421', line], ['TCE006', bodyLines + 2]]);
    });

    test('the methods after the token are members of the class', async () => {
        const { errors, found } = await check('type C = class {\n    mut fn init() {}\n    42\n    fn m() -> int = 42\n}\nfn main() -> int = new C().m()\n');
        expect(found, dump(errors)).toEqual([['TCE421', 3]]);
    });

    test('a method the parser could not finish is no member', async () => {
        const { document, errors, found } = await check('type C = class {\n    let total: int = 1\n    mut fn init() {}\n    local zzz\n    fn m() -> int = 42\n}\nfn main() -> int = new C().m()\n');
        expect(found, dump(errors)).toEqual([['TCE421', 4]]);
        const cls = AstUtils.streamAllContents(document.parseResult.value).find(ast.isClassType)!;
        expect(cls.methods.map(m => m.method.names[0])).toEqual(['init', 'm']);
        expect(cls.methods.map(m => m.$containerIndex)).toEqual([0, 1]);
    });

    test('an attribute in an implementation body is one error at its let, and the methods are read', async () => {
        const { errors, found } = await check(
            'type Im = impl (total: int) {\n    let a: int = 5, b: int = 2\n    fn m() -> int = this.total\n    let c = 1\n    fn n() -> int = 42\n}\n' +
            'type C = class {\n    let v: int = 1\n    impl Im(v)\n    mut fn init() {}\n}\nfn main() -> int = new C().m() + new C().n()\n');
        expect(found, dump(errors)).toEqual([['TCE421', 2], ['TCE421', 4]]);
        expect(errors[0].range.start.character).toBe(4);
        expect(errors[0].message).toContain('declare a required attribute in its header');
    });

    test('an implementation attribute written in the body is not a member', async () => {
        const { errors, found } = await check('type Im = impl {\n    let a: int = 5\n    fn m() -> int = this.a\n}\n');
        expect(found, dump(errors)).toEqual([['TCE421', 2], ['TCE462', 3]]);
    });

    test('a body with a wrong token is not judged empty; braces that hold nothing are', async () => {
        const wrong = await check('type E = enum { 7 X }\ntype V = variant { 42 A }\ntype S = struct { 42 }\n');
        expect(wrong.found, dump(wrong.errors)).toEqual([['TCE421', 1], ['TCE421', 2], ['TCE421', 3]]);
        const empty = await check('type E = enum { }\ntype V = variant { }\ntype S = struct { }\n');
        expect(empty.found, dump(empty.errors)).toEqual([['TCE519', 1], ['TCE520', 2], ['TCE518', 3]]);
    });

    test('variant { is a variant type where a type is written, and a name before a block', async () => {
        const named = await check('type variant = struct { x: int }\nfn f(*v: variant) -> variant { return v }\nfn main() -> int = f({ x: 1 }).x\n');
        expect(named.found, dump(named.errors)).toEqual([]);
    });
});

describe('a token that starts no declaration (B.5)', () => {
    test('is one error each, and the declarations after it are checked', async () => {
        const { errors, found } = await check('fn a() -> int = 1\n}\nfn b() -> int = 2\n42\ntype T = struct { x: int }\n) (\nfn main() -> int {\n    let s: string = a() + b()\n    return 0\n}\n');
        expect(found, dump(errors)).toEqual([['TCE421', 2], ['TCE421', 4], ['TCE421', 6], ['TCE006', 8]]);
        expect(errors[0].message).toBe('Expecting a declaration or the end of the file but found `}`.');
    });
});

describe('a generic function through a namespace path (2.5.5, B.3)', () => {
    const head = 'namespace L {\n    fn id<T>(*x: T) -> T = x\n    fn plain(x: int) -> int = x\n    fn two<A, B>(*a: A, b: B) -> A = a\n    namespace M { fn id2<T>(*x: T) -> T = x }\n}\n' +
        'type GI = fn(x: int) -> int\ntype GH = struct { f: GI }\nfn apply(f: fn(x: int) -> int, x: int) -> int = f(x)\n';
    const at = (line: number) => head.split('\n').length - 1 + line;

    test('used as a value it names its type arguments', async () => {
        const { errors, found } = await check(`${head}fn main() -> int {\n    let a = L.id\n    let b: GI = L.id\n    let c: GH = { f: L.id }\n    let d = [L.id]\n    let e = L.M.id2\n    return 0\n}\n`);
        expect(found, dump(errors)).toEqual([['TCE470', at(2)], ['TCE470', at(3)], ['TCE470', at(4)], ['TCE470', at(5)], ['TCE470', at(6)]]);
    });

    test('named with its type arguments it is that instance', async () => {
        const { document, errors, found } = await check(`${head}fn main() -> int {\n    let k = L.id<int>\n    let u = L.M.id2<string>\n    let w = L.two<int, string>\n    let h: GH = { f: L.id<int> }\n    let p = (L.id<int>)\n` +
            `    let n: int = u("b")\n    return apply(L.id<int>, 1) + k(3) + w(1, "x") + h.f(2) + p(4) + L.id<int>(5)\n}\n`);
        expect(found, dump(errors)).toEqual([['TCE006', at(7)]]);
        const typeOf = (name: string) => setup.typeProvider.getType(
            AstUtils.streamAllContents(document.parseResult.value).filter(ast.isVariableDeclSingle).find(d => d.name === name)!).toString();
        expect(typeOf('k')).toBe('fn(*x: int) -> int');
        expect(typeOf('u')).toBe('fn(*x: string) -> string');
        expect(typeOf('w')).toBe('fn(*a: int, b: string) -> int');
    });

    test('an argument of a function-typed parameter infers them', async () => {
        const { errors, found } = await check(`${head}fn main() -> int = apply(L.id, 1) + apply(L.M.id2, 2)\n`);
        expect(found, dump(errors)).toEqual([]);
    });

    test('a wrong number of type arguments, and a function that is not generic', async () => {
        const { errors, found } = await check(`${head}fn main() -> int {\n    let a = L.two<int>\n    let b = L.plain<int>\n    return 0\n}\n`);
        expect(found.map(f => `${f[0]}@${f[1]}`).sort(), dump(errors)).toEqual([`TCE141@${at(3)}`, `TCE476@${at(2)}`]);
    });

    test('a comparison of members stays a comparison', async () => {
        const { errors, found } = await check(`${head}type P = struct { x: int, y: int }\nfn main() -> int {\n    let p: P = { x: 1, y: 2 }\n    let a = p.x < p.y\n    let b = p.x < p.y || p.y > (p.x)\n    let c = L.plain(1) < L.plain(2)\n    return 0\n}\n`);
        expect(found, dump(errors)).toEqual([]);
    });

    test('a method named with type arguments is still no value', async () => {
        const { errors, found } = await check('type C = class {\n    mut fn init() {}\n    fn m<T>(x: T) -> T = x\n}\nfn main() -> int {\n    let c = new C()\n    let v = c.m<int>\n    return c.m<int>(1)\n}\n');
        expect(found, dump(errors)).toEqual([['TCE016', 7]]);
    });
});

describe('the types an instance of generic code names (3.9 step 1)', () => {
    const head = 'type Pt = struct { x: int }\ntype G<T> = class {\n    mut fn init() {}\n    fn m(a: T) -> int = 1\n    fn m(a: Pt) -> int = 42\n}\n' +
        'type J<T> = interface { fn m(a: T) -> int  fn m(a: Pt) -> int }\ntype Al<T> = G<T>\n';
    const at = (line: number) => head.split('\n').length - 1 + line;

    test('a function instance: body, signature, local annotation, lambda, alias, type test', async () => {
        const { errors, found } = await check(head +
            'fn mk<T>(v: T) -> int { let g = new G<T>()  return 42 }\n' +
            'fn sig<T>(j: J<T>?) -> int = 42\n' +
            'fn ret<T>(v: T) -> G<T>? = null\n' +
            'fn loc<T>(v: T) -> int { let g: G<T>[] = []  return 42 }\n' +
            'fn lam<T>(v: T) -> int { let f = fn() -> int { let g = new G<T>()  return 1 }  return f() }\n' +
            'fn als<T>(v: T) -> int { let g: Al<T>? = null  return 1 }\n' +
            'fn tst<T>(v: T) -> bool { let x: G<int>? = null  return x is G<T> }\n' +
            'fn main() -> int {\n    let p: Pt = { x: 1 }\n' +
            '    let a = mk<Pt>(p)\n    let b = mk(p)\n    let c = sig<Pt>(null)\n    let d = ret<Pt>(p)\n    let e = loc<Pt>(p)\n    let f = lam<Pt>(p)\n    let g = als<Pt>(p)\n    let h = tst<Pt>(p)\n' +
            '    let ok = mk<int>(1) + sig<int>(null)\n    return 0\n}\n');
        expect(found, dump(errors)).toEqual([10, 11, 12, 13, 14, 15, 16, 17].map(line => ['TCE060', at(line)]));
        expect(errors[0].message).toContain("'G<Pt>'");
        expect(errors[0].message).toContain('mk<Pt>');
    });

    test('an instance created by an instance, and a function named with its type arguments', async () => {
        const { errors, found } = await check(head +
            'fn inner<T>(v: T) -> int { let g = new G<T>()  return 42 }\n' +
            'fn outer<U>(v: U) -> int = inner<U>(v)\n' +
            'fn outer2<U>(v: U) -> int = inner(v)\n' +
            'namespace L { fn val<T>(v: T) -> int { let g = new G<T>()  return 42 } }\n' +
            'fn main() -> int {\n    let p: Pt = { x: 1 }\n' +
            '    let a = outer<Pt>(p)\n    let b = outer2(p)\n    let c = inner<Pt>\n    let d = L.val<Pt>\n    let ok = outer<int>(1) + outer2(2)\n    return 0\n}\n');
        expect(found, dump(errors)).toEqual([7, 8, 9, 10].map(line => ['TCE060', at(line)]));
    });

    test('the methods of a class instance', async () => {
        const { errors, found } = await check(head +
            'type K<T> = class {\n    mut fn init() {}\n    fn make() -> int { let g = new G<T>()  return 1 }\n}\n' +
            'type K2<T> = class {\n    mut fn init() {}\n    fn take(j: J<T>?) -> int = 1\n}\n' +
            'fn main() -> int {\n    let a = new K<Pt>()\n    let b = new K2<Pt>()\n    let c = new K<int>()\n    let d = new K2<int>()\n    return 0\n}\n');
        expect(found, dump(errors)).toEqual([['TCE060', at(10)], ['TCE060', at(11)]]);
    });
});
