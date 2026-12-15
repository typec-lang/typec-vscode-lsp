import { AstUtils } from 'langium';
import { expect, test } from 'vitest';
import * as ast from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();

async function parse(text: string) {
    const { parseResult } = await setup.parse(text);
    expect(parseResult.lexerErrors).toEqual([]);
    expect(parseResult.parserErrors.map(e => e.message)).toEqual([]);
    return AstUtils.streamAllContents(parseResult.value);
}

test('receiver flow distinguishes multiplication, aliases, generic operators and calls', async () => {
    const nodes = await parse(`type I = interface {
        fn *(a: P) fn * *(a: Q) fn *\t*(a: R) fn *[](i: int)
        fn *+(a: P) fn *|(a: P) fn *()(a: P) fn value*() fn *both*()
        mut fn *put(mut *x*: P) fn *<T>(a: T) fn * | times(a: P) fn *take | [](key: string)
    }`);
    const methods = nodes.filter(ast.isMethodHeader).toArray();
    expect(methods.map(m => m.names.join('|'))).toEqual([
        '*', '*', '*', '[]', '+', '|', '()', 'value', 'both', 'put', '*', '*|times', 'take|[]'
    ]);
    expect(methods.map(m => m.flowsSelf)).toEqual(methods.map((_, i) => ![0, 10, 11].includes(i)));
    expect(methods.map(m => m.isMut)).toEqual(methods.map((_, i) => i === 9));
    expect(methods[9].header.args[0]).toMatchObject({ isMut: true, flows: true, name: 'x' });
});

test('classes, prototypes and implementation bundles retain receiver marks', async () => {
    const nodes = await parse(`type C = class { mut fn init() {} mut cfn *next() {} }
        type P = struct { x: int }
        prototype P { mut fn *read() -> new P = this }
        type M = impl () { mut fn *take() {} }`);
    expect(nodes.filter(ast.isMethodHeader).map(m => [m.names[0], m.isMut, m.flowsSelf, m.header.returnsNew]).toArray())
        .toEqual([['init', true, false, false], ['next', true, true, false], ['read', true, true, true], ['take', true, true, false]]);
});

test('builtin prototypes use the same receiver, input and result marks', async () => {
    const nodes = await parse(`prototype for array {
        mut fn *pop<T>() -> T
        fn *slice<T>(start: uint, end: uint) -> new T[]
        mut fn push<T>(*value: T) -> void
    }`);
    const methods = nodes.filter(ast.isBuiltinSymbolFn).toArray();
    expect(methods.map(m => [m.names[0], m.isMut, m.flowsSelf, m.returnsNew]))
        .toEqual([['pop', true, true, false], ['slice', false, true, true], ['push', true, false, false]]);
    expect(methods[2].args[0].flows).toBe(true);
});

test('pure is an ordinary field, parameter and function name', async () => {
    const doc = await setup.parseAndValidate(`type P = struct { pure: int }
        fn pure(pure: P) -> int = pure.pure
        fn read(p: P) -> int = pure(p)`);
    expect(doc.diagnostics!.filter(d => d.severity === 1).map(d => d.message)).toEqual([]);
});

test('fresh results and parameter stars survive nested signatures, externs and inferred lambdas', async () => {
    const nodes = await parse(`fn pure(*x: const P, y*: P, *z*: P, f: fn(*P) -> new P) -> new const P = f(x)
        extern Api from "api" { fn take(mut *p: P) -> new P }
        fn value() = fn(*p) -> new P = p
        fn explicit() = pick<fn(*P) -> new P>()`);
    const params = nodes.filter(ast.isFunctionParameter).toArray();
    expect(params.map(p => [p.name, p.flows])).toEqual([
        ['x', true], ['y', true], ['z', true], ['f', false], ['p', true], ['p', true]
    ]);
    expect(params[4].isMut).toBe(true);
    expect(params[5].type).toBeUndefined();
    expect(nodes.filter(ast.isFunctionTypeParameter).map(p => [p.name, p.flows]).toArray())
        .toEqual([[undefined, true], [undefined, true]]);
    expect(nodes.filter(ast.isFunctionHeader).filter(h => h.returnsNew).count()).toBe(3);
    expect(nodes.filter(ast.isFunctionTypeHeader).filter(h => h.returnsNew).count()).toBe(2);
});

test('only trailing parameter marks warn, at the trailing star', async () => {
    const source = `fn pure(*x: int, mut y*: int, *z*: int) {}
type Callback = fn(p*: int) -> int
fn lambda() = fn(*x*) = x
type I = interface { fn get*() fn *both*() }`;
    const doc = await setup.parseAndValidate(source);
    const warnings = doc.diagnostics!.filter(d => d.code === 'TCW05800');
    expect(warnings.map(d => [d.range.start.line, d.range.start.character, d.message])).toEqual([
        [0, source.indexOf('y*') + 1, "place '*' before the parameter name. Write '*y' instead"],
        [0, source.indexOf('z*') + 1, "redundant trailing '*'. Write '*z' instead"],
        [1, source.split('\n')[1].indexOf('p*') + 1, "place '*' before the parameter name. Write '*p' instead"],
        [2, source.split('\n')[2].indexOf('x*') + 1, "redundant trailing '*'. Write '*x' instead"],
    ]);
});

test.each([
    ['type Bad = interface { pure fn read() }', "methods are read-only by default, remove 'pure'"],
    ['type Bad = class { pure /* comment */ fn read() {} }', "methods are read-only by default, remove 'pure'"],
    ['type Bad = class { static mut fn read() {} }', 'a static method has no receiver to mutate'],
    ['type Bad = class { static fn *read() {} }', 'a static method has no receiver to expose'],
    ['type Bad = class { static fn read*() {} }', 'a static method has no receiver to expose'],
    ['type Bad = interface { fn **(o: int) -> int }', "separate the flow mark from multiplication with a space as in 'fn * *('"],
    ['type Bad = interface { fn */**/*(o: int) -> int }', "separate the flow mark from multiplication with a space as in 'fn * *('"],
    ['fn bad() -> new = 1', "'new' requires an explicit result type"],
    ['type Bad = fn() -> new', "'new' requires an explicit result type"],
    ['fn bad(p: int) -> new p is int = true', "'new' requires an explicit result type"],
])('reports invalid permission syntax in %s', async (text, message) => {
    const doc = await setup.parseAndValidate(text);
    expect(doc.diagnostics!.filter(d => d.code === 'TCE421').map(d => d.message)).toEqual([message]);
});

test('a trailing mark cannot name an unnamed function-type parameter', async () => {
    const doc = await setup.parseAndValidate('type Bad = fn(P*) -> P');
    expect(doc.diagnostics!.some(d => d.code === 'TCE421')).toBe(true);
});
