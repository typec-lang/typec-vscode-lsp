import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { URI, type WorkspaceFolder } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from 'type-c-language';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

/**
 * The bundled standard library (`tcstd:` documents) and the embedded builtins
 * (`tcd:` documents) ship with every workspace, so they must validate cleanly
 * under the same checks user code gets.
 */
/**
 * Known errors, matched by document, 1-based line and code. There are none: every
 * entry must still occur, so the list cannot go stale; do not add entries to it.
 */
const KNOWN_ERRORS: readonly string[] = [];

describe('standard library and builtins', () => {
    test('validate with zero errors', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-std-'));
        fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
        try {
            const services = createTypeCServices(TypeCNodeFileSystem);
            const workspaceManager = services.shared.workspace.WorkspaceManager;
            workspaceManager.initialBuildOptions = { validation: true };
            const folder: WorkspaceFolder = { uri: URI.file(root).toString(), name: path.basename(root) };
            await workspaceManager.initializeWorkspace([folder]);

            const documents = services.shared.workspace.LangiumDocuments.all
                .filter(d => d.uri.scheme === 'tcstd' || d.uri.scheme === 'tcd')
                .toArray();
            expect(documents.filter(d => d.uri.scheme === 'tcstd').length).toBeGreaterThan(0);
            expect(documents.filter(d => d.uri.scheme === 'tcd').length).toBeGreaterThan(0);

            const errors: string[] = [];
            const knownSeen: string[] = [];
            const warningsByCode = new Map<string, number>();
            for (const document of documents) {
                for (const d of document.diagnostics ?? []) {
                    const code = d.code === undefined ? '(none)' : String(d.code);
                    if (d.severity === 1) {
                        const key = `${document.uri.toString()}:${d.range.start.line + 1} ${code}`;
                        const known = KNOWN_ERRORS.find(k => k.startsWith(key + ' ') && d.message.includes(`'${k.slice(key.length + 1)}'`));
                        if (known !== undefined) {
                            knownSeen.push(known);
                            continue;
                        }
                        errors.push(`${document.uri.toString()}:${d.range.start.line + 1}:${d.range.start.character + 1} ${code} ${d.message}`);
                    } else if (d.severity === 2) {
                        warningsByCode.set(code, (warningsByCode.get(code) ?? 0) + 1);
                    }
                }
            }

            const counts = [...warningsByCode.entries()].sort(([a], [b]) => a.localeCompare(b));
            console.log(`stdlib/builtins: ${documents.length} documents, warnings by code: `
                + (counts.length === 0 ? 'none' : counts.map(([code, n]) => `${code}=${n}`).join(', ')));

            expect(errors, `stdlib/builtins errors:\n${errors.join('\n')}`).toEqual([]);
            expect([...knownSeen].sort(), 'every known error still occurs, exactly once').toEqual([...KNOWN_ERRORS].sort());
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 120000);
});
