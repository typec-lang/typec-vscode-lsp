import { describe, expect, test } from 'vitest';
import { DEFAULT_MODULE_JSON, validateWorkspace, type WorkspaceDiagnostic } from './workspace-test-utils.js';

/**
 * Module import rules (spec 2.1.4 to 2.1.8) checked on real multi-file
 * workspaces. Positions are 0-based, as the language server reports them.
 */

type Expected = [path: string, code: string, severity: number, line: number, character: number, endLine: number, endCharacter: number];

const ERROR = 1;
const WARNING = 2;

/** Every coded diagnostic, as comparable tuples in a stable order. */
function coded(diagnostics: WorkspaceDiagnostic[]): Expected[] {
    return diagnostics
        .flatMap((d): Expected[] => d.code === undefined || d.severity === undefined
            ? []
            : [[d.path, d.code, d.severity, d.line, d.character, d.endLine, d.endCharacter]])
        .sort((a, b) => a.join('|').localeCompare(b.join('|')));
}

/** All diagnostics of one file, coded or not. */
function inFile(diagnostics: WorkspaceDiagnostic[], path: string): WorkspaceDiagnostic[] {
    return diagnostics.filter(d => d.path === path);
}

function expectClean(diagnostics: WorkspaceDiagnostic[], ...paths: string[]): void {
    for (const path of paths) {
        expect(inFile(diagnostics, path), path).toEqual([]);
    }
}

const f32ops = 'fn tag(x: f32) -> int = 1\n';
const f64ops = 'fn tag(x: f64) -> int = 2\n';

describe('2.1.2 dependencies: test-only dependency from a source file', () => {
    test('a source file importing a test dependency is TCE330 at the path; the test file is clean', async () => {
        const d = await validateWorkspace({
            'module.json': JSON.stringify({ ...DEFAULT_MODULE_JSON, testDependencies: { 'acme/kit': '1.0.0' } }),
            'deps/acme/kit/module.json': JSON.stringify({ name: 'acme/kit', version: '1.0.0', source: 'src' }),
            'deps/acme/kit/src/index.tc': 'fn check() -> int = 2\n',
            'src/main.tc': 'from acme.kit import check\nfn main() -> int = check()\n',
            'test/t.tc': 'from acme.kit import check\nfn t() -> int = check()\n',
        });
        expect(coded(d)).toEqual([['src/main.tc', 'TCE330', ERROR, 0, 5, 0, 13]]);
        expectClean(d, 'test/t.tc', 'deps/acme/kit/src/index.tc');
    });
});

describe('2.1.5 import.local-name', () => {
    test('importing a local name is TCE335, an absent name stays TCE333', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'local fn hidden() -> int = 1\nfn shown() -> int = 2\n',
            'src/main.tc': 'from m import hidden, nothere\nfn main() -> int = 0\n',
        });
        expect(coded(d)).toEqual([
            ['src/main.tc', 'TCE333', ERROR, 0, 22, 0, 29],
            ['src/main.tc', 'TCE335', ERROR, 0, 14, 0, 20],
        ]);
        expect(d.find(x => x.code === 'TCE335')!.message).toContain("'hidden' is declared local in 'm'");
        // Neither failed name is also reported as unused.
        expect(d.some(x => x.code === 'TCW030')).toBe(false);
    });

    test('control: importing the exported name of the same module is clean', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'local fn hidden() -> int = 1\nfn shown() -> int = hidden()\n',
            'src/main.tc': 'from m import shown\nfn main() -> int = shown()\n',
        });
        expectClean(d, 'src/m.tc', 'src/main.tc');
    });
});

describe('2.1.6 overloaded functions', () => {
    const shapes = 'fn area(r: f64) -> f64 = 3.0 * r * r\nfn area(w: f64, h: f64) -> f64 = w * h\n' +
        'local fn area(a: f64, b: f64, c: f64) -> f64 = a\n';

    test('a named import, an alias and a * import each bind the whole exported overload set', async () => {
        const d = await validateWorkspace({
            'src/shapes.tc': shapes,
            'src/named.tc': 'from shapes import area\nfn m() -> f64 = area(2.0) + area(2.0, 3.0)\n',
            'src/alias.tc': 'from shapes import area as size\nfn m() -> f64 = size(2.0) + size(2.0, 3.0)\n',
            'src/star.tc': 'from shapes import *\nfn m() -> f64 = area(2.0) + area(2.0, 3.0)\n',
        });
        expectClean(d, 'src/shapes.tc', 'src/named.tc', 'src/alias.tc', 'src/star.tc');
    });

    test('a local overload is not part of the imported set', async () => {
        const d = await validateWorkspace({
            'src/shapes.tc': shapes,
            'src/localov.tc': 'from shapes import area\nfn m() -> f64 = area(1.0, 2.0, 3.0)\n',
        });
        expect(coded(d)).toEqual([['src/localov.tc', 'TCE020', ERROR, 1, 16, 1, 35]]);
    });
});

describe('2.1.7 import.duplicate-name', () => {
    test('named then named from two modules is TCE332 on the later name', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops, 'src/f64ops.tc': f64ops,
            'src/a.tc': 'from f32ops import tag\nfrom f64ops import tag\nfn m() -> int = tag(1.0f)\n',
        });
        expect(coded(d)).toEqual([['src/a.tc', 'TCE332', ERROR, 1, 19, 1, 22]]);
    });

    test('control: aliasing the second import is clean', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops, 'src/f64ops.tc': f64ops,
            'src/b.tc': 'from f32ops import tag\nfrom f64ops import tag as tag64\nfn m() -> int = tag(1.0f) + tag64(1.0)\n',
        });
        expectClean(d, 'src/b.tc');
    });

    test('* then named is TCE332 on the named import', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops, 'src/f64ops.tc': f64ops,
            'src/c.tc': 'from f32ops import *\nfrom f64ops import tag\nfn m() -> int = tag(1.0f)\n',
        });
        expect(coded(d)).toEqual([['src/c.tc', 'TCE332', ERROR, 1, 19, 1, 22]]);
    });

    test('named then * is TCE332 on the *', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops, 'src/f64ops.tc': f64ops,
            'src/e.tc': 'from f32ops import tag\nfrom f64ops import *\nfn m() -> int = tag(1.0f)\n',
        });
        expect(coded(d)).toEqual([['src/e.tc', 'TCE332', ERROR, 1, 19, 1, 20]]);
    });

    test('* then * is TCE332 on the second *', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops, 'src/f64ops.tc': f64ops,
            'src/d.tc': 'from f32ops import *\nfrom f64ops import *\nfn m() -> int = tag(1.0f)\n',
        });
        expect(coded(d)).toEqual([['src/d.tc', 'TCE332', ERROR, 1, 19, 1, 20]]);
        expect(d.find(x => x.code === 'TCE332')!.message).toContain("(bound by 'from f64ops import *')");
    });

    test('the same module imported twice with * is still a duplicate', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops,
            'src/f.tc': 'from f32ops import *\nfrom f32ops import *\nfn m() -> int = tag(1.0f)\n',
        });
        expect(coded(d)).toEqual([['src/f.tc', 'TCE332', ERROR, 1, 19, 1, 20]]);
    });

    test('control: * from two modules with disjoint names is clean', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops,
            'src/other.tc': 'fn other() -> int = 3\n',
            'src/g.tc': 'from f32ops import *\nfrom other import *\nfn m() -> int = tag(1.0f) + other()\n',
        });
        expectClean(d, 'src/g.tc');
    });

    test('overload sets never merge across modules: * + * binds tag from the first module only', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops,
            'src/strops.tc': 'fn tag(x: string) -> int = 2\n',
            'src/d.tc': 'from f32ops import *\nfrom strops import *\nfn m() -> int = tag(1.0f) + tag("s")\n',
        });
        expect(coded(d)).toEqual([
            ['src/d.tc', 'TCE021', ERROR, 2, 32, 2, 35],
            ['src/d.tc', 'TCE332', ERROR, 1, 19, 1, 20],
        ]);
    });

    test('control: aliasing the second set makes both callable', async () => {
        const d = await validateWorkspace({
            'src/f32ops.tc': f32ops,
            'src/strops.tc': 'fn tag(x: string) -> int = 2\n',
            'src/ok.tc': 'from f32ops import *\nfrom strops import tag as stag\nfn m() -> int = tag(1.0f) + stag("s")\n',
        });
        expectClean(d, 'src/ok.tc');
    });
});

describe('2.1.7 import.shadowed', () => {
    const m = 'fn println(s: string) -> void { }\ntype T = int\n';

    test('a top-level function with an imported name is TCE336 on the import and the declaration', async () => {
        const d = await validateWorkspace({
            'src/m.tc': m,
            'src/a.tc': 'from m import println\nfn println(s: string) -> void { }\n',
        });
        expect(coded(d)).toEqual([
            ['src/a.tc', 'TCE336', ERROR, 0, 14, 0, 21],
            ['src/a.tc', 'TCE336', ERROR, 1, 3, 1, 10],
        ]);
    });

    test('a top-level type with an imported name is TCE336 on both (no TCI001)', async () => {
        const d = await validateWorkspace({
            'src/m.tc': m,
            'src/b.tc': 'from m import T\ntype T = f32\nfn q() -> T = 1.0f\n',
        });
        expect(coded(d)).toEqual([
            ['src/b.tc', 'TCE336', ERROR, 0, 14, 0, 15],
            ['src/b.tc', 'TCE336', ERROR, 1, 5, 1, 6],
        ]);
    });

    test('a name bound by * is TCE336 on the * and the declaration', async () => {
        const d = await validateWorkspace({
            'src/m.tc': m,
            'src/d.tc': 'from m import *\nfn println(s: string) -> void { }\nfn q() -> T = 1\n',
        });
        expect(coded(d)).toEqual([
            ['src/d.tc', 'TCE336', ERROR, 0, 14, 0, 15],
            ['src/d.tc', 'TCE336', ERROR, 1, 3, 1, 10],
        ]);
    });

    test('types shadowing a named and an aliased import (migrated from tc-inline type-shadows-import.tc)', async () => {
        const d = await validateWorkspace({
            'src/file.tc': 'type Stream = struct { fd: uint }\ntype File = struct { path: string }\n',
            'src/main.tc': 'from file import Stream, File as F\n\ntype Stream = struct {\n    data: uint[]\n}\n\n' +
                'type F = uint\n\ntype File = f32\n\nnamespace Math {\n    type Stream = f32\n}\n',
        });
        // `File` itself is not bound (it is imported as `F`), and `Math.Stream`
        // is inside a namespace, so neither is reported.
        expect(coded(d)).toEqual([
            ['src/main.tc', 'TCE336', ERROR, 0, 17, 0, 23],
            ['src/main.tc', 'TCE336', ERROR, 0, 25, 0, 34],
            ['src/main.tc', 'TCE336', ERROR, 2, 5, 2, 11],
            ['src/main.tc', 'TCE336', ERROR, 6, 5, 6, 6],
        ]);
    });

    test('control: namespace-inner and function-inner declarations may hide an import', async () => {
        const d = await validateWorkspace({
            'src/m.tc': m,
            'src/c.tc': 'from m import println\nnamespace log { fn println() -> void { } }\n' +
                'fn main() -> int {\n    println("x")\n    return 0\n}\n' +
                'fn other() -> int {\n    let println = 5\n    return println\n}\n',
        });
        expectClean(d, 'src/c.tc');
    });

    test('control: aliasing the import frees the name for a declaration', async () => {
        const d = await validateWorkspace({
            'src/m.tc': m,
            'src/e.tc': 'from m import println as say\nfn println(s: string) -> void { say(s) }\n',
        });
        expectClean(d, 'src/e.tc');
    });
});

describe('2.1.5 import.unused', () => {
    test('an unused name warns at its binding; an unused * warns at the import', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'fn f() -> int = 1\nfn g() -> int = 1\n',
            'src/n.tc': 'fn h() -> int = 1\n',
            'src/main.tc': 'from m import f, g\nfrom n import *\nfn main() -> int = f()\n',
        });
        expect(coded(d)).toEqual([
            ['src/main.tc', 'TCW030', WARNING, 0, 17, 0, 18],
            ['src/main.tc', 'TCW030', WARNING, 1, 0, 1, 15],
        ]);
    });

    test('control: every name used, through an alias, a type, a namespace member and one name of a *', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'fn f() -> int = 1\nfn g() -> int = 1\ntype P = struct { x: int }\nnamespace ns { fn k() -> int = 1 }\n',
            'src/n.tc': 'fn h() -> int = 1\nfn unusedToo() -> int = 2\n',
            'src/main.tc': 'from m import f, g as gg, P, ns\nfrom n import *\n' +
                'fn run(p: P) -> int = f() + gg() + ns.k() + h()\n',
        });
        expectClean(d, 'src/main.tc');
    });
});

describe('2.1.5 import.self', () => {
    test('each path that names the importing module is TCE337 at the path, and nothing else', async () => {
        const d = await validateWorkspace({
            'src/a.tc': 'from a import x\nfn x() -> int = 1\nfn y() -> int = x()\n',
            'src/pkg/b.tc': 'from acme.app.pkg.b import z\nfn z() -> int = 1\n',
            'src/pkg/c.tc': 'from pkg.c import w\nfn w() -> int = 1\n',
            'src/d.tc': 'from d import *\nfn q() -> int = 1\n',
            'src/index.tc': 'from acme.app import top\nfn top() -> int = 1\n',
        });
        expect(coded(d)).toEqual([
            ['src/a.tc', 'TCE337', ERROR, 0, 5, 0, 6],
            ['src/d.tc', 'TCE337', ERROR, 0, 5, 0, 6],
            ['src/index.tc', 'TCE337', ERROR, 0, 5, 0, 13],
            ['src/pkg/b.tc', 'TCE337', ERROR, 0, 5, 0, 19],
            ['src/pkg/c.tc', 'TCE337', ERROR, 0, 5, 0, 10],
        ]);
    });

    test('control: the same paths imported from another module are clean', async () => {
        const d = await validateWorkspace({
            'src/a.tc': 'fn x() -> int = 1\n',
            'src/pkg/b.tc': 'fn z() -> int = 1\n',
            'src/d.tc': 'fn q() -> int = 1\n',
            'src/index.tc': 'fn top() -> int = 1\n',
            'src/main.tc': 'from a import x\nfrom acme.app.pkg.b import z\nfrom pkg.b import z as z2\nfrom d import *\nfrom acme.app import top\n' +
                'fn main() -> int = x() + z() + z2() + q() + top()\n',
        });
        expectClean(d, 'src/main.tc');
    });
});

describe('2.1.8 import cycles', () => {
    test('functions and types may refer to each other across a two-module cycle', async () => {
        const d = await validateWorkspace({
            'src/a.tc': 'from b import fb, TB\ntype TA = struct { b: TB? }\nfn fa(n: int) -> int = if n == 0 => 0 else fb(n - 1)\n',
            'src/b.tc': 'from a import fa, TA\ntype TB = struct { a: TA? }\nfn fb(n: int) -> int = if n == 0 => 0 else fa(n - 1)\n',
        });
        expectClean(d, 'src/a.tc', 'src/b.tc');
    });

    test('globals reading each other across the cycle, directly, are TCE04002 in both modules', async () => {
        const d = await validateWorkspace({
            'src/ga.tc': 'from gb import B\nlet const A: int = B + 1\n',
            'src/gb.tc': 'from ga import A\nlet const B: int = A + 1\n',
        });
        expect(coded(d)).toEqual([
            ['src/ga.tc', 'TCE04002', ERROR, 1, 19, 1, 20],
            ['src/gb.tc', 'TCE04002', ERROR, 1, 19, 1, 20],
        ]);
    });

    test('a global read through a function of the other module is on the cycle; one that only mentions the function is not', async () => {
        const d = await validateWorkspace({
            'src/gcycle_a.tc': 'from gcycle_b import b\nlet const a: int = b\n',
            'src/gcycle_b.tc': 'from gcycle_a import a\nfn getA() -> int = a\nlet const f = getA\nlet const b = getA()\n',
        });
        expect(coded(d).map(([path, code, , line]) => [path, code, line])).toEqual([
            ['src/gcycle_a.tc', 'TCE04002', 1],
            ['src/gcycle_b.tc', 'TCE04002', 3],
        ]);
    });

    test('a global read through the init of a class of the other module is on the cycle', async () => {
        const d = await validateWorkspace({
            'src/k1.tc': 'from k2 import K\nlet const q: int = new K().v\n',
            'src/k2.tc': 'from k1 import q\ntype K = class {\n    let v: int\n    mut fn init() { this.v = z }\n}\nlet const z: int = q\n',
        });
        expect(coded(d).map(([path, code, , line]) => [path, code, line])).toEqual([
            ['src/k1.tc', 'TCE04002', 1],
            ['src/k2.tc', 'TCE04002', 5],
        ]);
    });
});
