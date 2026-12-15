/**
 * Large and deeply nested files are checked within a time and memory budget, and nesting
 * past the parser's limits drops the declaration with TCE364 instead of exhausting the
 * stack or the heap. Sources mirror the compiler fixtures flow-many-scopes.tc and
 * nesting-depth.tc (typec/project/tests/checker) and generic_nested_instances.tc
 * (typec/project/tests/e2e).
 *
 * The 5 s budgets hold checking linear in a body's depth: with a walk to the enclosing
 * function per `return` or per node, the three large shapes take 4-5 s alone and 20-40 s
 * while the rest of the suite runs; walked once per node (src/enclosing.ts, the kept
 * narrowing states) they take about 1-2 s alone.
 */
import { describe, expect, test } from 'vitest';
import type { Diagnostic } from 'vscode-languageserver-types';
import { checkOnServerStack } from './server-stack.js';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function check(source: string) {
    await clearFileDocuments(setup.services.TypeC);
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const document = await setup.parseAndValidate(source);
    return {
        document,
        diagnostics: document.diagnostics ?? [],
        seconds: (performance.now() - started) / 1000,
        heapGrowthMb: (process.memoryUsage().heapUsed - heapBefore) / 1e6,
    };
}

function errorsByLine(diagnostics: Diagnostic[]): Map<number, string[]> {
    const lines = new Map<number, string[]>();
    for (const d of diagnostics.filter(d => d.severity === 1)) {
        const line = d.range.start.line + 1;
        lines.set(line, [...(lines.get(line) ?? []), String(d.code)]);
    }
    return lines;
}

function manyScopes(count: number): string {
    const reads = Array.from({ length: count }, (_, i) =>
        `    let _n${i}: int = do { let t: int = s.length() as int  return t }`);
    return [
        'fn many(p: string?) -> int {',
        '    let s: string? = p',
        '    if s == null { return 0 }',
        '    {',
        '        let s: string? = null',
        '        let _shadowed = s.length()',
        '    }',
        ...reads,
        '    let total = s.length() as int',
        '    s = null',
        '    let _after = s.length()',
        '    return total',
        '}',
    ].join('\n');
}

function parens(depth: number, name: string): string {
    return `fn ${name}() -> int = ${'('.repeat(depth)}1${' + 1)'.repeat(depth)}`;
}

function doBlocks(depth: number): string {
    let expression = 'do { let t0: int = 1  return t0 + 1 }';
    for (let i = 1; i < depth; i++) expression = `do { let t${i}: int = ${expression}  return t${i} + 1 }`;
    return `fn blocks() -> int = ${expression}`;
}

/** The compiler's tests/checker/nesting-depth.tc. */
function nestingDepthFixture(): string {
    return [
        '// Nesting depth: the parser takes 3000 levels; deeper is TCE364 and the declaration is dropped.',
        parens(1000, 'parens'),
        '',
        doBlocks(200),
        '',
        'fn tooDeep(x: int) -> int {',
        '    /// @Error(TCE364)',
        `    return ${'('.repeat(1501)}x${')'.repeat(1501)}`,
        '}',
        '',
        'fn after() -> int = parens() + blocks()',
        '',
    ].join('\n');
}

/** The compiler's tests/e2e/generic_nested_instances.tc. */
function genericNestedInstancesFixture(): string {
    return [
        '//@exit 42',
        '// Nested calls of one generic are separate instances asked for by `main`, not an expanding',
        '// chain (spec 2.6.3): 50 nested `mk` and 30 nested `new Cell` compile and run.',
        'type Box<T> = struct { v: T }',
        'fn mk<T>(*v: T) -> Box<T> = {v: v}',
        'type Cell<T> = class {',
        '    let v: T',
        '    mut fn init(*v: T) { this.v = v }',
        '    fn *get() -> T = this.v',
        '}',
        'fn main() -> int {',
        `    let b = ${'mk('.repeat(50)}1${')'.repeat(50)}`,
        `    let c = ${'new Cell('.repeat(29)}new Cell<int>(2)${')'.repeat(29)}`,
        `    return b${'.v'.repeat(50)} * 40 + c${'.get()'.repeat(30)}`,
        '}',
        '',
    ].join('\n');
}

describe('flow-many-scopes: one body with many block scopes', () => {
    test('1,500 do scopes reading a narrowed binding check within budget', async () => {
        const { diagnostics, seconds, heapGrowthMb } = await check(manyScopes(1500));
        expect(seconds).toBeLessThan(60);
        expect(heapGrowthMb).toBeLessThan(1500);
        const lines = errorsByLine(diagnostics);
        // Only the shadowing null binding and the read after `s = null` are errors.
        expect([...lines.keys()]).toEqual([6, 1510]);
    });
});

describe('nesting-depth: nesting past the parser limits', () => {
    test("on Node's default stack, declarations that run out of stack are dropped with TCE364; later declarations are checked", async () => {
        const source = [
            parens(1000, 'parens'),
            doBlocks(200),
            'fn tooDeep(x: int) -> int {',
            `    return ${'('.repeat(3001)}x${')'.repeat(3001)}`,
            '}',
            'fn later() -> int = "x"',
        ].join('\n');
        const { document, diagnostics, seconds, heapGrowthMb } = await check(source);
        expect(seconds).toBeLessThan(30);
        expect(heapGrowthMb).toBeLessThan(1000);
        expect(document.parseResult.parserErrors).toEqual([]);
        const tooDeep = diagnostics.filter(d => d.code === 'TCE364').map(d => d.range.start.line + 1);
        expect(tooDeep).toEqual([1, 2, 4]);
        expect(errorsByLine(diagnostics).get(6)?.length ?? 0).toBeGreaterThan(0);
    });

    test("on the server's stack the compiler's nesting-depth.tc reports TCE364 on line 8 only", async () => {
        const { diagnostics, parserErrors, seconds, heapGrowthMb } = await checkOnServerStack(nestingDepthFixture());
        expect(seconds).toBeLessThan(15);
        expect(heapGrowthMb).toBeLessThan(1000);
        expect(parserErrors).toBe(0);
        expect([...errorsByLine(diagnostics)]).toEqual([[8, ['TCE364']]]);
    });

    test("on the server's stack the compiler's generic_nested_instances.tc checks without errors", async () => {
        const { diagnostics, parserErrors, seconds } = await checkOnServerStack(genericNestedInstancesFixture());
        expect(seconds).toBeLessThan(10);
        expect(parserErrors).toBe(0);
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });

    test('nesting levels are counted as the compiler counts them: past 3,000 is TCE364', async () => {
        const source = [
            `fn negations() -> bool = ${'!'.repeat(2997)}true`,
            `fn tooManyNegations() -> bool = ${'!'.repeat(2998)}true`,
            `fn parens(x: int) -> int = ${'('.repeat(1498)}x${')'.repeat(1498)}`,
            `fn tooManyParens(x: int) -> int = ${'('.repeat(1499)}x${')'.repeat(1499)}`,
            'fn fine() -> int = 1',
        ].join('\n');
        const { diagnostics, parserErrors, seconds } = await checkOnServerStack(source);
        expect(seconds).toBeLessThan(15);
        expect(parserErrors).toBe(0);
        expect([...errorsByLine(diagnostics)]).toEqual([[2, ['TCE364']], [4, ['TCE364']]]);
    });

    test('curried function types and else-if arms near 3,000 levels check within budget', async () => {
        const arms = (n: number, arm: (i: number) => string) => Array.from({ length: n }, (_, i) => arm(i + 1)).join('');
        const source = [
            `type Curried = ${'fn() -> '.repeat(2990)}int`,
            `fn pick(x: int) -> int = if x == 0 => 0${arms(2990, i => ` else if x == ${i} => ${i}`)} else -1`,
            `fn chain(x: int) -> int {\n    if x == 0 { return 0 }${arms(1000, i => ` else if x == ${i} { return ${i} }`)}\n    return -1\n}`,
        ].join('\n');
        const { diagnostics, parserErrors, seconds, heapGrowthMb } = await checkOnServerStack(source);
        expect(seconds).toBeLessThan(5);
        expect(heapGrowthMb).toBeLessThan(1500);
        expect(parserErrors).toBe(0);
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });

    test('2,994 else-if arms of an if statement check within budget', async () => {
        const arms = Array.from({ length: 2994 }, (_, i) => ` else if x == ${i + 1} { return ${i + 1} }`).join('');
        const source = `fn chain(x: int) -> int {\n    if x == 0 { return 0 }${arms}\n    return -1\n}`;
        const { diagnostics, parserErrors, seconds } = await checkOnServerStack(source);
        expect(seconds).toBeLessThan(5);
        expect(parserErrors).toBe(0);
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });

    test('998 nested do initializers check within budget', async () => {
        const { diagnostics, parserErrors, seconds } = await checkOnServerStack(doBlocks(998));
        expect(seconds).toBeLessThan(5);
        expect(parserErrors).toBe(0);
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });

    test('nesting within the limits is checked as before', async () => {
        const source = [
            parens(15, 'shallow'),
            doBlocks(10),
            'fn main() -> int = shallow() + blocks()',
        ].join('\n');
        const { diagnostics, seconds } = await check(source);
        expect(seconds).toBeLessThan(30);
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });
});

describe('statement forms take their form from the first token', () => {
    test('nested do-while loops, blocks and let declarations with do initializers parse in linear time', async () => {
        const source = [
            `fn loops(c: bool) {\n    ${'do { '.repeat(40)}let x = 1 ${'} while c '.repeat(40)}\n}`,
            `fn nested() {\n    ${'{ '.repeat(60)}let x = 1 ${'} '.repeat(60)}\n}`,
            doBlocks(10),
        ].join('\n');
        const { document, seconds } = await check(source);
        expect(seconds).toBeLessThan(15);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(document.parseResult.lexerErrors).toEqual([]);
    });
});

describe('declarations that used to stop the checker', () => {
    test('a tuple destructuring with more names than elements is tuple.arity', async () => {
        const { diagnostics } = await check([
            'fn g() -> (int, int) = (1, 2)',
            'fn pair() -> int {',
            '    let (a, _b, _c) = g()',
            '    return a',
            '}',
        ].join('\n'));
        const line3 = diagnostics.filter(d => d.range.start.line === 2);
        expect(line3.map(d => d.code)).toEqual(['TCE510']);
        expect(line3[0].message).toContain('The tuple has 2 elements, but 3 names take it apart');
    });

    test("'-> const' alone on an interface method is function.incomplete-result-type", async () => {
        const { diagnostics } = await check('type Shape = interface {\n    fn area() -> const\n}');
        const line2 = diagnostics.filter(d => d.range.start.line === 1);
        expect(line2.map(d => d.code)).toEqual(['TCE493']);
    });

    test("a function or method that calls itself with only '-> const' is function.recursive-result-type", async () => {
        const { diagnostics } = await check([
            'fn constDown(n: int) -> const = if n == 0 => 0 else constDown(n - 1)',
            'fn even(n: int) -> const = if n == 0 => true else odd(n - 1)',
            'fn odd(n: int) -> const = if n == 0 => false else even(n - 1)',
            'type C = class {',
            '    fn down(n: int) -> const = if n == 0 => 0 else this.down(n - 1)',
            '}',
            'fn main() -> int = constDown(3) + new C().down(2)',
        ].join('\n'));
        expect([...errorsByLine(diagnostics)]).toEqual([[1, ['TCE05017']], [2, ['TCE05017']], [3, ['TCE05017']], [5, ['TCE05017']]]);
    });

    test('a use of a names-only alias cycle reports nothing at the use', async () => {
        const { diagnostics } = await check([
            'type L1 = L2',
            'type L2 = L1',
            'fn main() -> int {',
            '    let _x: L1 = 1',
            '    let _s: L1 = "a"',
            '    return 0',
            '}',
        ].join('\n'));
        expect(diagnostics.filter(d => d.range.start.line >= 3)).toEqual([]);
        expect(diagnostics.filter(d => d.range.start.line < 2).length).toBeGreaterThan(0);
    });

    test('a namespace holding a prototype resolves its members', async () => {
        const { diagnostics } = await check([
            'type Good = class { fn get() -> string = "good" }',
            'namespace Owner {',
            '    fn accept<X: interface { fn get() -> string }>(value: X) -> void {}',
            '    type Value = struct { n: int }',
            '    prototype Value {',
            '        fn twice() -> int = 2',
            '    }',
            '}',
            'fn run(good: Good) -> void {',
            '    Owner.accept(good)',
            '}',
        ].join('\n'));
        expect(diagnostics.filter(d => d.severity === 1)).toEqual([]);
    });
});

/**
 * A bound and a target that both grow their type argument at every level never revisit
 * a pair of states. Where no finite proof covers them, the comparison ends at its depth
 * limit; reaching it took half a minute when every level compared the levels below it
 * again, and takes about a second with one comparison per pair of states.
 */
describe('growing interface types: a comparison that ends at its depth limit', () => {
    const templates = [
        'type Offers<T> = interface { fn get() -> T }',
        'type Grow<X> = interface { fn next() -> Grow<X[]>, fn value() -> X }',
        'type GrowTarget<X> = interface { fn next() -> GrowTarget<X[]>, fn value() -> X }',
        'type WrongGrow<X> = interface { fn next() -> WrongGrow<X[]>, fn value() -> string }',
        'type DriftGrow<X> = interface { fn next() -> DriftGrow<X?>, fn value() -> int }',
        'type GrowingCandidate = interface { fn get() -> GrowTarget<int> }',
        'type WrongGrowingCandidate = interface { fn get() -> WrongGrow<int> }',
        'type DriftGrowingCandidate = interface { fn get() -> DriftGrow<int> }',
    ];

    test('a bound that fits and one that does not check within budget', async () => {
        const { diagnostics, seconds } = await check([
            ...templates,
            'fn growingBound<T: Grow<int>>(value: Offers<T>) -> GrowingCandidate = value',
            'fn wrongGrowingBound<T: Grow<int>>(value: Offers<T>) -> WrongGrowingCandidate = value',
        ].join('\n'));
        expect(seconds).toBeLessThan(10);
        const errors = diagnostics.filter(d => d.severity === 1);
        expect(errors.map(d => [d.range.start.line + 1, d.code])).toEqual([[10, 'TCE041']]);
        expect(errors[0].message).toContain('expected get() -> WrongGrow<int>');
        expect(errors[0].message).toMatch(/recursive arguments keep changing\); no finite proof was established$/);
    });

    test('arguments that grow apart check within budget', async () => {
        const { diagnostics, seconds } = await check([
            ...templates,
            'fn driftingBound<T: Grow<int>>(value: Offers<T>) -> DriftGrowingCandidate = value',
        ].join('\n'));
        expect(seconds).toBeLessThan(10);
        const errors = diagnostics.filter(d => d.severity === 1);
        expect(errors.map(d => [d.range.start.line + 1, d.code])).toEqual([[9, 'TCE041']]);
        expect(errors[0].message).toMatch(/no finite proof was established$/);
    });
});
