import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { annotationTarget, corpusImports, parseAnnotations } from './corpus-parity.js';
import { canLower, JUDGED, lowerAndAnalyse } from '../src/operations/index.js';
import { RULES } from '../src/operations/analysis/index.js';

/**
 * The shared tests of the analysis over operations: every program of the compiler's `tests/an`
 * folder (with `races/`), and every permission and sharing test of `tests/checker`, judged by the
 * language server's analysis and compared with the file's annotations, as `typec-dev an-test`
 * reads them. The compiler's repository is read beside this workspace (`../typec`) or from
 * `TYPEC_ROOT`; without it the test is skipped. When the compiler's `typec-dev` is built
 * (`project/build/bin/typec-dev`, or `TYPEC_DEV`), each file is also compared with what the
 * compiler's analysis gives, rule, line, column and text. `AN_ONLY` keeps the files whose path
 * holds its text; `AN_OUT` writes every difference to a file; `AN_TRACE` writes the name of each file before its analysis. See `src/operations/LOWERING.md`, *The analysis*.
 */
const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const root = process.env.TYPEC_ROOT ?? path.resolve(workspace, '..', 'typec');
const anFolder = path.join(root, 'project', 'tests', 'an');
const checkerFolder = path.join(root, 'project', 'tests', 'checker');
const devTool = process.env.TYPEC_DEV ?? path.join(root, 'project', 'build', 'bin', 'typec-dev');

/** The compiler's codes of the rules this analysis gives. */
const CODES = new Set(Object.values(RULES).map(r => r.compiler));
const WARNINGS = new Set(Object.values(RULES).filter(r => r.warning).map(r => r.compiler));

/** Programs whose analysis differs from the annotations, each with its reason. A program that starts to match fails the test until it leaves this list. */
const knownDifferences: Record<string, string> = {};

interface Found { line: number; col: number; code: string; msg: string }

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

/** The checker's tests of permissions and sharing: by name, or by an annotation of a rule of this analysis. */
function checkerPrograms(): string[] {
    return programs(checkerFolder).filter(file => {
        const name = path.basename(file);
        if (/^(permissions-|sharing-)/.test(name) || name.endsWith('-permissions.tc')) return true;
        return parseAnnotations(readFileSync(file, 'utf8')).some(a => a.kind === 'error' && CODES.has(a.code));
    });
}

/** What the compiler's analysis gives for one file, or undefined when `typec-dev` is not there or does not judge it. */
function compilerFinds(file: string): Found[] | undefined {
    if (!existsSync(devTool)) return undefined;
    let text: string;
    try {
        text = execFileSync(devTool, ['an', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        return undefined;
    }
    const out: Found[] = [];
    for (const line of text.split('\n')) {
        const m = /^(.*):(\d+):(\d+): (TC[EW]\d+): (.*)$/.exec(line);
        if (m && path.resolve(m[1]) === path.resolve(file)) out.push({ line: Number(m[2]), col: Number(m[3]), code: m[4], msg: m[5] });
    }
    return out;
}

const text = (f: Found) => `${f.line}:${f.col}: ${f.code}: ${f.msg}`;

test.skipIf(!existsSync(anFolder))('every shared analysis test gives the diagnostics of its annotations', async () => {
    const setup = setupLanguageServices();
    const only = process.env.AN_ONLY;
    const files = [...programs(anFolder).map(f => ({ file: f, all: true })), ...checkerPrograms().map(f => ({ file: f, all: false }))]
        .filter(f => !only || f.file.includes(only));
    const report: string[] = [], skipped: string[] = [], apart: string[] = [], serverOnly: string[] = [], differs: string[] = [], matches: string[] = [];
    const times: { file: string; ms: number }[] = [];
    let judged = 0, both = 0, clean = 0, annotations = 0, matched = 0, unexpected = 0, typeRules = 0, same = 0, compared = 0;
    for (const { file, all } of files) {
        const name = path.relative(path.join(root, 'project', 'tests'), file);
        const imports = corpusImports(readFileSync(file, 'utf8'), path.dirname(file), path.dirname(file));
        if (imports.length) { apart.push(`${name}: a program of several files (imports ${imports.join(', ')}); the test builds one document`); continue; }
        if (process.env.AN_TRACE) appendFileSync(process.env.AN_TRACE, `build ${name}\n`);
        const source = readFileSync(file, 'utf8');
        await new Promise(resolve => setImmediate(resolve));
        await clearFileDocuments(setup.services.TypeC);
        const document = await setup.parse(source, { documentUri: URI.file(file).toString() });
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        const reference = compilerFinds(file);
        if (!canLower(document)) {
            const first = (document.diagnostics ?? []).find(d => d.severity === 1 && !JUDGED.has(String(d.code)));
            const why = document.parseResult.parserErrors.length ? `parse error: ${document.parseResult.parserErrors[0].message.split('\n')[0]}`
                : `server error ${first?.code} at line ${(first?.range.start.line ?? -1) + 1}: ${first?.message.split('\n')[0]}`;
            if (reference === undefined && existsSync(devTool)) both++;
            else skipped.push(`${name}: ${why}`);
            continue;
        }
        if (process.env.AN_TRACE) appendFileSync(process.env.AN_TRACE, `${name}\n`);
        const started = performance.now();
        const { lowered, analysis: an } = lowerAndAnalyse(setup.services.TypeC, document);
        if (!an) { skipped.push(`${name}: the lowering has no rule for ${lowered.reports.join('; ')}`); continue; }
        times.push({ file: name, ms: performance.now() - started });
        judged++;
        const found: Found[] = an.diags.filter(d => path.resolve(d.path) === path.resolve(file))
            .map(d => ({ line: d.line, col: d.col, code: RULES[d.rule].compiler, msg: d.msg }));
        const problems: string[] = [];
        // an error, or a warning of a rule this analysis gives (`mutability.indirect-write`)
        const errors = parseAnnotations(source).filter(a => a.kind === 'error' || (a.kind === 'warning' && CODES.has(a.code)));
        const claimed = new Set(errors.map(a => annotationTarget(source, a.line)));
        for (const a of errors) {
            const code = /^TC[EW]/.test(a.code) ? a.code : undefined;
            if (!all && (!code || !CODES.has(code))) continue;
            const target = annotationTarget(source, a.line);
            const hit = (list: Found[]) => list.some(f => f.line === target && (!code || f.code === code));
            if (!all && reference && !hit(reference) && !hit(found)) { typeRules++; continue; }
            annotations++;
            if (hit(found)) matched++;
            else problems.push(`missing ${code ?? '(any error)'} at line ${target}${reference && hit(reference) ? ' (the compiler gives it)' : ''}`);
        }
        for (const f of found) {
            // as the compiler's harness: every error must be claimed; a warning may stand unclaimed
            if (claimed.has(f.line) || WARNINGS.has(f.code)) continue;
            unexpected++;
            problems.push(`unexpected ${text(f)}`);
        }
        if (!reference && existsSync(devTool)) serverOnly.push(name);
        if (reference) {
            compared++;
            const a = found.map(text).sort(), b = reference.map(text).sort();
            if (a.join('\n') === b.join('\n')) same++;
            else {
                for (const t of a) if (!b.includes(t)) problems.push(`server only: ${t}`);
                for (const t of b) if (!a.includes(t)) problems.push(`compiler only: ${t}`);
            }
        }
        if (!problems.length) clean++;
        if (problems.length && knownDifferences[name]) report.push(`${name}: ${knownDifferences[name]}\n  ${problems.join('\n  ')}`);
        else if (problems.length) differs.push(`${name}\n  ${problems.join('\n  ')}`);
        else if (knownDifferences[name]) matches.push(name);
    }
    const sorted = times.map(t => t.ms).sort((x, y) => x - y);
    const slowest = times.reduce((m, t) => (t.ms > m.ms ? t : m), { file: '', ms: 0 });
    const lines = [
        `analysis shared tests: ${files.length} programs, ${judged} judged, ${clean} with no difference; not judged: ${both} by neither ` +
        `(an error outside these rules in the compiler too), ${skipped.length} by the server only, ` +
        `${apart.length} set apart (several files)`,
        `annotations of the analysis: ${matched} of ${annotations} matched, ${unexpected} unexpected diagnostics` +
        (typeRules ? `; ${typeRules} checker annotations left to the type rules (the compiler's analysis does not give them either)` : ''),
        reference(compared, same) + (serverOnly.length ? `; judged by the server only: ${serverOnly.join(', ')}` : ''),
        `time of the lowering and the analysis per file: median ${(sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)} ms, slowest ${slowest.ms.toFixed(1)} ms (${slowest.file})`
    ];
    console.log(lines.join('\n'));
    if (process.env.AN_OUT) writeFileSync(process.env.AN_OUT, [...lines, '', '# differences', ...differs, '', '# known differences', ...report, '', '# judged by the compiler, not by the server', ...skipped, '', '# set apart', ...apart].join('\n') + '\n');
    expect(files.length).toBeGreaterThan(0);
    expect(differs, differs.join('\n')).toEqual([]);
    expect(matches, 'these programs now match: remove them from knownDifferences').toEqual([]);
}, 3600000);

function reference(compared: number, same: number): string {
    return compared ? `the compiler's analysis (typec-dev an): ${same} of ${compared} judged files give the same diagnostics, rule, line, column and text`
        : 'the compiler\'s typec-dev is not built: no comparison with its analysis';
}
