import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { typecRoot, type Severity } from './corpus-parity.js';

/**
 * The comparison of the server with `typec --check` on the compiler's whole corpus: the
 * programs, the compiler's diagnostics, and the verdict for each line.
 */

/** A program: a folder with a `module.json` (its entry and every file it imports), or one `.tc` file and its imports. */
export interface Program {
    /** The path given to `typec --check`, relative to the compiler's project folder. */
    name: string;
    /** The corpus folder it belongs to, for the counts by folder. */
    folder: string;
    kind: 'module' | 'file';
    /** The absolute path of the program: the module folder or the file. */
    path: string;
    /** The absolute path of the file the program starts at. */
    entry: string;
}

/** One diagnostic, its file named relative to the compiler's project folder and its line counted from 1. */
export interface LineDiagnostic {
    file: string;
    line: number;
    severity: Severity;
    code: string;
    message: string;
}

/** What the server reported for one program. */
export interface ServerResult {
    program: string;
    /** The files of the program that the comparison covers: the entry and the files it imports. */
    files: string[];
    diagnostics: LineDiagnostic[];
    ms: number;
    failure?: string;
}

export type CompareVerdict = 'same' | 'different' | 'missing' | 'extra';

export interface LineFinding {
    verdict: CompareVerdict;
    program: string;
    folder: string;
    file: string;
    line: number;
    severity: Severity;
    /** The compiler's diagnostic (all but `extra`). */
    compiler?: { code: string; rules: string[]; message: string };
    /** The server's diagnostics of this severity on the line. */
    server: { code: string; rules: string[]; message: string }[];
    source: string;
}

/** The compiler's project folder. */
export function projectRoot(): string {
    return path.join(typecRoot(), 'project');
}

/** The compiler's standard library folder, which the comparison gives the server too (`TYPEC_STDLIB`). */
export function stdlibRoot(): string {
    return process.env.TYPEC_STDLIB ?? path.join(projectRoot(), 'stdlib');
}

/** The corpus folders compared by default; `COMPARE_FOLDERS` takes a list of folders relative to the project folder. */
export function corpusFolders(): string[] {
    return process.env.COMPARE_FOLDERS?.split(',') ??
        ['tests/e2e', 'tests/layered', 'tests/stress', 'tests/an', 'stdlib', 'benchmarks', 'tests/gc', 'tests/probes', 'tests/checker'];
}

interface Manifest { source?: string; compiler?: { entry?: string } }

/** The entry file of a module folder, as `tc_manifest_entry_path` gives it; undefined when the manifest names none. */
export function moduleEntry(folder: string): string | undefined {
    try {
        const manifest = JSON.parse(readFileSync(path.join(folder, 'module.json'), 'utf8')) as Manifest;
        const entry = manifest.compiler?.entry;
        if (typeof entry !== 'string' || entry.length === 0) return undefined;
        return path.join(folder, typeof manifest.source === 'string' ? manifest.source : '.', entry);
    } catch {
        return undefined;
    }
}

/** The programs of the corpus folders: a folder with a `module.json` is one program, any other `.tc` file is one. */
export function collectPrograms(folders = corpusFolders(), root = projectRoot()): Program[] {
    const programs: Program[] = [];
    for (const folder of folders) {
        const walk = (dir: string) => {
            if (existsSync(path.join(dir, 'module.json'))) {
                const entry = moduleEntry(dir);
                if (entry) programs.push({ name: path.relative(root, dir) || '.', folder, kind: 'module', path: dir, entry });
                return;
            }
            for (const name of readdirSync(dir).sort()) {
                if (name.startsWith('.')) continue;
                const full = path.join(dir, name);
                if (statSync(full).isDirectory()) walk(full);
                else if (name.endsWith('.tc')) programs.push({ name: path.relative(root, full), folder, kind: 'file', path: full, entry: full });
            }
        };
        const start = path.resolve(root, folder);
        if (existsSync(start)) walk(start);
    }
    return programs;
}

/** A path of the compiler's output or a server document, named relative to the project folder; the standard library as `stdlib/…`. */
export function corpusFileName(file: string, root = projectRoot()): string {
    const stdlib = path.resolve(stdlibRoot());
    const resolved = path.resolve(root, file);
    const inStdlib = path.relative(stdlib, resolved);
    if (!inStdlib.startsWith('..') && !path.isAbsolute(inStdlib)) return path.join('stdlib', inStdlib).split(path.sep).join('/');
    return path.relative(root, resolved).split(path.sep).join('/');
}

/**
 * The diagnostics `typec --check` prints: `path:line:col: CODE: message`. The explanation lines
 * are left out: they start with spaces, the ones that name a place in a generic body too
 * (`  in generic body at path:line:col: CODE: …`), which explain the diagnostic above them.
 */
export function parseCompilerOutput(output: string, root = projectRoot()): LineDiagnostic[] {
    const found: LineDiagnostic[] = [];
    for (const text of output.split('\n')) {
        // A report that names a line only has no column (`file:4: TCE01001: …`)
        const match = /^(\S.*?):(\d+):(?:(\d+):)? (TC[EW]\d+): (.*)$/.exec(text);
        if (!match) continue;
        found.push({
            file: corpusFileName(match[1], root), line: Number(match[2]),
            severity: match[4].startsWith('TCW') ? 'warning' : 'error', code: match[4], message: match[5]
        });
    }
    return found;
}

/** The compiler binary: `TYPEC`, else the build in the compiler's project folder. */
export function compilerBinary(): string {
    return process.env.TYPEC ?? path.join(projectRoot(), 'build', 'bin', 'typec');
}

/** Run `typec --check` on every program, `jobs` at a time; the diagnostics by program name. */
export async function compilerCheck(programs: Program[], jobs: number, root = projectRoot()): Promise<Map<string, LineDiagnostic[]>> {
    const result = new Map<string, LineDiagnostic[]>();
    const binary = compilerBinary();
    const env = { ...process.env, TYPEC_STDLIB: stdlibRoot() };
    let next = 0;
    const run = async () => {
        while (next < programs.length) {
            const program = programs[next++];
            const output = await new Promise<string>(done => execFile(binary, ['--check', program.path], { cwd: root, env, maxBuffer: 64 << 20 },
                (_error, stdout, stderr) => done(`${stderr}\n${stdout}`)));
            result.set(program.name, parseCompilerOutput(output, root));
        }
    };
    await Promise.all(Array.from({ length: jobs }, run));
    return result;
}

const severities: Severity[] = ['error', 'warning'];

/**
 * The verdicts of one program, line by line, for errors and warnings apart. Each compiler
 * diagnostic is `same` when the server reports a diagnostic of its rule on its line,
 * `different` when the server reports others there, `missing` when it reports none. Each
 * server diagnostic of a rule the compiler does not report on its line is `extra`, unless the
 * line already counts as `different`.
 */
export function compareProgram(
    program: Program,
    compiler: LineDiagnostic[],
    server: ServerResult,
    compilerRules: Map<string, string[]>,
    serverRules: Map<string, Set<string>>,
    sourceLine: (file: string, line: number) => string,
    otherEntries: ReadonlySet<string> = new Set()
): LineFinding[] {
    const inStdlib = (file: string) => file.startsWith('stdlib/');
    // A file that is the entry of another program is judged in that program's own run, once
    const entry = corpusFileName(program.entry);
    const covered = (file: string) => (file === entry || !otherEntries.has(file))
        && (program.folder === 'stdlib' ? server.files.includes(file) : !inStdlib(file));
    const ownCompiler = compiler.filter(d => covered(d.file));
    const ownServer = server.diagnostics.filter(d => covered(d.file));
    const rulesOfCompiler = (code: string) => compilerRules.get(code) ?? [];
    const rulesOfServer = (code: string) => [...(serverRules.get(code) ?? [])];
    const matches = (compilerCode: string, serverCode: string) =>
        compilerCode === serverCode || rulesOfCompiler(compilerCode).some(rule => rulesOfServer(serverCode).includes(rule));
    const findings: LineFinding[] = [];
    const keys = new Set([...ownCompiler, ...ownServer].map(d => `${d.file}\n${d.line}`));
    for (const key of keys) {
        const [file, lineText] = key.split('\n');
        const line = Number(lineText);
        for (const severity of severities) {
            const fromCompiler = ownCompiler.filter(d => d.file === file && d.line === line && d.severity === severity);
            const fromServer = ownServer.filter(d => d.file === file && d.line === line && d.severity === severity);
            const shown = fromServer.map(d => ({ code: d.code, rules: rulesOfServer(d.code), message: d.message }));
            const base = { program: program.name, folder: program.folder, file, line, severity, server: shown, source: sourceLine(file, line) };
            let different = false;
            for (const d of fromCompiler) {
                const verdict: CompareVerdict = fromServer.some(s => matches(d.code, s.code)) ? 'same' : fromServer.length > 0 ? 'different' : 'missing';
                different ||= verdict === 'different';
                findings.push({ ...base, verdict, compiler: { code: d.code, rules: rulesOfCompiler(d.code), message: d.message } });
            }
            if (different) continue;
            for (const s of fromServer) {
                if (fromCompiler.some(d => matches(d.code, s.code))) continue;
                findings.push({ ...base, verdict: 'extra', server: [{ code: s.code, rules: rulesOfServer(s.code), message: s.message }] });
            }
        }
    }
    return findings;
}

/**
 * The findings where the compiler is the side the spec does not follow, each with the spec
 * section that decides it. The run counts them apart from the server's differences.
 * `fileText` gives the text of a file of the corpus.
 */
export function compilerSide(finding: LineFinding, fileText: (file: string) => string): string | undefined {
    // A result `-> Pair<U, T>` of a generic struct type whose parameters are `<T, U>`: the
    // compiler compares the value with the struct's fields read in the scope of the function,
    // not of the struct, so a value of exactly that type is refused.
    if (finding.verdict === 'missing' && /is not the result type for every instantiation/.test(finding.compiler?.message ?? '')) {
        const result = /->\s*(\w+)<([\w\s,]+)>/.exec(finding.source);
        const declared = result && new RegExp(`\\btype\\s+${result[1]}<([\\w\\s,]+)>`).exec(fileText(finding.file));
        const names = (list: string) => list.split(',').map(n => n.trim());
        if (result && declared && names(result[2]).join() !== names(declared[1]).join() &&
            [...names(result[2])].sort().join() === [...names(declared[1])].sort().join()) {
            return '2.6.5: a generic body is checked with what its type parameters prove; a value of the written result type, the struct\'s type parameters in another order, fits it';
        }
    }
    return undefined;
}

/** The rule a finding is counted under: the compiler's for its diagnostic, the server's for an extra one. */
export function findingRule(finding: LineFinding): string {
    if (finding.compiler) return finding.compiler.rules[0] ?? finding.compiler.code;
    const reported = finding.server[0];
    return reported ? reported.rules[0] ?? reported.code : '(none)';
}

/** The median, the 90th and 99th percentiles and the slowest of the times, in milliseconds. */
export function timeSummary(results: ServerResult[], slowest = 20): { total: number; median: number; p90: number; p99: number; slowest: { program: string; ms: number }[] } {
    const sorted = [...results].sort((a, b) => a.ms - b.ms);
    const at = (fraction: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))].ms : 0;
    return {
        total: results.reduce((sum, r) => sum + r.ms, 0),
        median: at(0.5),
        p90: at(0.9),
        p99: at(0.99),
        slowest: sorted.slice(-slowest).reverse().map(r => ({ program: r.program, ms: Math.round(r.ms) }))
    };
}
