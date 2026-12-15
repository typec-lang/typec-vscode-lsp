import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

/** How an exception inside linking or validation reaches the user: as a diagnostic that carries it. */
const INTERNAL_ERROR = /An error occurred|Maximum call stack size exceeded|Cyclic reference resolution detected|__recursion_placeholder__/;

async function check(source: string) {
    const document = await setup.parseAndValidate(source);
    const all = document.diagnostics ?? [];
    const errors = all.filter(d => d.severity === 1);
    return { internal: all.filter(d => INTERNAL_ERROR.test(d.message)).map(d => d.message), found: errors.map(d => `${d.range.start.line}:${d.code}`) };
}

/**
 * A type inferred from something that needs it (3.1.17, 2.5.1, 2.4.2) ends with a diagnostic at
 * the declaration that needs an annotation; the language server neither overflows its stack nor
 * reports an exception, whatever the order of the declarations.
 */
describe('inference cycles end with a diagnostic', () => {
    const cases: [string, string[], string[]][] = [
        ['an attribute read through a static method with an inferred result',
            ['type Loop = class {', '    let x = Loop.helper()', '    static fn helper() = new Loop().x', '    mut fn init() { }', '}'], ['1:TCE210']],
        ['the same with the method first',
            ['type Loop = class {', '    static fn helper() = new Loop().x', '    let x = Loop.helper()', '    mut fn init() { }', '}'], ['2:TCE210']],
        ['an attribute that reads itself',
            ['type Twin = class {', '    let static const a = Twin.a + 1', '    mut fn init() { }', '}'], ['1:TCE210', '1:TCE33012']],
        ['attributes of two classes reading each other',
            ['type A = class {', '    let x = new B().y', '    mut fn init() { }', '}', 'type B = class {', '    let y = new A().x', '    mut fn init() { }', '}'], ['1:TCE210', '5:TCE210']],
        ['a function with an inferred result called by an attribute of the class it builds',
            ['fn build() = new C().v', 'type C = class {', '    let v = build()', '    mut fn init() { }', '}'], ['2:TCE210']],
        ['the same with the class first',
            ['type C = class {', '    let v = build()', '    mut fn init() { }', '}', 'fn build() = new C().v'], ['1:TCE210']],
        ['a lambda with an inferred result kept by the attribute it reads',
            ['type D = class {', '    let h = fn() = new D().h', '    let z = (fn() = new D().z)()', '    mut fn init() { }', '}'], ['1:TCE210', '2:TCE210']],
        ['a global initializer and a function result',
            ['fn f() = g', 'let const g = f()'], ['0:TCE05017', '1:TCE04002']],
        ['the same with the global first',
            ['let const g = f()', 'fn f() = g'], ['0:TCE04002', '1:TCE05017']],
        ['a global and an attribute reading each other',
            ['type K = class {', '    let x = h', '    mut fn init() { }', '}', 'let const h = new K().x'], ['1:TCE210', '4:TCE04002']],
        ['a lambda that calls the global it is bound to',
            ['let const lam = fn(n: int) -> int = if n == 0 => 0 else lam(n - 1)'], ['0:TCE04002']],
        ['methods with inferred results calling each other',
            ['type M = class {', '    mut fn init() { }', '    fn f() = this.g()', '    fn g() = this.f()', '}'], ['2:TCE05017', '3:TCE05017']],
    ];
    for (const [name, lines, expected] of cases) {
        test(name, async () => {
            const { internal, found } = await check(lines.join('\n'));
            expect(internal).toEqual([]);
            expect(found.sort()).toEqual([...expected].sort());
        });
    }

    test('an attribute whose initializer names its own class without needing its own type is typed', async () => {
        const { internal, found } = await check([
            'type A = class {',
            '    let x = A.make()',
            '    let other = new A()',
            '    let cb = fn(n: A) -> int = n.x + n.cb(n)',
            '    static fn make() = 1',
            '    mut fn init() { }',
            '}',
            'fn main() -> int {',
            '    let a = new A()',
            '    let s: string = a.other.x',
            '    return a.x + a.cb(a)',
            '}'
        ].join('\n'));
        expect(internal).toEqual([]);
        expect(found).toEqual(['9:TCE006']);
    });
});
