import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { URI, type WorkspaceFolder } from 'langium';
import { NodeFileSystem } from 'langium/node';
import { parseHelper } from 'langium/test';
import { createTypeCServices, type Module } from 'type-c-language';
import { describe, expect, test } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.join(__dirname, 'test-cases/import-overload-workspace');

async function getErrorsForSource(documentName: string, source: string) {
    const services = createTypeCServices(NodeFileSystem);
    const workspaceFolder: WorkspaceFolder = {
        uri: URI.file(workspaceRoot).toString(),
        name: 'import-overload-workspace'
    };

    await services.shared.workspace.WorkspaceManager.initializeWorkspace([workspaceFolder]);

    const parse = parseHelper<Module>(services.TypeC);
    const document = await parse(source, {
        documentUri: URI.file(path.join(workspaceRoot, '__tmp__', `${documentName}.tc`)).toString(),
        validation: true
    });

    return (document.diagnostics ?? []).filter(d => d.severity === 1);
}

describe('Import overload scope resolution', () => {
    test('named imports include all overloads with the same function name', async () => {
        const errors = await getErrorsForSource('named-overload', `
from import_overload.library import pick

fn main() {
    let a: uint = pick(1)
    let b: string = pick("hello")
}
`);

        expect(errors).toHaveLength(0);
    });

    test('aliased named imports include all overloads with the same function name', async () => {
        const errors = await getErrorsForSource('aliased-overload', `
from import_overload.library import pick as choose

fn main() {
    let a: uint = choose(1)
    let b: string = choose("hello")
}
`);

        expect(errors).toHaveLength(0);
    });

    test('named import does not leak non-imported declarations', async () => {
        const errors = await getErrorsForSource('no-leak', `
from import_overload.library import pick

fn main() {
    let a: uint = pick(1)
    let b = keep(true)
}
`);

        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some(error => error.message.includes('keep'))).toBe(true);
    });

    test('an imported overload set is resolved like a local one: literals, suffixes and no match', async () => {
        const errors = await getErrorsForSource('imported-resolution', `
from import_overload.library import pick, size

fn main() {
    let a = size(1)
    let b = size(1i)
    let c = pick(true)
}
`);

        expect(errors.map(error => [error.code, error.range.start.line]).sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual([
            ['TCE116', 4],
            ['TCE451', 6]
        ]);
    });
});
