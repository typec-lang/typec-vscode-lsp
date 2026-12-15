/**
 * The analysis over operations, the second part of the analysis of permissions and sharing: it
 * reads the operations of the lowering step and gives the diagnostics of section 2 of the rules,
 * the same as the compiler's (`typec-dev an`). See `../LOWERING.md`, *The analysis*.
 */

import { CstUtils, type LangiumDocument } from 'langium';
import type { Diagnostic } from 'vscode-languageserver-types';
import type * as ast from '../../generated/ast.js';
import type { TypeCServices } from '../../type-c-module.js';
import type { TCWorkspaceManager } from '../../workspace/tc-workspace-manager.js';
import { canLower, lowerAndAnalyse } from '../index.js';
import { RULES, type Diag, type Stats } from './data.js';

export { analyse, Analysis } from './run.js';
export { printDiags, printFacts } from './report.js';
export { Rule, RULES, type Diag, type Stats } from './data.js';

/** A diagnostic of the analysis: its rule by name, the language server's code and the compiler's code for that rule. */
export interface AnalysisDiagnostic {
    path: string;
    /** 1-based, as the compiler gives it. */
    line: number;
    col: number;
    rule: string;
    code: string;
    compilerCode: string;
    message: string;
    /** The rule is a warning (`mutability.indirect-write`); every other rule of the analysis is an error. */
    warning: boolean;
}

export interface DocumentAnalysis {
    /** Whether the document was lowered and judged; when not, `reason` says why and there is no diagnostic. */
    judged: boolean;
    reason?: string;
    diagnostics: AnalysisDiagnostic[];
    stats?: Stats;
}

export function toDiagnostic(d: Diag): AnalysisDiagnostic {
    const r = RULES[d.rule];
    return { path: d.path, line: d.line, col: d.col, rule: r.name, code: r.server, compilerCode: r.compiler, message: d.msg, warning: !!r.warning };
}

/**
 * Lowers a validated document and judges it, as the compiler's `judge` does at the end of a
 * module check: only a document with no other error is judged (answer 16.59), and a form the
 * lowering has no row for stops the analysis. `diagnostics` are the document's own (by default
 * those it holds).
 */
export function analyseDocument(services: TypeCServices, document: LangiumDocument, diagnostics?: readonly Diagnostic[]): DocumentAnalysis {
    if (!canLower(document, diagnostics)) return { judged: false, reason: 'the document has an error outside the rules of this analysis', diagnostics: [] };
    const { lowered, analysis } = lowerAndAnalyse(services, document);
    if (!analysis) return { judged: false, reason: `the lowering has no rule for ${lowered.unhandled} form(s) of this program`, diagnostics: [] };
    return { judged: true, diagnostics: analysis.diags.map(toDiagnostic), stats: analysis.stats };
}

/** The own diagnostics of a document: those of every check but this analysis. */
export type OwnDiagnostics = (document: LangiumDocument) => Promise<readonly Diagnostic[]>;

/**
 * The analysis for the editor: one run per document version, after the document's other checks.
 * Each change of the workspace starts a new generation, since another document may change what
 * this one reaches.
 *
 * The analysis judges a whole checked module (Appendix A, answer 16.59): its diagnostics are
 * given only for a module with no other error. A module is a program: a document that no other
 * document of the workspace imports, and every document it reaches through its imports. A
 * document is judged when one program that holds it has no error outside the judged rules
 * (`canLower`); a document that no such root reaches (an import cycle) is its own root. The
 * standard library is taken as free of errors for the programs of the workspace.
 */
export class EditorAnalysis {
    private generation = 0;
    private listening = false;
    private readonly cache = new WeakMap<LangiumDocument, { version: number; generation: number; diagnostics: Diagnostic[] }>();
    /** The documents each document imports, by scheme, for one generation. */
    private graph: { generation: number; scheme: string; imports: Map<LangiumDocument, LangiumDocument[]> } | undefined;

    constructor(private readonly services: TypeCServices) {}

    /** The current generation: it changes with every update of the workspace. */
    get currentGeneration(): number {
        if (!this.listening) {
            this.listening = true;
            this.services.shared.workspace.DocumentBuilder.onUpdate(() => { this.generation++; });
        }
        return this.generation;
    }

    /**
     * The diagnostics of the analysis in `document`, given the document's own `diagnostics` and
     * the own diagnostics of the other documents (`ownOf`). As in the compiler, a diagnostic of a
     * rule the document already reports on that line is left out. A fault of the analysis gives no
     * diagnostic: the editor keeps working.
     */
    async diagnostics(document: LangiumDocument, diagnostics: readonly Diagnostic[], ownOf: OwnDiagnostics): Promise<Diagnostic[]> {
        const generation = this.currentGeneration;
        const known = this.cache.get(document);
        if (known && known.version === document.textDocument.version && known.generation === generation) return known.diagnostics;
        let found: Diagnostic[] = [];
        try {
            if (canLower(document, diagnostics) && await this.inCleanProgram(document, ownOf)) found = this.judge(document, diagnostics);
        } catch (error) {
            console.error(`The analysis of permissions and sharing failed on ${document.uri.toString()}:`, error);
        }
        this.cache.set(document, { version: document.textDocument.version, generation, diagnostics: found });
        return found;
    }

    /** Whether a program that holds `document` has no error outside the judged rules in its other documents. */
    private async inCleanProgram(document: LangiumDocument, ownOf: OwnDiagnostics): Promise<boolean> {
        for (const program of this.programsOf(document)) {
            let clean = true;
            for (const other of program) {
                if (other !== document && !canLower(other, await ownOf(other))) {
                    clean = false;
                    break;
                }
            }
            if (clean) return true;
        }
        return false;
    }

    /** The programs that hold `document`: each root that reaches it, with every document that root reaches. */
    private programsOf(document: LangiumDocument): LangiumDocument[][] {
        const imports = this.importsFor(document.uri.scheme);
        const imported = new Set([...imports.values()].flat());
        const roots = [...imports.keys()].filter(d => !imported.has(d));
        const programs = roots.map(root => this.reach(root, imports)).filter(program => program.includes(document));
        return programs.length > 0 ? programs : [this.reach(document, imports)];
    }

    private reach(root: LangiumDocument, imports: Map<LangiumDocument, LangiumDocument[]>): LangiumDocument[] {
        const seen = new Set([root]);
        const queue = [root];
        while (queue.length > 0) {
            for (const next of imports.get(queue.shift()!) ?? []) {
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
            }
        }
        return [...seen];
    }

    /** The documents of one scheme and, for each, the documents of that scheme it imports. */
    private importsFor(scheme: string): Map<LangiumDocument, LangiumDocument[]> {
        const generation = this.currentGeneration;
        if (this.graph?.generation === generation && this.graph.scheme === scheme) return this.graph.imports;
        const documents = this.services.shared.workspace.LangiumDocuments;
        const manager = this.services.shared.workspace.WorkspaceManager as TCWorkspaceManager;
        const imports = new Map<LangiumDocument, LangiumDocument[]>();
        for (const document of documents.all) {
            if (document.uri.scheme !== scheme) continue;
            const targets: LangiumDocument[] = [];
            for (const node of (document.parseResult.value as ast.Module).imports ?? []) {
                const resolution = manager.resolveModule(node.sourcePackage?.segments ?? [], document.uri);
                const uri = resolution.kind === 'ok' || resolution.kind === 'undeclared' ? resolution.uri : undefined;
                const target = uri && uri.scheme === scheme ? documents.getDocument(uri) : undefined;
                if (target && target !== document) targets.push(target);
            }
            imports.set(document, targets);
        }
        this.graph = { generation, scheme, imports };
        return imports;
    }

    private judge(document: LangiumDocument, diagnostics: readonly Diagnostic[]): Diagnostic[] {
        const result = analyseDocument(this.services, document, diagnostics);
        const path = document.uri.fsPath;
        const reported = new Set(diagnostics.map(d => `${d.range.start.line}:${d.code}`));
        const out: Diagnostic[] = [];
        for (const d of result.diagnostics) {
            if (d.path !== path || reported.has(`${d.line - 1}:${d.code}`)) continue;
            out.push({
                severity: d.warning ? 2 : 1,
                range: this.rangeAt(document, d.line - 1, d.col - 1),
                message: d.message,
                code: d.code,
                source: 'type-c',
                data: { analysis: true, rule: d.rule }
            });
        }
        return out;
    }

    /** The token that starts at a position, or the position alone when there is none. */
    private rangeAt(document: LangiumDocument, line: number, character: number): Diagnostic['range'] {
        const start = { line, character };
        const root = document.parseResult.value.$cstNode;
        const leaf = root && CstUtils.findLeafNodeAtOffset(root, document.textDocument.offsetAt(start));
        return leaf && leaf.range.start.line === line ? { start, end: leaf.range.end } : { start, end: start };
    }
}
