import { build } from 'esbuild';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { compilerRules, lspRules } from './corpus-parity.js';
import {
    collectPrograms, compareProgram, compilerBinary, corpusFileName, compilerSide, compilerCheck, findingRule, projectRoot, stdlibRoot, timeSummary,
    type CompareVerdict, type LineFinding, type Program, type ServerResult
} from './corpus-compare.js';
import { SERVER_STACK_MB } from '../src/parser/tc-parser.js';

/**
 * Compares the server with `typec --check` on every program of the compiler's corpus (see
 * `corpus-compare.ts`), line by line, for errors and warnings. Both read the compiler's
 * standard library. The server runs in worker threads with the language server's stack.
 * `COMPARE_FOLDERS` picks the corpus folders, `COMPARE_ONLY` keeps the programs whose name
 * holds the text, `COMPARE_WORKERS` sets the number of workers, `COMPARE_OUT` writes the
 * findings, the programs the server failed on, and the times as JSON. Not part of `npm test`.
 *
 * A difference counts on the compiler's side when the spec decides against the compiler
 * (`compilerSide`).
 */
const here = path.dirname(fileURLToPath(import.meta.url));

async function bundleWorker(): Promise<string> {
    const outfile = path.join(mkdtempSync(path.join(tmpdir(), 'tc-corpus-compare-')), 'worker.mjs');
    await build({
        entryPoints: [path.join(here, 'corpus-compare.worker.ts')],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node20',
        banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
        define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.resolve(here, '../src/workspace/tc-workspace-manager.ts')).href) },
        logLevel: 'silent',
    });
    return outfile;
}

/** Check every program with the server on `count` workers; the results in the order of the programs. */
async function serverCheck(script: string, programs: Program[], count: number): Promise<ServerResult[]> {
    const results = new Map<string, ServerResult>();
    let next = 0;
    const runWorker = () => new Promise<void>((done, fail) => {
        const worker = new Worker(script, { resourceLimits: { stackSizeMb: SERVER_STACK_MB } });
        let current: Program | undefined;
        let slow: NodeJS.Timeout | undefined;
        const send = () => {
            current = next < programs.length ? programs[next++] : undefined;
            if (current) {
                const name = current.name;
                slow = setTimeout(() => process.stderr.write(`still checking ${name} after 60 s\n`), 60_000);
                worker.postMessage({ program: current });
            } else {
                void worker.terminate().then(() => done());
            }
        };
        worker.on('message', (result: ServerResult) => {
            clearTimeout(slow);
            results.set(result.program, result);
            if (results.size % 1000 === 0) process.stderr.write(`checked ${results.size} of ${programs.length} programs\n`);
            send();
        });
        worker.once('error', fail);
        worker.once('exit', code => {
            if (current) results.set(current.name, { program: current.name, files: [], diagnostics: [], ms: 0, failure: `worker exited with ${code}` });
            done();
        });
        send();
    });
    await Promise.all(Array.from({ length: Math.min(count, programs.length) }, runWorker));
    return programs.map(p => results.get(p.name) ?? { program: p.name, files: [], diagnostics: [], ms: 0, failure: 'not checked' });
}

const verdicts: CompareVerdict[] = ['same', 'different', 'missing', 'extra'];

function countLine(findings: LineFinding[]): string {
    return (['error', 'warning'] as const).map(severity =>
        `${severity}s ${verdicts.map(v => `${v} ${findings.filter(f => f.severity === severity && f.verdict === v).length}`).join(', ')}`
    ).join(' | ');
}

function table(title: string, groups: Map<string, LineFinding[]>, limit: number): string[] {
    const rows = [...groups].map(([key, list]) => ({ key, list, off: list.filter(f => f.verdict !== 'same').length }))
        .filter(r => r.off > 0).sort((a, b) => b.off - a.off || a.key.localeCompare(b.key));
    return [title, ...rows.slice(0, limit).map(r => `  ${r.key}: ${r.off} off — ${countLine(r.list)}`),
        ...(rows.length > limit ? [`  … ${rows.length - limit} more`] : [])];
}

function groupBy(findings: LineFinding[], key: (f: LineFinding) => string): Map<string, LineFinding[]> {
    const groups = new Map<string, LineFinding[]>();
    for (const f of findings) groups.set(key(f), [...(groups.get(key(f)) ?? []), f]);
    return groups;
}

test.skipIf(!existsSync(compilerBinary()))('server and compiler on the whole corpus', async () => {
    process.env.TYPEC_STDLIB = stdlibRoot();
    const root = projectRoot();
    const only = process.env.COMPARE_ONLY;
    const programs = collectPrograms().filter(p => !only || p.name.includes(only));
    const workers = Number(process.env.COMPARE_WORKERS) || Math.max(1, availableParallelism() - 2);
    const started = performance.now();
    const compiler = await compilerCheck(programs, workers);
    const compilerSeconds = (performance.now() - started) / 1000;
    const script = await bundleWorker();
    const results = await serverCheck(script, programs, workers);
    const seconds = (performance.now() - started) / 1000;

    const rules = compilerRules();
    const serverRules = lspRules(new Set([...rules.values()].flat()));
    const texts = new Map<string, string>();
    const fileText = (file: string) => {
        if (!texts.has(file)) {
            const full = file.startsWith('stdlib/') ? path.join(stdlibRoot(), file.slice('stdlib/'.length)) : path.join(root, file);
            texts.set(file, existsSync(full) ? readFileSync(full, 'utf8') : '');
        }
        return texts.get(file)!;
    };
    const lines = new Map<string, string[]>();
    const sourceLine = (file: string, line: number) => {
        if (!lines.has(file)) lines.set(file, fileText(file).split('\n'));
        return (lines.get(file)![line - 1] ?? '').trim();
    };
    const entries = new Set(programs.map(p => corpusFileName(p.entry)));
    const findings = programs.flatMap((program, k) => compareProgram(program, compiler.get(program.name) ?? [], results[k], rules, serverRules, sourceLine, entries));
    const failures = results.filter(r => r.failure).map(r => ({ program: r.program, failure: r.failure! }));
    const times = timeSummary(results.filter(r => !r.failure));
    const sides = new Map<LineFinding, string>();
    for (const f of findings) {
        const reason = compilerSide(f, fileText);
        if (reason) sides.set(f, reason);
    }
    const compilerSideFindings = findings.filter(f => sides.has(f));
    const serverFindings = findings.filter(f => !sides.has(f));
    const off = serverFindings.filter(f => f.verdict !== 'same');
    const sideReasons = new Map<string, number>();
    compilerSideFindings.forEach(f => sideReasons.set(sides.get(f)!, (sideReasons.get(sides.get(f)!) ?? 0) + 1));

    console.log([
        `corpus: ${root} (${programs.length} programs, ${workers} workers)`,
        `total: ${countLine(serverFindings)}`,
        `compiler side (the spec decides against the compiler): ${compilerSideFindings.length}`,
        ...[...sideReasons].map(([reason, n]) => `  ${n}: ${reason}`),
        `server failed on: ${failures.length} programs`,
        ...table('by folder:', groupBy(serverFindings, f => f.folder), 50),
        ...table('by rule:', groupBy(serverFindings, f => `${findingRule(f)} (${f.severity})`), 40),
        ...table('by file:', groupBy(serverFindings, f => f.file), 20),
        `time: ${seconds.toFixed(1)} s in all (compiler ${compilerSeconds.toFixed(1)} s); server per program: median ${times.median.toFixed(0)} ms, 90% under ${times.p90.toFixed(0)} ms, 99% under ${times.p99.toFixed(0)} ms, sum ${(times.total / 1000).toFixed(1)} s`,
        'slowest:', ...times.slowest.map(s => `  ${s.program}: ${s.ms} ms`)
    ].join('\n'));
    if (process.env.COMPARE_OUT) {
        const counts = Object.fromEntries(verdicts.map(v => [v, serverFindings.filter(f => f.verdict === v).length]));
        const compilerSideOut = compilerSideFindings.map(f => ({ ...f, spec: sides.get(f) }));
        writeFileSync(process.env.COMPARE_OUT, JSON.stringify({ corpus: root, programs: programs.length, counts, failures, times, findings: off, compilerSide: compilerSideOut }, null, 1));
    }
    expect(programs.length).toBeGreaterThan(0);
});
