import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { URI, type WorkspaceFolder } from 'langium';
import { NodeFileSystem } from 'langium/node';
import { parseHelper } from 'langium/test';
import { createTypeCServices, type Module } from 'type-c-language';
import { describe, expect, test } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.join(__dirname, 'test-cases/type-name-workspace');

async function getDiagnostics(documentName: string, source: string) {
    const services = createTypeCServices(NodeFileSystem);
    const workspaceFolder: WorkspaceFolder = {
        uri: URI.file(workspaceRoot).toString(),
        name: 'type-name-workspace'
    };
    await services.shared.workspace.WorkspaceManager.initializeWorkspace([workspaceFolder]);
    const parse = parseHelper<Module>(services.TypeC);
    const document = await parse(source, {
        documentUri: URI.file(path.join(workspaceRoot, '__tmp__', `${documentName}.tc`)).toString(),
        validation: true
    });
    return (document.diagnostics ?? []).map(d => ({
        severity: d.severity,
        code: d.code,
        message: d.message,
        line: d.range.start.line,
        start: d.range.start.character,
        end: d.range.end.character
    }));
}

// type.lowercase-name (2.3.1): an import alias is a name that denotes the imported type.
describe('type.lowercase-name on import aliases', () => {
    test.each([
        ['Counter', 'counter', 'a class'],
        ['Printable', 'printable', 'an interface'],
        ['CounterAlias', 'counterAlias', 'a class']
    ])('rejects importing %s as %s', async (name, alias, kind) => {
        const line = `from type_names.library import ${name} as ${alias}`;
        // The alias is used, so only the naming rule speaks; an unused import would warn too.
        const diagnostics = await getDiagnostics(`lower-${alias}`, `${line}\nfn use(x: ${alias}) -> ${alias} = x\n`);
        const start = line.lastIndexOf(alias);
        expect(diagnostics).toEqual([{
            severity: 1,
            code: 'TCE145',
            message: `The name of ${kind} must start with an uppercase letter: '${alias}'.`,
            line: 0,
            start,
            end: start + alias.length
        }]);
    });

    test.each([
        ['Counter', 'Tally', 'fn use(*x: Tally) -> Tally = x'],
        ['Point', 'point', 'fn use(*x: point) -> point = x'],
        ['make', 'build', 'fn use() -> int = build()']
    ])('permits importing %s as %s', async (name, alias, use) => {
        const diagnostics = await getDiagnostics(`ok-${alias}`, `from type_names.library import ${name} as ${alias}\n${use}\n`);
        expect(diagnostics).toEqual([]);
    });
});
