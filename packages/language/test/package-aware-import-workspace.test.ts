import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { URI, type WorkspaceFolder } from 'langium';
import { NodeFileSystem } from 'langium/node';
import { parseHelper } from 'langium/test';
import { createTypeCServices, type Module } from 'type-c-language';
import { describe, expect, test } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.join(__dirname, 'test-cases/package-aware-workspace');

async function getErrorsForSource(documentName: string, source: string) {
    const services = createTypeCServices(NodeFileSystem);
    const workspaceFolder: WorkspaceFolder = {
        uri: URI.file(workspaceRoot).toString(),
        name: 'package-aware-workspace'
    };

    await services.shared.workspace.WorkspaceManager.initializeWorkspace([workspaceFolder]);

    const parse = parseHelper<Module>(services.TypeC);
    const document = await parse(source, {
        documentUri: URI.file(path.join(workspaceRoot, 'src', 'app', `${documentName}.tc`)).toString(),
        validation: true
    });

    return (document.diagnostics ?? []).filter(d => d.severity === 1);
}

describe('Package-aware dependency import resolution', () => {
    test('clean <scope>.<pkg>.<module> import resolves via the dep module.json source folder', async () => {
        // baseName = "acme/greet/greet.tc"; the dep's module.json declares
        // source "src", so the file lives at deps/acme/greet/src/greet/greet.tc.
        const errors = await getErrorsForSource('clean-import', `
from acme.greet.greet import greet

fn main() -> int {
    let g: string = greet("hello")
    return 0
}
`);

        expect(errors).toHaveLength(0);
    });

    test('a dependency module is named without its source folder; the literal .src. path is import.unknown-module', async () => {
        // Spec 2.1.2 item 5: `from acme.legacy.legacy` loads
        // deps/acme/legacy/<source>/legacy.tc. The literal `<deps>/<path>.tc`
        // route is not a lookup place, so naming the source folder finds nothing.
        const clean = await getErrorsForSource('legacy-import', `
from acme.legacy.legacy import legacyAdd

fn main() -> int {
    let s: uint = legacyAdd(40, 2)
    return 0
}
`);
        expect(clean).toHaveLength(0);

        const errors = await getErrorsForSource('legacy-literal-import', `
from acme.legacy.src.legacy import legacyAdd

fn main() -> int {
    return 0
}
`);
        expect(errors.map(e => [e.code, e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character]))
            .toEqual([['TCE410', 1, 5, 1, 27]]);
    });

    test('unknown dependency import is import.unknown-module at the path, and nothing else', async () => {
        const errors = await getErrorsForSource('missing-import', `
from acme.missing.nope import whatever

fn main() -> int {
    return 0
}
`);

        expect(errors.map(e => [e.code, e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character]))
            .toEqual([['TCE410', 1, 5, 1, 22]]);
    });
});
