import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI, type WorkspaceFolder } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from 'type-c-language';

/** One diagnostic of a workspace file, positions 0-based as LSP reports them. */
export interface WorkspaceDiagnostic {
    path: string;
    code: string | undefined;
    severity: number | undefined;
    line: number;
    character: number;
    endLine: number;
    endCharacter: number;
    message: string;
}

export const DEFAULT_MODULE_JSON = {
    name: 'acme/app', version: '1.0.0', source: 'src', deps: 'deps', test: 'test'
};

/**
 * Write `files` (relative path -> content) into a fresh temporary folder, build it
 * as a workspace with validation, and return the diagnostics of every `file:`
 * document, keyed by path relative to the folder. A `module.json` entry in
 * `files` replaces the default manifest. A `Uint8Array` content is written as
 * raw bytes, for encoding cases.
 */
export async function validateWorkspace(files: Record<string, string | Uint8Array>): Promise<WorkspaceDiagnostic[]> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ws-'));
    const all: Record<string, string | Uint8Array> = { 'module.json': JSON.stringify(DEFAULT_MODULE_JSON), ...files };
    for (const [rel, content] of Object.entries(all)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }

    const services = createTypeCServices(TypeCNodeFileSystem);
    const workspaceManager = services.shared.workspace.WorkspaceManager;
    workspaceManager.initialBuildOptions = { validation: true };
    const folder: WorkspaceFolder = { uri: URI.file(root).toString(), name: path.basename(root) };
    await workspaceManager.initializeWorkspace([folder]);

    const realRoot = fs.realpathSync(root);
    const result: WorkspaceDiagnostic[] = [];
    for (const document of services.shared.workspace.LangiumDocuments.all) {
        if (document.uri.scheme !== 'file') continue;
        const fsPath = document.uri.fsPath;
        const rel = path.relative(fsPath.startsWith(realRoot) ? realRoot : root, fsPath).split(path.sep).join('/');
        for (const d of document.diagnostics ?? []) {
            result.push({
                path: rel,
                code: d.code === undefined ? undefined : String(d.code),
                severity: d.severity,
                line: d.range.start.line,
                character: d.range.start.character,
                endLine: d.range.end.line,
                endCharacter: d.range.end.character,
                message: d.message,
            });
        }
    }
    fs.rmSync(root, { recursive: true, force: true });
    return result;
}
