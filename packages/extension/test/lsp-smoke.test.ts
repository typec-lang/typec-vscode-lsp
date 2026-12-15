/**
 * VSCode extension smoke tests (Bug R closure).
 *
 * The extension itself is heavily coupled to the `vscode` API, which is
 * only available inside an Extension Development Host. These tests
 * exercise the surfaces the extension USES (LSP services + builtins
 * registry + on-disk stdlib paths) without requiring vscode-test-electron.
 *
 * Coverage:
 *  - LSP services initialize and parse/validate a document (mirrors the
 *    server the extension launches).
 *  - LSP services produce diagnostics for syntactically broken input.
 *  - `builtins` registry — depended on by TypeCFileSystemProvider for the
 *    `tcd:/` scheme — is populated and contains non-empty entries.
 *  - Stdlib root path (computed by TypeCStdlibFileSystemProvider as
 *    `path.resolve(extensionPath, '..', 'language', 'stdlib')`) resolves
 *    to a real directory containing expected entries.
 */

import { describe, test, expect } from 'vitest';
import { EmptyFileSystem } from 'langium';
import { parseHelper } from 'langium/test';
import { createTypeCServices, type Module } from 'type-c-language';
import { builtins } from '../../language/src/builtins/index.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
// extension package is at packages/extension/, so __dirname is .../test/
const extensionPath = resolve(__dirname, '..');

describe('extension smoke — LSP services', () => {
    const services = createTypeCServices(EmptyFileSystem);
    const parse = parseHelper<Module>(services.TypeC);

    test('valid document parses with no parser errors', async () => {
        const doc = await parse(`fn main() -> uint { return 0 }`, { validation: true });
        expect(doc.parseResult.parserErrors.length).toBe(0);
    });

    test('syntactically broken document surfaces parse errors', async () => {
        // Missing closing brace + bogus token.
        const doc = await parse(`fn main() -> uint { return @@@`, { validation: true });
        expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
    });

    test('linker errors surface as ERROR diagnostics', async () => {
        const doc = await parse(`fn main() { totally_undefined_function() }`, { validation: true });
        const errors = (doc.diagnostics ?? []).filter(d => d.severity === 1);
        expect(errors.length).toBeGreaterThan(0);
    });
});

describe('extension smoke — builtins registry', () => {
    test('builtins registry exposes all expected tcd:/ entries', () => {
        const keys = Object.keys(builtins);
        // Sanity: at least the 8 documented prototypes + iterators.
        expect(keys.length).toBeGreaterThanOrEqual(8);
        // Every key is namespaced under tcd:/ (LibraryScheme).
        for (const k of keys) {
            expect(k.startsWith('tcd:/')).toBe(true);
        }
    });

    test('every builtins entry has non-empty content', () => {
        const entries = Object.entries(builtins);
        expect(entries.length).toBeGreaterThan(0);
        for (const [key, content] of entries) {
            expect(content.length, `builtin ${key} is empty`).toBeGreaterThan(0);
        }
    });
});

describe('extension smoke — stdlib path resolution', () => {
    test('TypeCStdlibFileSystemProvider stdlibRoot resolves to a real directory', () => {
        // Mirrors the constructor body of TypeCStdlibFileSystemProvider:
        //   path.resolve(extensionPath, '..', 'language', 'stdlib')
        const stdlibRoot = resolve(extensionPath, '..', 'language', 'stdlib');
        expect(existsSync(stdlibRoot)).toBe(true);
    });

    test('stdlib root contains expected core .tc files', () => {
        const stdlibRoot = resolve(extensionPath, '..', 'language', 'stdlib');
        const entries = readdirSync(stdlibRoot);
        // Native string methods are builtins; text.tc contains StringBuilder.
        for (const file of ['io.tc', 'core.tc', 'text.tc']) {
            expect(entries).toContain(file);
            const filePath = resolve(stdlibRoot, file);
            expect(statSync(filePath).isFile()).toBe(true);
            expect(readFileSync(filePath, 'utf-8').trim().length).toBeGreaterThan(0);
        }
    });
});
