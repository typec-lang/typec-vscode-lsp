import { AstUtils } from 'langium';
import { describe, expect, test } from 'vitest';
import * as ast from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

type Found = [code: string, line: number];

async function check(source: string): Promise<{ found: Found[]; dump: string; types: Map<string, string> }> {
    const document = await setup.parseAndValidate(source);
    const errors = (document.diagnostics ?? []).filter(d => d.severity === 1);
    const found = errors.map((d): Found => [String(d.code), d.range.start.line + 1])
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    const types = new Map<string, string>();
    for (const node of AstUtils.streamAst(document.parseResult.value)) {
        if (ast.isVariableDeclSingle(node)) types.set(node.name, setup.typeProvider.getType(node).toString());
    }
    return { found, dump: JSON.stringify(errors.map(e => [e.code, e.range.start.line + 1, e.message])), types };
}

async function expectErrors(source: string, expected: Found[]): Promise<Map<string, string>> {
    const { found, dump, types } = await check(source);
    expect(found, dump).toEqual(expected);
    return types;
}

const lines = (...text: string[]) => text.join('\n') + '\n';

describe('an empty array literal among the values of one result (3.4.4)', () => {
    const prelude = lines(
        'type Point = struct { x: int }',                                                          // 1
        'fn retFirst(c: bool) { if c { return [] } return ["a"] }',                                // 2
        'fn retLast(c: bool) { if c { return ["a"] } return [] }',                                 // 3
        'fn retConst(c: bool, *ps: const Point[]) { if c { return [] } return ps }',                // 4
        'cfn yields(c: bool) { yield [] yield [2.5f] return [] }',                                 // 5
    );

    test('takes the other values\' array type, in either order, a const element type included', async () => {
        const types = await expectErrors(prelude + lines(
            'fn f(c: bool, n: int, ps: const Point[], xs: f64[]?, ch: channel<int>) -> int {',     // 6
            '    let r1 = retFirst(c)',
            '    let r2 = retLast(c)',
            '    let r3 = retConst(c, ps)',
            '    let i1 = if c => [] else [1]',
            '    let i2 = if c => [1] else []',
            '    let i3 = if c => [] else ps',
            '    let i4 = if c => (if n == 0 => [] else []) else ["a"]',
            '    let i5 = if c => [] else if n == 0 => [] else [1, 2.5]',
            '    let m1 = match n { 0 => [], 1 => null, _ => [1u] }',
            '    let d1 = do { if c { return [] } return [1u] }',
            '    let d2 = do { if c { return [1u] } return [] }',
            '    let s1 = select { v << ch => [], _ => [1u] }',
            '    let s2 = select { v << ch => [1u], _ => [] }',
            '    let a1 = [[], ["a"]]',
            '    let a2 = [ps, []]',
            '    let q1 = xs ?? []',
            '    return 0',
            '}',
        ), []);
        expect(Object.fromEntries(types)).toMatchObject({
            r1: 'string[]', r2: 'string[]', r3: 'const (Point)[]',
            i1: 'int[]', i2: 'int[]', i3: 'const (Point)[]', i4: 'string[]', i5: 'f64[]',
            m1: 'uint[]?', d1: 'uint[]', d2: 'uint[]', s1: 'uint[]', s2: 'uint[]',
            a1: 'string[][]', a2: 'const (Point)[][]', q1: 'f64[]'
        });
        const yields = setup.typeProvider.getType((await setup.parse(prelude)).parseResult.value.definitions[4]);
        expect(yields.toString()).toContain('f32[]');
    });

    test('every value an untyped [] with no expected type is literal.untyped-empty-array; an expected type keeps working', async () => {
        await expectErrors(lines(
            'fn none(c: bool) { if c { return [] } return [] }',                                   // 1
            'fn noneTyped(c: bool) -> int[] { if c { return [] } return [] }',
            'cfn yieldsNone() {',                                                                  // 3
            '    yield []',
            '    return []',
            '}',
            'cfn yieldsTyped() -> int[] { yield [] return [] }',
            'fn f(c: bool, n: int, ch: channel<int>) -> int {',                                    // 8
            '    let i1 = if c => [] else []',
            '    let i2: int[] = if c => [] else []',
            '    let m1 = match n { 0 => [], _ => [] }',
            '    let m2: int[] = match n { 0 => [], _ => [] }',
            '    let d1 = do { if c { return [] } return [] }',
            '    let d2: int[] = do { if c { return [] } return [] }',
            '    let s1 = select { v << ch => [], _ => [] }',
            '    let s2: int[] = select { v << ch => [], _ => [] }',
            '    let a1 = [[], []]',
            '    let a2: int[][] = [[], []]',
            '    let t1 = if c => [] else throw "x"',
            '    let t2: int[] = if c => [] else throw "x"',
            '    return 0',
            '}',
        ), [
            ['TCE524', 1], ['TCE524', 3],
            ['TCE524', 9], ['TCE524', 9], ['TCE524', 11], ['TCE524', 11], ['TCE524', 13], ['TCE524', 13],
            ['TCE524', 15], ['TCE524', 15], ['TCE524', 17], ['TCE524', 17], ['TCE524', 19]
        ]);
    });

    test('beside values with no common array type the construct names it, not the literal', async () => {
        await expectErrors(lines(
            'fn notArray(c: bool) { if c { return 1 } return [] }',                                // 1
            'fn notArrayFirst(c: bool) { if c { return [] } return "s" }',
            'fn array(c: bool) { if c { return [1] } return [] }',
            'fn f(c: bool, n: int, ch: channel<int>, xs: int?) -> int {',                          // 4
            '    let i1 = if c => [] else 1',
            '    let i2 = if c => [] else [1]',
            '    let m1 = match n { 0 => [], 1 => 1, _ => [] }',
            '    let m2 = match n { 0 => [], 1 => [1], _ => [] }',
            '    let d1 = do { if c { return 1 } return [] }',
            '    let d2 = do { if c { return [1] } return [] }',
            '    let s1 = select { v << ch => [], _ => 1 }',
            '    let s2 = select { v << ch => [], _ => [1] }',
            '    let a1 = [[], 1]',
            '    let a2 = [[], [1]]',
            '    let q1 = xs ?? []',
            '    let q2 = if c => (if n == 0 => [] else []) else 1',
            '    return 0',
            '}',
        ), [
            ['TCE040', 1], ['TCE040', 2],
            ['TCE471', 5], ['TCE471', 7], ['TCE471', 9], ['TCE471', 11], ['TCE472', 13], ['TCE471', 15], ['TCE471', 16]
        ]);
    });

    test('a function whose every result is [] does not give its callers a never[]', async () => {
        const types = await expectErrors(lines(
            'fn empty() = []',                                                                     // 1
            'fn emptyBlock(c: bool) { if c { return [] } return [] }',
            'fn f() -> int {',
            '    let d = empty()',
            '    let xs: int[] = d',
            '    let ys: int[] = emptyBlock(true)',
            '    return 0',
            '}',
        ), [['TCE524', 1], ['TCE524', 2]]);
        expect(types.get('d')).not.toContain('never');
    });

    test('an untyped [] that got its error gives nothing a type: what reads it reports nothing more', async () => {
        const types = await expectErrors(lines(
            'type Bag = class {',                                                                  // 1
            '    let some = match 1 { 1 => [], _ => [] }',
            '    mut fn init() {}',
            '}',
            'fn id<T>(x: T) -> T = x',                                                             // 5
            'fn pair<T>(a: T, b: T) -> T = a',
            'fn f(c: bool, n: int, ch: channel<int>) -> int {',
            '    let z = []',                                                                      // 8
            '    let r1: int[] = z',
            '    z.push(1)',
            '    z = [1]',
            '    let w = if c => [] else []',                                                      // 12
            '    let r2: int[] = w',
            '    let r3 = [w, [1]]',
            '    let r4: int = w',
            '    let m = match n { 0 => [], _ => [] }',                                            // 16
            '    let r5: int[] = m',
            '    let d = do { if c { return [] } return [] }',                                     // 18
            '    let r6: int[] = d',
            '    let s = select { v << ch => [], _ => [] }',                                       // 20
            '    let r7: int[] = s',
            '    let a = [[], []]',                                                                // 22
            '    let r8: int[][] = a',
            '    let t = { xs: if c => [] else [] }',                                              // 24
            '    let r9: int[] = t.xs',
            '    let h = fn(k: bool) { if k { return [] } return [] }',                            // 26
            '    let r10: int[] = h(c)',
            '    let g = id([])',                                                                  // 28
            '    let r11: int[] = g',
            '    let p = pair([], [])',                                                            // 30
            '    let r12: string = p',
            '    let r13: int[] = new Bag().some',
            '    return 0',
            '}',
        ), [
            ['TCE524', 2], ['TCE524', 2], ['TCE524', 8], ['TCE524', 12], ['TCE524', 12], ['TCE524', 16], ['TCE524', 16],
            ['TCE524', 18], ['TCE524', 18], ['TCE524', 20], ['TCE524', 20], ['TCE524', 22], ['TCE524', 22],
            ['TCE524', 24], ['TCE524', 24], ['TCE524', 26], ['TCE524', 28], ['TCE524', 30], ['TCE524', 30]
        ]);
        for (const name of ['z', 'w', 'm', 'd', 's', 'a', 'g', 'p']) expect(types.get(name), name).not.toContain('never');
    });

    test('an untyped [] beside an argument that is no array is generic.cannot-infer; calling one is call.not-callable (the [] is not reported again)', async () => {
        await expectErrors(lines(
            'fn pair<T>(a: T, b: T) -> T = a',                                                     // 1
            'fn f(c: bool) -> int {',
            '    let g1 = pair([], ["a"])',
            '    let g2 = pair([], 1)',                                                            // 4
            '    let g3 = pair(1, [])',                                                            // 5
            '    let k = []()',                                                                    // 6
            '    let l = [1]()',                                                                   // 7
            '    return 0',
            '}',
        ), [['TCE470', 4], ['TCE470', 5], ['TCE028', 6], ['TCE028', 7]]);
    });

    test('a never[] the program writes stays a type of its own, which no other array accepts (3.3.5)', async () => {
        const types = await expectErrors(lines(
            'fn keeps(e: never[]) = e',                                                            // 1
            'fn declared() -> never[] = []',
            'fn f(c: bool, e: never[]) -> int {',
            '    let same = if c => e else []',
            '    let other = if c => e else [1]',                                                  // 5
            '    let ok: never[] = keeps(e)',
            '    let xs: int[] = keeps(e)',                                                        // 7
            '    let ys: int[] = declared()',                                                      // 8
            '    let zs: int[] = e',                                                               // 9
            '    return 0',
            '}',
        ), [['TCE471', 5], ['TCE006', 7], ['TCE006', 8], ['TCE006', 9]]);
        expect(types.get('same')).toBe('never[]');
    });
});

describe('the operands of an operator method are the arguments of its call (3.4.2)', () => {
    const classes = lines(
        'fn dbl(x: int) -> int = x * 2',                                                           // 1
        'fn dbl(x: string) -> string = x + x',
        'fn str(x: string) -> string = x',
        'type Named = interface { fn name() -> string }',
        'type Aged = interface { fn age() -> int }',                                               // 5
        'type Dog = class Named, Aged { mut fn init() {} fn name() -> string = "d" fn age() -> int = 3 }',
        'type C = class {',
        '    let v: int',
        '    mut fn init(v: int) { this.v = v }',
        '    fn -(f: fn(x: int) -> int) -> C = new C(f(this.v))',                                  // 10
        '    fn *(f: fn(x: string) -> string) -> C = new C(0)',
        '    fn *(f: fn(x: int) -> int) -> C = new C(f(this.v))',
        '    fn /(f: fn(x: int) -> int) -> C = new C(1)',
        '    fn /(f: fn(x: uint) -> uint) -> C = new C(2)',
        '    fn %(n: Named) -> int = 1',                                                           // 15
        '    fn %(a: Aged) -> string = "a"',
        '    fn |(a: int) -> C = this',
        '    fn |(a: uint) -> C = this',
        '    fn +(f: fn(x: int) -> int) -> int = f(this.v)',
        '    fn [](i: int, f: fn(x: int) -> int) -> int = f(i)',                                   // 20
        '    fn [](s: string, f: fn(x: string) -> string) -> string = f(s)',
        '    fn []=(i: int, f: fn(x: int) -> int) { this.v = f(i) }',
        '    fn []=(s: string, f: fn(x: string) -> string) { this.v = 2 }',
        '    fn ()(f: fn(x: int) -> int) -> int = f(this.v)',
        '    fn ()(s: string) -> string = s',                                                      // 25
        '}',
    );

    test('a lambda with untyped parameters is typed by the selected method, body included', async () => {
        const types = await expectErrors(classes + lines(
            'fn f(c: C) -> int {',                                                                 // 27
            '    let a = c - fn(x) = x + 1',
            '    let b = c - fn(x) = x * "s"',
            '    let d = c - fn(x) = "s"',                                                         // 30
            '    let e = c * fn(x) = x * 3',
            '    let g = c * fn(x) = x + "s"',
            '    let h = c * fn(x) = x.nope()',                                                    // 33
            '    let k = c / fn(x) = x',
            '    let l = c / fn(x: uint) = x',                                                     // 35
            '    return 0',
            '}',
        ), [['TCE013', 29], ['TCE010', 30], ['TCE451', 33], ['TCE450', 34]]);
        expect(types.get('a')).toBe('C');
        expect(types.get('e')).toBe('C');
        expect(types.get('l')).toBe('C');
    });

    test('an overloaded function name is an operand like any argument', async () => {
        await expectErrors(classes + lines(
            'fn f(c: C) -> int {',                                                                 // 27
            '    let a = c - dbl',
            '    let b = c * dbl',                                                                 // 29
            '    let d = c - str',                                                                 // 30
            '    return 0',
            '}',
        ), [['TCE450', 29], ['TCE010', 30]]);
    });

    test('several methods of one spelling are ranked as an overloaded call, never by declaration order', async () => {
        const reversed = classes.replace('    fn %(n: Named) -> int = 1\n    fn %(a: Aged) -> string = "a"\n',
            '    fn %(a: Aged) -> string = "a"\n    fn %(n: Named) -> int = 1\n');
        for (const source of [classes, reversed]) {
            const types = await expectErrors(source + lines(
                'fn f(c: C, d: Dog, n: Named, a: Aged) -> int {',                                  // 27
                '    let x = c % d',
                '    let y = c % n',
                '    let z = c % a',
                '    let u = c | 1',                                                               // 31
                '    let w = c | 1u',
                '    return 0',
                '}',
            ), [['TCE450', 28], ['TCE116', 31]]);
            expect(types.get('y')).toBe('int');
            expect(types.get('z')).toBe('string');
        }
    });

    test('the indices of [], the indices and value of []= and the arguments of ()', async () => {
        const types = await expectErrors(classes + lines(
            'fn f(mut c: C) -> int {',                                                             // 27
            '    let a = c[1, fn(x) = x + 1]',
            '    let b = c["s", fn(x) = x + "t"]',
            '    let d = c[1, fn(x) = x.nope()]',                                                  // 30
            '    c[5] = fn(x) = x * 2',
            '    c["s"] = fn(x) = x + "u"',
            '    c[5] = fn(x) = x.nope()',                                                         // 33
            '    let e = c(fn(x) = x + 1)',
            '    let g = c("s")',
            '    let h = c(fn(x) = x.nope())',                                                     // 36
            '    return 0',
            '}',
        ), [['TCE451', 30], ['TCE451', 33], ['TCE451', 36]]);
        expect(types.get('a')).toBe('int');
        expect(types.get('b')).toBe('string');
        expect(types.get('e')).toBe('int');
        expect(types.get('g')).toBe('string');
    });

    test('a compound assignment selects its operator as `left op right` and keeps the rules of its target', async () => {
        await expectErrors(classes + lines(
            'fn f(mut c: C, p: C, mut cs: C[]) -> int {',                                              // 27
            '    let const k = new C(1)',
            '    c -= fn(x) = x + 1',
            '    c *= fn(x) = x * 2',
            '    cs[0] -= fn(x) = x + 1',
            '    c /= fn(x) = x',                                                                  // 32
            '    c += fn(x) = x + 1',                                                              // 33
            '    p -= fn(x) = x + 1',                                                              // 34
            '    k -= fn(x) = x + 1',                                                              // 35
            '    foreach each in cs { each -= fn(x) = x + 1 }',                                    // 36
            '    return 0',
            '}',
        ), [['TCE450', 32], ['TCE011', 33], ['TCE191', 34], ['TCE191', 35], ['TCE192', 36]]);
    });
});

describe('a lambda with untyped parameters passed to an overloaded callee (3.9 step 3)', () => {
    const decls = lines(
        'fn free(s: string) -> int = 0',                                                           // 1
        'fn free(f: fn(x: int) -> int) -> int = f(20)',
        'fn first(f: fn(x: int) -> int) -> int = f(20)',
        'fn first(s: string) -> int = 0',
        'fn same(f: fn(x: int) -> int) -> int = 1',                                                // 5
        'fn same(f: fn(x: uint) -> uint) -> int = 2',
        'fn len(f: fn(x: string) -> uint) -> int = 1',
        'fn len(f: fn(x: int[]) -> uint) -> int = 2',
        'type K = class {',
        '    mut fn init() {}',                                                                        // 10
        '    fn m(s: string) -> int = 0',
        '    fn m(f: fn(x: int) -> int) -> int = f(20)',
        '    fn two(f: fn(x: string) -> string) -> int = 2',
        '    fn two(f: fn(x: int) -> int) -> int = f(1)',
        '    static fn s(t: string) -> int = 0',                                                   // 15
        '    static fn s(f: fn(x: int) -> int) -> int = f(1)',
        '    static fn sSame(f: fn(x: int) -> int) -> int = 1',
        '    static fn sSame(f: fn(x: uint) -> uint) -> int = 2',
        '}',
        'type D = class {',                                                                        // 20
        '    let v: int',
        '    mut fn init(a: int, s: string) { this.v = a }',
        '    mut fn init(a: int, f: fn(x: int) -> int) { this.v = f(a) }',
        '}',
    );

    test('one candidate that takes it is the call\'s, for an instance, a static, an init and a free callee', async () => {
        await expectErrors(decls + lines(
            'fn f(k: K) -> int {',                                                                 // 25
            '    let a = k.m(fn(x) = x * 2)',
            '    let b = k.two(fn(x) = x * 2)',
            '    let c = k.two(fn(x) = x + "s")',
            '    let d = K.s(fn(x) = x + 1)',
            '    let e = new D(1, fn(x) = x + 1)',                                                 // 30
            '    let g = free(fn(x) = x * 2)',
            '    let h = first(fn(x) = x * 2)',
            '    let l = len(fn(x) = x.length)',
            '    return a + b + c + d + e.v + g + h + l',
            '}',
        ), []);
    });

    test('two that take it equally are call.ambiguous; none is call.no-matching-overload', async () => {
        await expectErrors(decls + lines(
            'fn f(k: K) -> int {',                                                                 // 25
            '    let a = same(fn(x) = x)',
            '    let b = K.sSame(fn(x) = x)',
            '    let c = k.m(fn(x) = x.nope())',                                                   // 28
            '    let d = k.two(fn(x) = x.nope())',
            '    let e = new D(1, fn(x) = "s")',                                                   // 30
            '    let g = free(fn(x, y) = x)',
            '    let h = len(fn(x) = x.nope)',
            '    let i = same(fn(x: uint) = x)',
            '    return 0',
            '}',
        ), [['TCE450', 26], ['TCE450', 27], ['TCE451', 28], ['TCE451', 29], ['TCE451', 30], ['TCE451', 31], ['TCE451', 32]]);
    });
});
