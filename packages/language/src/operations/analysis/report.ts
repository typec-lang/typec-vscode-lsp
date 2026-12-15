/**
 * Diagnostics, the table of field names and the printers, port of the compiler's `tc_an_report.c`.
 */

import { BodyFlag, type Body } from '../form.js';
import {
    CONST, E_OPEN, FACT_GIVES, FACT_STRICT, FACT_UNKNOWN, F_BLOB, F_CORO, F_FN, K_GIVEN, K_GLOBAL, K_INPUT, K_MADE, K_PART, K_REST, K_UNKNOWN,
    LOOSE, NEED_SHARED_WRITE, P_CAPTURE, P_ELEMENT, P_FIELD, P_HELD, P_OWNED, P_PAYLOAD, P_RESULT, RULES, SH_SURE, objOf,
    type ASet, type Diag, type Facts, Rule
} from './data.js';
import type { Analysis } from './run.js';
import type { Walk } from './state.js';

/** The number of a field name in the table of the program. */
export function intern(an: Analysis, s: string): number {
    let id = an.names.get(s);
    if (id === undefined) { id = an.nameList.length; an.names.set(s, id); an.nameList.push(s); }
    return id;
}

/** A diagnostic of the walked body, kept only in its report walk. The compiler's text holds at most 231 bytes. */
export function say(w: Walk, line: number, col: number, rule: Rule, msg: string): void {
    const an = w.an;
    if (w.replay && rule === Rule.CONST_WRITE) w.replay.error = true;
    if (!w.report || !an.judged[w.body]) return;
    an.diags.push({ path: w.b.src, line, col, rule, msg: msg.length > 231 ? msg.slice(0, 231) : msg });
}

/**
 * A check of the walked body that the compiler's checker also makes, from the types: a write
 * through a const value, a const value kept where writes are allowed, a const value for a `mut`
 * parameter. In a checked copy of generic code it fails the copy (`INSTANCE_FAILED`): the copy
 * is left out, and its calls call the generic body (`lowerAndAnalyse`).
 */
export function copyFails(w: Walk): void {
    if (!w.report) return;
    let top = w.body;
    while (w.p.bodies[top].parent >= 0) top = w.p.bodies[top].parent;
    if (w.p.bodies[top].flags & BodyFlag.INSTANCE) w.an.failed.add(top);
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** One diagnostic per place and rule, sorted by file, line, column, rule and text. */
export function reportSort(an: Analysis): void {
    an.diags.sort((a, b) => compare(a.path, b.path) || a.line - b.line || a.col - b.col || a.rule - b.rule || compare(a.msg, b.msg));
    const out: Diag[] = [];
    for (const d of an.diags) {
        const last = out[out.length - 1];
        if (last && last.line === d.line && last.col === d.col && last.rule === d.rule && last.path === d.path) continue;
        out.push(d);
    }
    an.diags = out;
}

/** The text of `typec-dev an <path>`: `file:line:col: CODE: message`, one line each. */
export function printDiags(an: Analysis): string {
    return an.diags.map(d => `${d.path}:${d.line}:${d.col}: ${RULES[d.rule].compiler}: ${d.msg}\n`).join('');
}

function partName(an: Analysis, p: number): string { return an.nameList[p - P_FIELD]; }

function printNode(an: Analysis, b: Body, f: Facts, i: number): string {
    const n = an.fnodes[f.nodes + i];
    switch (n.kind) {
        case K_UNKNOWN: return 'unknown';
        case K_INPUT: { const s = b.slots[n.a]; return s.name ?? `%${n.a}`; }
        case K_PART: {
            const up = printNode(an, b, f, n.a);
            if (n.b === P_ELEMENT) return `${up}[]`;
            if (n.b >= P_FIELD) return `${up}.${partName(an, n.b)}`;
            if (n.b >= P_CAPTURE) return `${up}.capture${n.b - P_CAPTURE}`;
            if (n.b === P_RESULT) return `${up}.result`;
            if (n.b === P_OWNED) return `${up}.owned`;
            return `${up}#${n.b - P_PAYLOAD}`;
        }
        case K_REST: {
            const up = `${printNode(an, b, f, n.a)}.**`;
            if (n.b === P_ELEMENT) return `${up}[]`;
            if (n.b >= P_FIELD) return `${up}.${partName(an, n.b)}`;
            return up;
        }
        case K_GIVEN: return `given@${n.a}.${n.idx}`;
        case K_GLOBAL: return `global ${an.p.globals[n.a].name}`;
        case K_MADE: {
            let t = `made@${n.a}`;
            if (n.idx) t += `.${n.idx}`;
            if ((n.flags & F_FN) && n.fn >= 0) t += `(fn ${an.p.bodies[n.fn].name})`;
            if (n.flags & F_CORO) t += '(coroutine)';
            if (n.flags & F_BLOB) t += '(not known)';
            return t;
        }
    }
    return '?';
}

function printSet(an: Analysis, b: Body, f: Facts, s: ASet): string {
    const out: string[] = [];
    for (let i = 0; i < s.n; i++) {
        const r = an.frefs.at[s.at + i];
        out.push(printNode(an, b, f, objOf(r)) + (r & CONST ? ' const' : '') + (r & LOOSE ? ' (from storage)' : ''));
    }
    return out.join(', ');
}

const NEED_TEXT = ['  needs ', '  needs what is written by ', '  needs while shared the write of ', '  needs while shared the run of '];

/** The text of `typec-dev an <path> facts`: the facts of every body whose file does not start with `skip`. */
export function printFacts(an: Analysis, skip?: string): string {
    let out = '';
    an.p.bodies.forEach((b, i) => {
        const f = an.facts[i];
        if (skip && b.path.startsWith(skip)) return;
        out += `${b.name}${f.flags & FACT_UNKNOWN ? ' runs-unknown' : ''}${f.flags & FACT_STRICT ? ' strict' : ''}${an.judged[i] ? '' : ' not-judged'}\n`;
        if (f.writes.n) out += `  writes ${printSet(an, b, f, f.writes)}\n`;
        for (let k = 0; k < f.nedges; k++) {
            const e = an.fedges[f.edges + k];
            out += `  keeps ${printSet(an, b, f, e.to)} in ${printNode(an, b, f, e.obj)}`;
            if (e.part === P_ELEMENT) out += ' []';
            else if (e.part >= P_FIELD) out += ` .${partName(an, e.part)}`;
            else if (e.part >= P_CAPTURE) out += ` capture ${e.part - P_CAPTURE}`;
            else if (e.part === P_HELD) out += ' (may hold)';
            else out += ` part ${e.part}`;
            out += e.flags & E_OPEN ? '\n' : ' const\n';
        }
        for (let k = 0; k < f.nresults; k++) out += `  returns ${k}: ${printSet(an, b, f, an.fsets[f.results + k])}\n`;
        for (let k = 0; k < f.nruns; k++) {
            const r = an.fruns[f.runs + k];
            out += `${r.owner ? '  runs in the owner ' : '  runs '}${printSet(an, b, f, r.fn)}`;
            for (let a = 0; a < r.nargs; a++) out += ` | arg ${a}: ${printSet(an, b, f, an.fsets[r.args + a])}`;
            out += r.several ? ' (more than once)\n' : '\n';
        }
        for (let k = 0; k < f.nneeds; k++) {
            const n = an.fneeds[f.needs + k];
            out += `${NEED_TEXT[n.kind]}${printNode(an, b, f, n.w)}${n.kind >= NEED_SHARED_WRITE ? ' apart from what is shared: ' : ' apart from '}${printNode(an, b, f, n.p)}\n`;
        }
        if (f.swrites.n) out += `  writes for sharing ${printSet(an, b, f, f.swrites)}\n`;
        if (f.owrites.n) out += `  writes in an owner ${printSet(an, b, f, f.owrites)}\n`;
        if (f.okeeps.n) out += `  keeps in an owner ${printSet(an, b, f, f.okeeps)}\n`;
        for (let k = 0; k < f.nlefts; k++) {
            const l = an.flefts[f.lefts + k];
            out += `  leaves shared ${printSet(an, b, f, l.roots)} (line ${l.line}${l.flags & SH_SURE ? ', on every exit' : ''})\n`;
        }
        if (f.gives.n) out += `  gives to a process ${printSet(an, b, f, f.gives)}\n`;
        if (f.flags & FACT_GIVES) out += '  gives to a process\n';
    });
    return out;
}

