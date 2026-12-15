/**
 * Checks a source on a worker thread with the language server's stack (SERVER_STACK_MB), as
 * the editor runs it. The language package is bundled once per test file with esbuild.
 */
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Diagnostic } from 'vscode-languageserver-types';
import { SERVER_STACK_MB } from '../src/parser/tc-parser.js';

const here = fileURLToPath(new URL('.', import.meta.url));

const WORKER_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
import { EmptyFileSystem } from 'langium';
import { parseHelper } from 'langium/test';
import { createTypeCServices } from '../src/index.js';

const services = createTypeCServices(EmptyFileSystem);
await services.shared.workspace.WorkspaceManager.initializeWorkspace([]);
const heapBefore = process.memoryUsage().heapUsed;
const started = performance.now();
const document = await parseHelper(services.TypeC)(workerData, { validation: true });
parentPort.postMessage({
    diagnostics: document.diagnostics ?? [],
    parserErrors: document.parseResult.parserErrors.length,
    seconds: (performance.now() - started) / 1000,
    heapGrowthMb: (process.memoryUsage().heapUsed - heapBefore) / 1e6,
});
`;

export interface ServerStackCheck {
    diagnostics: Diagnostic[];
    parserErrors: number;
    seconds: number;
    heapGrowthMb: number;
}

let bundle: Promise<string> | undefined;

function bundled(): Promise<string> {
    bundle ??= (async () => {
        const outfile = join(mkdtempSync(join(tmpdir(), 'tc-server-stack-')), 'check.mjs');
        await build({
            stdin: { contents: WORKER_SOURCE, resolveDir: here, loader: 'ts' },
            outfile,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
            define: { 'import.meta.url': JSON.stringify(pathToFileURL(resolve(here, '../src/workspace/tc-workspace-manager.ts')).href) },
            logLevel: 'silent',
        });
        return outfile;
    })();
    return bundle;
}

export async function checkOnServerStack(source: string): Promise<ServerStackCheck> {
    const worker = new Worker(await bundled(), { workerData: source, resourceLimits: { stackSizeMb: SERVER_STACK_MB } });
    try {
        return await new Promise<ServerStackCheck>((done, fail) => {
            worker.once('message', done);
            worker.once('error', fail);
            worker.once('exit', code => fail(new Error(`check worker exited with ${code}`)));
        });
    } finally {
        await worker.terminate();
    }
}
