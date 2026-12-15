/**
 * The lowering step of the analysis of permissions and sharing: every body of a program as a
 * flat list of operations, the same as the compiler's (`typec-dev ops`). See `LOWERING.md`.
 */

import type { LangiumDocument } from 'langium';
import type { Diagnostic } from 'vscode-languageserver-types';
import type { TypeCServices } from '../type-c-module.js';
import type { Lowered } from './form.js';
import { Lowerer } from './lower.js';
import { analyse, type Analysis } from './analysis/run.js';
import { printLowered, printTypes } from './print.js';
import { verify } from './verify.js';

export * from './form.js';
export { printBody, printLowered, printTypes } from './print.js';
export { verify } from './verify.js';

/**
 * The server's codes of the rules the analysis of permissions and sharing decides itself
 * (`tc_ops_rule_judged`), by rule name: `mutability.const-write` (`TCE481`),
 * `mutability.const-argument` (`TCE480`), `mutability.const-escape` (`TCE195`, and `TCE152`
 * for a spread), outward flow and freshness, and `sharing.shared-write` (`TCE541`).
 */
export const JUDGED: ReadonlySet<string> = new Set(['TCE481', 'TCE480', 'TCE195', 'TCE152', 'TCE541', 'TCE30019', 'TCE30020']);

/** Whether the analysis gave a diagnostic (`data.analysis`): such a diagnostic never stops the analysis itself. */
export function isAnalysisDiagnostic(d: Diagnostic): boolean {
    return (d.data as { analysis?: boolean } | undefined)?.analysis === true;
}

/**
 * Whether a validated document may be lowered (`tc_ops_can_lower`): no lexer or parser error, and
 * no error outside the judged rules. Any other error leaves nodes the lowering cannot read.
 */
export function canLower(document: LangiumDocument, diagnostics: readonly Diagnostic[] = document.diagnostics ?? []): boolean {
    const r = document.parseResult;
    if (r.lexerErrors.length || r.parserErrors.length) return false;
    return !diagnostics.some(d => d.severity === 1 && !JUDGED.has(String(d.code)) && !isAnalysisDiagnostic(d));
}

/**
 * Lowers a linked and typed document and every declaration of the program it reaches, and judges
 * it (`analyse`) when no form is unhandled. A checked copy of generic code whose own check fails
 * is left out, as the compiler's checker drops it (`INSTANCE_FAILED`): the analysis finds such
 * copies (`Analysis.failed`), and the program is then lowered and judged again without them.
 */
export function lowerAndAnalyse(services: TypeCServices, document: LangiumDocument): { lowered: Lowered; analysis?: Analysis } {
    const first = new Lowerer(services, document);
    const lowered = first.run();
    if (lowered.unhandled) return { lowered };
    const analysis = analyse(lowered);
    if (analysis.failed.size === 0) return { lowered, analysis };
    const again = new Lowerer(services, document, first.failedCopies(analysis.failed)).run();
    return again.unhandled ? { lowered: again } : { lowered: again, analysis: analyse(again) };
}

/**
 * Lowers any document: a document `canLower` accepts as `lowerAndAnalyse` does, without the
 * checked copies whose own check fails; any other as it is.
 */
export function lowerDocument(services: TypeCServices, document: LangiumDocument): Lowered {
    return canLower(document) ? lowerAndAnalyse(services, document).lowered : new Lowerer(services, document).run();
}

/** The text of `typec-dev ops`: the bodies of the document, then its type data when asked. */
export function operationsText(services: TypeCServices, document: LangiumDocument, types = false): { text: string; lowered: Lowered; faults: string[] } {
    const lowered = lowerDocument(services, document);
    const path = document.uri.fsPath;
    const text = printLowered(lowered, path) + (types ? printTypes(lowered, path) : '');
    return { text, lowered, faults: verify(lowered) };
}
