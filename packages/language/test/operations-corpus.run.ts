import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { typecRoot } from './corpus-parity.js';
import { canLower, lowerDocument, verify } from '../src/operations/index.js';
import { analyse } from '../src/operations/analysis/index.js';

/** The folders of the compiler's repository lowered by default; `LOWERING_CORPUS` takes a list of folders. */
const folders = process.env.LOWERING_CORPUS?.split(path.delimiter) ??
    ['project/tests/checker', 'project/tests/an', 'project/tests/e2e', 'project/stdlib', 'project/benchmarks'].map(f => path.join(typecRoot(), f));

function programs(folder: string): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            if (statSync(full).isDirectory()) walk(full);
            else if (name.endsWith('.tc')) found.push(full);
        }
    };
    if (existsSync(folder)) walk(folder);
    return found;
}

interface Totals { files: number; thrown: number; clean: number; otherUnhandled: number; otherFaults: number; bodies: number; own: number; ops: number; unhandled: number; faults: number; typeFaults: number; ms: number[]; judged: number; diags: number; anThrown: number; an: number[] }

/**
 * Lowers every `.tc` file of the corpus folders alone and prints, per folder: the files, how many
 * of them the lowering accepts (`canLower`), the bodies (all, and those of the file itself), the
 * operations, the unhandled forms and the verifier's faults (in accepted files, and apart in the
 * others), the nodes the type provider could not type, and the time spent lowering a file
 * (median and slowest). `LOWERING_OUT` also writes each
 * unhandled form and fault. The run is not part of `npm test`.
 */
test('lowering of the compiler corpus', async () => {
    const setup = setupLanguageServices();
    const lines: string[] = [];
    const details: string[] = [];
    let slowest = { file: '', ms: 0 }, slowestAn = { file: '', ms: 0 };
    for (const folder of folders) {
        const t: Totals = { files: 0, thrown: 0, clean: 0, otherUnhandled: 0, otherFaults: 0, bodies: 0, own: 0, ops: 0, unhandled: 0, faults: 0, typeFaults: 0, ms: [], judged: 0, diags: 0, anThrown: 0, an: [] };
        for (const file of programs(folder)) {
            const source = readFileSync(file, 'utf8');
            await new Promise(resolve => setImmediate(resolve));
            await clearFileDocuments(setup.services.TypeC);
            const document = await setup.parse(source, { documentUri: URI.file(file).toString() });
            await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
            const clean = canLower(document);
            const name = path.relative(typecRoot(), file);
            const started = performance.now();
            let lowered;
            try {
                lowered = lowerDocument(setup.services.TypeC, document);
            } catch (e) {
                t.files++; t.thrown++;
                details.push(`${name}: the lowering threw: ${(e as Error).message}`);
                continue;
            }
            const ms = performance.now() - started;
            const faults = verify(lowered);
            t.files++; if (clean) t.clean++;
            t.bodies += lowered.bodies.length;
            t.own += lowered.bodies.filter(b => b.path === document.uri.fsPath).length;
            t.ops += lowered.nops; t.typeFaults += lowered.typeFaults.length;
            if (clean) { t.unhandled += lowered.unhandled; t.faults += faults.length; }
            else { t.otherUnhandled += lowered.unhandled; t.otherFaults += faults.length; }
            t.ms.push(ms);
            if (ms > slowest.ms) slowest = { file: name, ms };
            if (clean && !lowered.unhandled) {
                const from = performance.now();
                try {
                    const an = analyse(lowered);
                    t.judged++; t.diags += an.diags.length;
                } catch (e) {
                    t.anThrown++;
                    details.push(`${name}: the analysis threw: ${e instanceof Error ? e.message : String(e)}`);
                }
                const anMs = performance.now() - from;
                t.an.push(anMs);
                if (anMs > slowestAn.ms) slowestAn = { file: name, ms: anMs };
            }
            for (const r of [...lowered.reports, ...faults]) details.push(`${name}${clean ? '' : ' (server errors)'}: ${r}`);
            for (const r of lowered.typeFaults) details.push(`${name}: type fault ${r}`);
        }
        const sorted = [...t.ms].sort((a, b) => a - b);
        const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
        const an = [...t.an].sort((a, b) => a - b);
        lines.push(`${path.relative(typecRoot(), folder)}: ${t.files} files (${t.clean} the lowering accepts), ${t.bodies} bodies ` +
            `(${t.own} of the files themselves), ${t.ops} operations, ${t.unhandled} unhandled, ${t.faults} faults ` +
            `(in files with other errors: ${t.otherUnhandled} unhandled, ${t.otherFaults} faults), ` +
            `${t.typeFaults} type faults, ${t.thrown} thrown, lowering median ${median.toFixed(2)} ms, slowest ${(sorted.at(-1) ?? 0).toFixed(1)} ms; ` +
            `analysis: ${t.judged} judged, ${t.diags} diagnostics, ${t.anThrown} thrown, median ${(an[Math.floor(an.length / 2)] ?? 0).toFixed(2)} ms, ` +
            `slowest ${(an.at(-1) ?? 0).toFixed(1)} ms`);
    }
    lines.push(`slowest file: ${slowest.file} ${slowest.ms.toFixed(1)} ms; slowest analysis: ${slowestAn.file} ${slowestAn.ms.toFixed(1)} ms`);
    console.log(lines.join('\n'));
    if (process.env.LOWERING_OUT) writeFileSync(process.env.LOWERING_OUT, [...lines, '', ...details].join('\n') + '\n');
    expect(lines.length).toBeGreaterThan(1);
});
