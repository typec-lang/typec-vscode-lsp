import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { URI, type LangiumDocument } from 'langium';
import type { Diagnostic } from 'vscode-languageserver-types';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { decodeUtf8Strict, sourceDecodeFailures } from '../src/workspace/tc-source-encoding.js';
import { classify, collectFixtures, compilerRules, corpusDir, corpusImports, lspRules, summarize, unrunnable, type Finding, type ParityReport } from './corpus-parity.js';
import { ServerChecker } from './corpus-compare-server.js';
import { stdlibRoot } from './corpus-compare.js';
import { checkProbes } from './type-probes.js';
import { checkOnServerStack } from './server-stack.js';
import { ErrorCode } from '../src/codes/errors.js';
import type { TypeCServices } from '../src/type-c-module.js';

/**
 * The compiler's checker corpus, file by file: each `@Error`, `@Warn` and `@Info` line, each
 * error on no annotated line, and each `@Type` probe (`type-probes.ts`), as the compiler's
 * harness reads them (`tc_conform.c`). A file that imports another file of the corpus is
 * checked with its imports loaded, as `corpus-compare` loads a program (`ServerChecker`);
 * only its own diagnostics count.
 */
test('compiler checker corpus parity', async () => {
    const root = corpusDir();
    const compiler = compilerRules();
    const lsp = lspRules(new Set([...compiler.values()].flat()));
    const setup = setupLanguageServices();
    let programs: ServerChecker | undefined;
    const report: ParityReport = { corpus: root, files: 0, findings: [], skipped: [] };
    for (const file of collectFixtures(root)) {
        const name = path.relative(root, file);
        // The file's bytes, decoded as the workspace decodes them: invalid UTF-8 loads as
        // empty text with its failure recorded (B.1); the annotations are read leniently.
        const bytes = readFileSync(file);
        const decoded = decodeUtf8Strict(bytes);
        const uri = URI.file(file);
        const source = decoded ?? new TextDecoder().decode(bytes);
        if (source.trim().length === 0) {
            report.skipped.push({ file: name, reason: 'empty file' });
            continue;
        }
        if (unrunnable[name]) {
            report.skipped.push({ file: name, reason: unrunnable[name] });
            continue;
        }
        let services: TypeCServices;
        let document: LangiumDocument;
        let diagnostics: Diagnostic[];
        if (corpusImports(source, root, path.dirname(file)).length > 0) {
            process.env.TYPEC_STDLIB ??= stdlibRoot();
            programs ??= new ServerChecker();
            await programs.check({ name, folder: 'tests/checker', kind: 'file', path: file, entry: file });
            services = programs.services.TypeC;
            document = programs.services.shared.workspace.LangiumDocuments.getDocument(uri)!;
            diagnostics = document.diagnostics ?? [];
        } else {
            const text = sourceDecodeFailures(setup.services.shared).record(uri, decoded, bytes);
            await clearFileDocuments(setup.services.TypeC);
            services = setup.services.TypeC;
            document = await setup.parse(text, { documentUri: uri.toString() });
            await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
            // A declaration that runs out of Node's default stack is dropped (TCE364): such a file is
            // checked again on the stack the language server runs on (SERVER_STACK_MB).
            const nested = (document.diagnostics ?? []).some(d => d.code === ErrorCode.TC_NESTING_TOO_DEEP);
            diagnostics = nested ? (await checkOnServerStack(text)).diagnostics : document.diagnostics ?? [];
        }
        report.files++;
        report.findings.push(...classify(name, source, diagnostics, compiler, lsp));
        const lines = source.split('\n');
        for (const result of checkProbes(services, document, source)) {
            const finding: Finding = {
                verdict: result.same ? 'same' : result.got === undefined ? 'missing' : 'different',
                file: name, line: result.probe.line + 1, severity: 'type',
                expected: result.probe.name ? `${result.probe.name}: ${result.probe.expected}` : result.probe.expected,
                reported: result.got === undefined ? [] : [{ code: '@Type', rules: [], severity: 'error', message: result.got }],
                source: (lines[result.probe.line] ?? '').trim()
            };
            report.findings.push(finding);
        }
    }
    const counts = summarize(report);
    const probes = report.findings.filter(f => f.severity === 'type');
    const reasons = new Map<string, number>();
    report.skipped.forEach(s => {
        const reason = s.line === undefined && unrunnable[s.file] ? 'LSP cannot check it' : s.reason;
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    });
    console.log([
        `corpus: ${root}`,
        `files checked: ${report.files}`,
        `same code:      ${counts.same}`,
        `LSP missing:    ${counts.missing}`,
        `different code: ${counts.different}`,
        `LSP extra:      ${counts.extra}`,
        `@Type probes:   ${probes.length} (same ${probes.filter(f => f.verdict === 'same').length})`,
        `skipped:        ${report.skipped.length}`,
        ...[...reasons].map(([reason, n]) => `skipped (${reason}): ${n}`)
    ].join('\n'));
    if (process.env.PARITY_OUT) writeFileSync(process.env.PARITY_OUT, JSON.stringify(report, null, 1));
    expect(report.files).toBeGreaterThan(0);
});
