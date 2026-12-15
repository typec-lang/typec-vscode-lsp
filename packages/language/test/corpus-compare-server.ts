import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AstUtils, URI, type LangiumDocument } from 'langium';
import { createTypeCServices } from '../src/type-c-module.js';
import { TypeCNodeFileSystem } from '../src/workspace/tc-source-encoding.js';
import { StdlibScheme, TCWorkspaceManager } from '../src/workspace/tc-workspace-manager.js';
import { isImport } from '../src/generated/ast.js';
import { corpusFileName, stdlibRoot, type LineDiagnostic, type Program, type ServerResult } from './corpus-compare.js';

/**
 * Checks programs the way the language server checks a project: one set of services with the
 * built-in prototypes and the standard library loaded once; for each program the workspace
 * folder becomes the program's folder (a module folder, or the folder of a single file), the
 * files of the program are loaded and built with validation, and the files of the program
 * before are removed. A module folder loads every file of the folder, as the server loads a
 * project; a single file loads itself and the files it imports. The comparison covers the
 * entry and the files it reaches through its imports, as `typec --check` does.
 */
export class ServerChecker {
    /** The services the programs are checked with: their documents stay loaded until the next program. */
    readonly services = createTypeCServices(TypeCNodeFileSystem);
    private readonly shared = this.services.shared;
    private readonly manager = this.shared.workspace.WorkspaceManager as TCWorkspaceManager;
    private readonly ready = this.manager.initializeWorkspace([]);

    async check(program: Program): Promise<ServerResult> {
        await this.ready;
        const started = performance.now();
        const documents = this.shared.workspace.LangiumDocuments;
        const builder = this.shared.workspace.DocumentBuilder;
        const before = documents.all.filter(d => d.uri.scheme === 'file').map(d => d.uri).toArray();
        if (before.length > 0) await builder.update([], before);

        const folder = program.kind === 'module' ? program.path : path.dirname(program.path);
        this.manager.useFolders([{ uri: URI.file(folder).toString(), name: path.basename(folder) }]);
        const stdlib = program.folder === 'stdlib';
        const entry = stdlib
            ? URI.parse(`${StdlibScheme}:/${path.relative(stdlibRoot(), program.entry).split(path.sep).join('/')}`)
            : URI.file(program.entry);
        const loaded: LangiumDocument[] = [];
        if (program.kind === 'module' && !stdlib) {
            for (const uri of await this.manager.searchFolder(URI.file(folder))) loaded.push(await documents.getOrCreateDocument(uri));
        }
        const reached = await this.reach(entry, stdlib, loaded);
        await builder.build(stdlib ? reached : loaded, { validation: true });
        const diagnostics: LineDiagnostic[] = [];
        const files: string[] = [];
        for (const document of reached) {
            const file = this.fileName(document.uri);
            files.push(file);
            for (const d of document.diagnostics ?? []) {
                const severity = d.severity === 1 ? 'error' : d.severity === 2 || d.severity === 3 ? 'warning' : undefined;
                if (!severity) continue;
                diagnostics.push({ file, line: d.range.start.line + 1, severity, code: d.code === undefined ? '(none)' : String(d.code), message: d.message });
            }
        }
        return { program: program.name, files, diagnostics, ms: performance.now() - started };
    }

    /**
     * The entry and every file it reaches through its imports, loading the files not loaded
     * yet into `loaded`. The standard library is followed only when it is the program.
     */
    private async reach(entry: URI, stdlib: boolean, loaded: LangiumDocument[]): Promise<LangiumDocument[]> {
        const documents = this.shared.workspace.LangiumDocuments;
        const seen = new Map<string, LangiumDocument>();
        const queue = [entry];
        while (queue.length > 0) {
            const uri = queue.shift()!;
            if (seen.has(uri.toString())) continue;
            const known = documents.getDocument(uri);
            const document = known ?? await documents.getOrCreateDocument(uri);
            if (!loaded.includes(document)) loaded.push(document);
            seen.set(uri.toString(), document);
            for (const node of AstUtils.streamAllContents(document.parseResult.value)) {
                if (!isImport(node)) continue;
                const resolution = this.manager.resolveModule(node.sourcePackage?.segments ?? [], uri);
                const target = resolution.kind === 'ok' || resolution.kind === 'undeclared' ? resolution.uri : undefined;
                if (!target) continue;
                if (target.scheme === 'file' || (stdlib && target.scheme === StdlibScheme)) queue.push(target);
            }
        }
        return [...seen.values()];
    }

    private fileName(uri: URI): string {
        if (uri.scheme === StdlibScheme) return path.posix.join('stdlib', uri.path.replace(/^\//, ''));
        return corpusFileName(uri.fsPath);
    }
}
