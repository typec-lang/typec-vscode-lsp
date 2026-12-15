import { describe, expect, test } from 'vitest';
import { DEFAULT_MODULE_JSON, validateWorkspace, type WorkspaceDiagnostic } from './workspace-test-utils.js';

/**
 * Module path resolution (spec 2.1.1 to 2.1.3) checked on real multi-file
 * workspaces. Positions are 0-based, as the language server reports them.
 */

type Expected = [path: string, code: string | undefined, line: number, character: number, endLine: number, endCharacter: number];

/** Every error, coded or not, as comparable tuples in a stable order. */
function errors(diagnostics: WorkspaceDiagnostic[]): Expected[] {
    return diagnostics
        .filter(d => d.severity === 1)
        .map((d): Expected => [d.path, d.code, d.line, d.character, d.endLine, d.endCharacter])
        .sort((a, b) => a.join('|').localeCompare(b.join('|')));
}

function expectNoErrors(diagnostics: WorkspaceDiagnostic[]): void {
    expect(errors(diagnostics)).toEqual([]);
}

const withDependency = (name: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ ...DEFAULT_MODULE_JSON, dependencies: { [name]: '1.0.0' }, ...extra });

const packageManifest = (name: string) => JSON.stringify({ name, version: '1.0.0', source: 'src' });

describe('2.1.2 import.unknown-module', () => {
    test('a named import from a missing module is TCE410 at the path, without a name error', async () => {
        const d = await validateWorkspace({
            'src/main.tc': 'from nope import helper\nfn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE410', 0, 5, 0, 9]]);
        expect(d.find(x => x.code === 'TCE410')!.message).toContain("No module 'nope'");
    });

    test('a * import from a missing module is TCE410 at the path', async () => {
        const d = await validateWorkspace({
            'src/main.tc': 'from missing.deep import *\nfn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE410', 0, 5, 0, 17]]);
    });

    test('a missing standard library module is TCE410', async () => {
        const d = await validateWorkspace({
            'src/main.tc': 'from std.nope import println\nfn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE410', 0, 5, 0, 13]]);
    });

    test('a name of a missing module never binds from another import', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'fn f() -> int = 1\nfn g() -> int = 2\n',
            'src/main.tc': 'from m import f\nfrom nope import g\nfn main() -> int = f() + g()\n',
        });
        // g is not bound from m: its use in main is an unknown name, beside the module error.
        const found = errors(d);
        expect(found.filter(e => e[1] === 'TCE410')).toEqual([['src/main.tc', 'TCE410', 1, 5, 1, 9]]);
        expect(found.some(e => e[1] === 'TCE001' && e[2] === 2 && e[3] === 25)).toBe(true);
        expect(found.every(e => e[1] === 'TCE410' || e[2] === 2)).toBe(true);
    });

    test('control: the same imports of existing modules are clean', async () => {
        const d = await validateWorkspace({
            'src/m.tc': 'fn f() -> int = 1\nfn g() -> int = 2\n',
            'src/main.tc': 'from m import f, g\nfrom std.io import println\nfn main() -> int = f() + g()\n' +
                'fn p() -> void { println("x") }\n',
        });
        expectNoErrors(d);
    });
});

describe('2.1.2 the importing file\'s folder', () => {
    test('a sibling is imported by its name alone', async () => {
        const d = await validateWorkspace({
            'src/pkg/util.tc': 'fn helper() -> int = 1\n',
            'src/pkg/index.tc': 'from util import helper\nfn run() -> int = helper()\n',
        });
        expectNoErrors(d);
    });

    test('a path only reaches down: a parent folder\'s module is not found by its bare name', async () => {
        const d = await validateWorkspace({
            'src/pkg/util.tc': 'fn helper() -> int = 1\n',
            'src/pkg/sub/deep.tc': 'from util import helper\nfn run() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/pkg/sub/deep.tc', 'TCE410', 0, 5, 0, 9]]);
    });
});

describe('2.1.2 import.ambiguous-path', () => {
    test('a sibling and a source-root module of one path are TCE411; the root path names one of them', async () => {
        const d = await validateWorkspace({
            'src/util.tc': 'fn helper() -> int = 1\n',
            'src/pkg/util.tc': 'fn helper() -> int = 2\n',
            'src/pkg/index.tc': 'from util import helper\nfn run() -> int = 0\n',
            'src/pkg/other.tc': 'from pkg.util import helper\nfn run() -> int = helper()\n',
        });
        expect(errors(d)).toEqual([['src/pkg/index.tc', 'TCE411', 0, 5, 0, 9]]);
        const message = d.find(x => x.code === 'TCE411')!.message;
        expect(message).toContain("'src/pkg/util.tc' (importing file's folder)");
        expect(message).toContain("'src/util.tc' (source root)");
    });

    test('a project folder and a dependency of one path are TCE411', async () => {
        const d = await validateWorkspace({
            'module.json': withDependency('acme/json'),
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/index.tc': 'fn read() -> int = 1\n',
            'src/acme/json/index.tc': 'fn read() -> int = 2\n',
            'src/main.tc': 'from acme.json import read\nfn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE411', 0, 5, 0, 14]]);
        const message = d.find(x => x.code === 'TCE411')!.message;
        expect(message).toContain("'deps/acme/json/src/index.tc' (dependency)");
        expect(message).toContain("'src/acme/json/index.tc' (importing file's folder, source root)");
    });

    test('control: several routes to one module are not ambiguous', async () => {
        const d = await validateWorkspace({
            'module.json': withDependency('acme/json'),
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/index.tc': 'fn read() -> int = 1\n',
            'src/util.tc': 'fn helper() -> int = 1\n',
            // importer folder and source root are both src/: one module
            'src/main.tc': 'from util import helper\nfrom acme.json import read\nfn main() -> int = helper() + read()\n',
            // the source root and the package's own name reach src/util.tc
            'src/pkg/index.tc': 'from acme.app.util import helper\nfn run() -> int = helper()\n',
        });
        expectNoErrors(d);
    });
});

describe('2.1.1 import.ambiguous-module', () => {
    test('a.b as both a file and a folder index is TCE412 on both files, with no import of it', async () => {
        const d = await validateWorkspace({
            'src/a/b.tc': 'fn one() -> int = 1\n',
            'src/a/b/index.tc': 'fn two() -> int = 2\n',
            'src/main.tc': 'fn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([
            ['src/a/b.tc', 'TCE412', 0, 0, 0, 0],
            ['src/a/b/index.tc', 'TCE412', 0, 0, 0, 0],
        ]);
        expect(d.find(x => x.path === 'src/a/b.tc')!.message).toContain("are both the module 'a.b'");
    });

    test('control: a folder module alone, a file module alone, and the source root index are clean', async () => {
        const d = await validateWorkspace({
            'src/index.tc': 'fn root() -> int = 0\n',
            'src/a/b/index.tc': 'fn two() -> int = 2\n',
            'src/a/c.tc': 'fn three() -> int = 3\n',
            'src/main.tc': 'from a.b import two\nfrom a.c import three\nfn main() -> int = two() + three()\n',
        });
        expectNoErrors(d);
    });
});

describe('2.1.3 import.undeclared-dependency', () => {
    test('a package present in the dependencies folder but not declared is TCE413', async () => {
        const d = await validateWorkspace({
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/index.tc': 'fn read() -> int = 1\n',
            'src/main.tc': 'from acme.json import read\nfn main() -> int = read()\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE413', 0, 5, 0, 14]]);
        expect(d.find(x => x.code === 'TCE413')!.message).toContain("'acme/json' is not declared in module.json");
    });

    test('a package neither declared nor present stays TCE410', async () => {
        const d = await validateWorkspace({
            'src/main.tc': 'from acme.ghost import read\nfn main() -> int = 0\n',
        });
        expect(errors(d)).toEqual([['src/main.tc', 'TCE410', 0, 5, 0, 15]]);
    });

    test('control: the same package declared under dependencies is clean', async () => {
        const d = await validateWorkspace({
            'module.json': withDependency('acme/json'),
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/index.tc': 'fn read() -> int = 1\n',
            'src/main.tc': 'from acme.json import read\nfn main() -> int = read()\n',
        });
        expectNoErrors(d);
    });
});

describe('2.1.2 module.reserved-std', () => {
    test('a std module or a std folder in the source root is TCE414', async () => {
        const d = await validateWorkspace({
            'src/std.tc': 'fn mine() -> int = 1\n',
            'src/std/io.tc': 'fn mine() -> int = 2\n',
            'src/main.tc': 'from std.io import println\nfn main() -> int { println("x")\n return 0 }\n',
        });
        expect(errors(d)).toEqual([
            ['src/std.tc', 'TCE414', 0, 0, 0, 0],
            ['src/std/io.tc', 'TCE414', 0, 0, 0, 0],
        ]);
    });

    test('control: a std module nested below the source root is not covered', async () => {
        const d = await validateWorkspace({
            'src/x/std.tc': 'fn mine() -> int = 1\n',
            'src/main.tc': 'from x.std import mine\nfn main() -> int = mine()\n',
        });
        expectNoErrors(d);
    });
});

describe('2.1.2 imports inside a dependency', () => {
    test('a dependency\'s import resolves against the dependency only, never the project source root', async () => {
        const d = await validateWorkspace({
            'module.json': withDependency('acme/json'),
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/lex.tc': 'fn tok() -> int = 1\n',
            'deps/acme/json/src/parse.tc': 'from lex import tok\nfrom apponly import secret\nfn read() -> int = tok()\n',
            'src/apponly.tc': 'fn secret() -> int = 7\n',
            'src/main.tc': 'from acme.json.parse import read\nfrom apponly import secret\nfn main() -> int = read() + secret()\n',
        });
        expect(errors(d)).toEqual([['deps/acme/json/src/parse.tc', 'TCE410', 1, 5, 1, 12]]);
    });

    test('a dependency imports itself by its own name', async () => {
        const d = await validateWorkspace({
            'module.json': withDependency('acme/json'),
            'deps/acme/json/module.json': packageManifest('acme/json'),
            'deps/acme/json/src/lex.tc': 'fn tok() -> int = 1\n',
            'deps/acme/json/src/index.tc': 'from acme.json.lex import tok\nfn read() -> int = tok()\n',
            'src/main.tc': 'from acme.json import read\nfn main() -> int = read()\n',
        });
        expectNoErrors(d);
    });
});
