import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Diagnostic } from 'vscode-languageserver-types';

export type Severity = 'error' | 'warning';
export type Verdict = 'same' | 'missing' | 'different' | 'extra';

export interface Annotation {
    kind: 'error' | 'warning' | 'noerror' | 'type';
    line: number;
    code: string;
}

export interface Reported {
    code: string;
    rules: string[];
    severity: Severity;
    message: string;
}

export interface Finding {
    verdict: Verdict;
    file: string;
    line: number;
    /** `type` for a `@Type` probe: `expected` is the type it states, `reported` holds the server's type. */
    severity: Severity | 'type';
    expected?: string;
    expectedRule?: string;
    reported: Reported[];
    near?: number;
    source: string;
}

export interface Skip {
    file: string;
    line?: number;
    reason: string;
}

export interface ParityReport {
    corpus: string;
    files: number;
    findings: Finding[];
    skipped: Skip[];
}

export function typecRoot(): string {
    return process.env.TYPEC_ROOT ?? path.join(homedir(), 'code', 'typec');
}

export function corpusDir(): string {
    return process.env.PARITY_CORPUS ?? path.join(typecRoot(), 'project', 'tests', 'checker');
}

export function parseAnnotations(source: string): Annotation[] {
    const result: Annotation[] = [];
    const lines = source.split('\n');
    lines.forEach((text, index) => {
        for (let k = 0; k + 1 < text.length; k++) {
            if (text[k] !== '@') continue;
            const rest = text.slice(k + 1);
            const code = (head: string) => rest[head.length] === '(' ? rest.slice(head.length + 1).split(')')[0].slice(0, 15) : '';
            let found: Annotation | undefined;
            if (rest.startsWith('NoError')) found = { kind: 'noerror', line: index + 1, code: '' };
            else if (rest.startsWith('Error')) found = { kind: 'error', line: index + 1, code: code('Error') };
            else if (rest.startsWith('Warn')) found = { kind: 'warning', line: index + 1, code: code('Warn') };
            else if (rest.startsWith('Info')) found = { kind: 'warning', line: index + 1, code: code('Info') };
            else if (rest.startsWith('Type')) found = { kind: 'type', line: index + 1, code: '' };
            if (!found) continue;
            result.push(found);
            break;
        }
    });
    return result;
}

export function isDiagnosticCode(code: string): boolean {
    return /^TC[EW]/.test(code);
}

export function annotationTarget(source: string, line: number): number {
    const lines = source.split('\n');
    const quiet = (n: number) => {
        const text = (lines[n - 1] ?? '').trimStart();
        return text.length === 0 || text.startsWith('//');
    };
    if (!quiet(line)) return line;
    let target = line + 1;
    while (target <= lines.length && quiet(target)) target++;
    return target;
}

/** The rule names a compiler code stands for: one from its table row, or the names below when the row has none. */
export function compilerRules(tablePath = path.join(typecRoot(), 'project', 'src', 'compiler', 'tc_diag_table.h')): Map<string, string[]> {
    const rules = new Map<string, string[]>(Object.entries(unnamedCompilerRules));
    for (const match of readFileSync(tablePath, 'utf8').matchAll(/X\(\s*\w+\s*,\s*"(TC[EW]\d+)"\s*,\s*"([^"]*)"/g)) {
        rules.set(match[1], match[2] ? [match[2]] : unnamedCompilerRules[match[1]] ?? []);
    }
    return rules;
}

/**
 * Appendix A rules by compiler code, for a table row without a rule name: the compiler's
 * numbers before it takes the Appendix A numbers, and the Appendix A numbers themselves.
 * One compiler code may check two rules.
 */
export const unnamedCompilerRules: Record<string, string[]> = {
    TCE362: ['channel.not-lightweight'],
    TCE34022: ['channel.not-lightweight'],
    TCE360: ['builder.ineligible-capture'],
    TCE34023: ['builder.ineligible-capture'],
    TCE363: ['builder.unproved-safety', 'builder.outside-reference'],
    TCE34024: ['builder.unproved-safety'],
    TCE34025: ['builder.outside-reference'],
    TCE105: ['impl.unsatisfied-requirement'],
    TCE33029: ['impl.unsatisfied-requirement'],
    TCE107: ['impl.requirement-not-interface'],
    TCE33030: ['impl.requirement-not-interface'],
    TCE103: ['impl.binding-count'],
    TCE33031: ['impl.binding-count'],
    TCE05040: ['class.coroutine-method'],
    TCE33032: ['class.coroutine-method'],
    TCE364: ['syntax.nesting-depth'],
    TCE12007: ['syntax.nesting-depth'],
    TCE31007: ['struct.field-limit'],
    TCE06011: ['generic.parameter-limit'],
    TCE03009: ['type.nullable-void'],
    TCE251: ['expr.this-outside'],
    TCE09062: ['expr.this-outside']
};

export const legacyRules: Record<string, string[]> = {
    TCE001: [],
    TCE006: ['type.mismatch'],
    TCE007: ['type.mismatch'],
    TCE011: ['type.mismatch'],
    TCE012: ['expr.bad-concatenation'],
    TCE020: ['call.argument-count'],
    TCE021: ['type.mismatch'],
    TCE022: ['call.argument-count'],
    TCE023: ['type.mismatch'],
    TCE024: ['generic.argument-count'],
    TCE025: ['function.required-after-default'],
    TCE026: ['function.default-type-mismatch'],
    TCE027: ['function.default-references-local'],
    TCE029: ['function.interface-default'],
    TCE031: ['type.mismatch'],
    TCE032: ['function.missing-return-value'],
    TCE033: ['coroutine.yield-outside'],
    TCE034: ['coroutine.yield-outside'],
    TCE035: ['type.mismatch'],
    TCE036: ['coroutine.missing-yield-value'],
    TCE041: ['type.mismatch'],
    TCE043: ['type.mismatch'],
    TCE045: ['type.mismatch'],
    TCE050: ['type.mismatch'],
    TCE051: ['type.mismatch'],
    TCE060: ['function.duplicate-overload'],
    TCE063: ['function.generic-overload'],
    TCE070: ['member.nullable-receiver'],
    TCE071: ['member.unnecessary-optional'],
    TCE072: ['expr.unnecessary-denull'],
    TCE083: ['function.duplicate-parameter'],
    TCE084: ['decl.duplicate-name'],
    TCE085: ['struct.duplicate-field'],
    TCE086: ['literal.duplicate-field'],
    TCE087: ['literal.spread-override-type'],
    TCE088: ['decl.duplicate-name'],
    TCE089: ['variant.duplicate-constructor'],
    TCE090: ['loop.break-outside'],
    TCE091: ['loop.continue-outside'],
    TCE100: ['new.not-a-class'],
    TCE101: ['new.no-matching-init'],
    TCE106: ['impl.not-an-impl'],
    TCE131: ['call.argument-count'],
    TCE132: ['type.mismatch'],
    TCE133: ['generic.argument-count'],
    TCE140: ['type.argument-count'],
    TCE141: ['type.not-generic'],
    TCE142: ['type.not-a-type'],
    TCE170: ['type.redundant-nullable'],
    TCE190: ['assign.not-a-target'],
    TCE191: ['assign.const'],
    TCE192: ['assign.immutable'],
    TCE195: ['mutability.const-escape'],
    TCE271: ['process.invalid-entry'],
    TCE279: [],
    TCE280: ['process.mut-parameter'],
    TCE290: ['match.not-exhaustive'],
    TCE291: ['match.unreachable-arm'],
    TCE292: ['function.missing-return'],
    TCE293: ['do.missing-return'],
    TCE294: ['class.uninitialized-field'],
    TCE295: ['coroutine.missing-return']
};

export const unrunnable: Record<string, string> = {};

export function lspRules(
    ruleNames: Set<string>,
    errorsPath = new URL('../src/codes/errors.ts', import.meta.url),
    crosswalkPath = new URL('../../../docs/conformance/diagnostic-crosswalk.json', import.meta.url)
): Map<string, Set<string>> {
    const byCode = new Map<string, Set<string>>();
    const names = (text: string) => [...text.matchAll(/[a-z]+\.[a-z0-9]+(?:-[a-z0-9]+)*/g)].map(m => m[0]).filter(name => ruleNames.has(name));
    const add = (code: string, found: string[]) => {
        const rules = byCode.get(code) ?? new Set<string>();
        found.forEach(name => rules.add(name));
        byCode.set(code, rules);
    };
    let comments: string[] = [];
    const warningsPath = new URL('warnings.ts', errorsPath);
    const lines = [errorsPath, warningsPath].flatMap(file => existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []);
    for (const text of lines) {
        const trimmed = text.trim();
        const member = /^\w+\s*=\s*'(TC[EWI]\d+)'\s*,?\s*(?:\/\/(.*))?$/.exec(trimmed);
        if (member) {
            add(member[1], names([...comments, member[2] ?? ''].join(' ')));
            comments = [];
        } else if (trimmed.startsWith('//')) {
            comments.push(trimmed);
        } else {
            comments = [];
        }
    }
    const crosswalk = JSON.parse(readFileSync(crosswalkPath, 'utf8')) as { entries: { legacyValue: string; specCounterpartAndNote?: string }[] };
    for (const entry of crosswalk.entries) {
        add(entry.legacyValue, names(entry.specCounterpartAndNote ?? ''));
    }
    for (const [code, rules] of Object.entries(legacyRules)) {
        byCode.set(code, new Set(rules));
    }
    return byCode;
}

export function collectFixtures(dir = corpusDir()): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir).sort()) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) files.push(...collectFixtures(full));
        else if (entry.endsWith('.tc')) files.push(full);
    }
    return files;
}

/** The imports of a fixture that name another corpus file: in the importing file's folder or in the corpus root (2.1.2). */
export function corpusImports(source: string, root = corpusDir(), folder = root): string[] {
    const found: string[] = [];
    for (const match of source.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) {
        const parts = match[1].split('.');
        const present = [...new Set([folder, root])].some(from => {
            const base = path.join(from, ...parts);
            return existsSync(`${base}.tc`) || existsSync(path.join(base, 'index.tc'));
        });
        if (present) found.push(match[1]);
    }
    return found;
}

function severityOf(diagnostic: Diagnostic): Severity | undefined {
    if (diagnostic.severity === 1) return 'error';
    if (diagnostic.severity === 2 || diagnostic.severity === 3) return 'warning';
    return undefined;
}

export function classify(
    file: string,
    source: string,
    diagnostics: Diagnostic[],
    compiler: Map<string, string[]>,
    lsp: Map<string, Set<string>>
): Finding[] {
    const lines = source.split('\n');
    const reported: (Reported & { line: number })[] = [];
    for (const diagnostic of diagnostics) {
        const severity = severityOf(diagnostic);
        if (!severity) continue;
        const code = diagnostic.code === undefined ? '(none)' : String(diagnostic.code);
        reported.push({ code, rules: [...(lsp.get(code) ?? [])], severity, message: diagnostic.message, line: diagnostic.range.start.line + 1 });
    }
    const findings: Finding[] = [];
    const claimed = new Set<number>();
    const strip = ({ line: _line, ...rest }: Reported & { line: number }): Reported => rest;
    for (const annotation of parseAnnotations(source)) {
        // a `@Type` probe is checked apart (`type-probes.ts`)
        if (annotation.kind === 'type' || annotation.kind === 'noerror') continue;
        const severity: Severity = annotation.kind;
        const target = annotationTarget(source, annotation.line);
        if (severity === 'error') claimed.add(target);
        const code = isDiagnosticCode(annotation.code) ? annotation.code : undefined;
        const rules = code ? compiler.get(code) ?? [] : [];
        const onLine = reported.filter(r => r.line === target && r.severity === severity);
        // the same code, or a code of the same rule (as `corpus-compare` matches them)
        const matches = (r: Reported) => !code || r.code === code || rules.some(rule => r.rules.includes(rule));
        let verdict: Verdict = 'missing';
        if (onLine.some(matches)) verdict = 'same';
        else if (onLine.length > 0) verdict = 'different';
        const finding: Finding = {
            verdict, file, line: target, severity, expected: code ?? '(any)', expectedRule: rules.join(' | ') || undefined,
            reported: onLine.map(strip), source: (lines[target - 1] ?? '').trim()
        };
        if (verdict !== 'same') {
            const near = reported.filter(r => r.severity === severity && r.line !== target && Math.abs(r.line - target) <= 2 && matches(r));
            if (near.length > 0) finding.near = near[0].line;
        }
        findings.push(finding);
    }
    const extraLines = new Map<number, Reported[]>();
    for (const r of reported) {
        if (r.severity !== 'error' || claimed.has(r.line)) continue;
        extraLines.set(r.line, [...(extraLines.get(r.line) ?? []), strip(r)]);
    }
    for (const [line, list] of [...extraLines].sort((a, b) => a[0] - b[0])) {
        findings.push({ verdict: 'extra', file, line, severity: 'error', reported: list, source: (lines[line - 1] ?? '').trim() });
    }
    return findings;
}

export function summarize(report: ParityReport): Record<Verdict, number> {
    const counts: Record<Verdict, number> = { same: 0, missing: 0, different: 0, extra: 0 };
    report.findings.forEach(f => counts[f.verdict]++);
    return counts;
}
