/**
 * The facts of a body, taken from the state at the end of its walk, port of the compiler's
 * `tc_an_facts.c`: the nodes in an order that does not depend on the order they were made in,
 * the edges, results, writes, runs, needs and left records; and the join of earlier facts.
 */

import { freshRoot } from './star.js';
import { SlotKind } from '../form.js';
import {
    CONST, DEPTH, EMPTY, F_BLOB, F_KEEP, FACT_ALIAS, FACT_BREAKS, FACT_GIVES, FACT_HANDS, FACT_MAKES, FACT_READY, FACT_UNKNOWN, K_GIVEN, K_INPUT, K_MADE, K_PART, K_REST,
    K_UNKNOWN, P_HELD, KEPT, DIRECT, LOOSE, MARKS, SH_FROZEN, SH_SURE, SURE, NOPE, aset, mk, objOf,
    type AnObj, type FactEdge, type ASet, type Facts, type Run, E_STORED, E_NONE, F_MANY, OP_LOOP
} from './data.js';
import type { Analysis } from './run.js';
import { EMPTY_REF, anObject, hold, one, rest, seal, transfer, union, type Walk, none, moreOf, moreSet, M_SEVERAL
} from './state.js';
import { room } from './calls.js';
import { needAdd } from './checks.js';
import { shareKeep, shareSure } from './share.js';

export function factNode(an: Analysis, f: Facts, i: number): AnObj { return an.fnodes[f.nodes + i]; }

/** Whether a node of the facts lies below a capture of the body. */
export function factHolds(an: Analysis, f: Facts, body: number, node: number): boolean {
    let n = factNode(an, f, node);
    while (n.kind === K_PART || n.kind === K_REST) n = factNode(an, f, n.a);
    return n.kind === K_INPUT && an.p.bodies[body].slots[n.a].kind === SlotKind.CAPTURE;
}

function keep(w: Walk, obj: number): void {
    while (!(w.oflags[obj] & F_KEEP)) {
        w.oflags[obj] |= F_KEEP;
        w.work.push(obj);
        if (w.okind[obj] !== K_PART && w.okind[obj] !== K_REST) return;
        obj = w.oa[obj];
    }
}

function keepSet(w: Walk, s: ASet): void {
    for (let i = 0; i < s.n; i++) keep(w, objOf(w.refs.at[s.at + i]));
}

/** Every object the facts name: what callers need, and what each such object holds. */
function keepAll(w: Walk): void {
    w.work.n = 0;
    for (const r of w.results) keepSet(w, r);
    keepSet(w, w.writes);
    keepSet(w, w.swrites);
    keepSet(w, w.owrites);
    keepSet(w, w.okeeps);
    keepSet(w, w.gave);
    keepSet(w, w.transfers);
    keepSet(w, w.localFlow);
    keepSet(w, w.access);
    for (const i of w.left) {
        const sh = w.shares[i];
        keepSet(w, sh.roots);
        if (sh.handle && sh.handle !== NOPE) keep(w, sh.handle);
    }
    for (const run of w.runs) {
        keepSet(w, run.fn);
        for (const e of run.stores?.values() ?? []) { keep(w, e.obj); keepSet(w, e.to); }
        for (let i = 0; i < run.nargs; i++) keepSet(w, w.runargs[run.args + i]);
        for (let k = 0; k < run.nres; k++) keep(w, anObject(w, K_GIVEN, run.site, run.origin, k));
    }
    for (const need of w.needs) {
        keep(w, need.p); keep(w, need.w);
        for (let k = 0; k < need.nargs; k++) keepSet(w, w.needargs[need.args + k]);
    }
    for (let i = 0; i < w.nedges; i++)
        if (w.eto[i].n && (w.okind[w.eobj[i]] !== K_MADE ||
            (w.epart[i] !== P_HELD && (w.oflags[w.eobj[i]] & F_BLOB) && (w.eflags[i] & E_STORED)))) keep(w, w.eobj[i]);
    for (let i = 0; i < w.xout.n; i++) {
        const at = w.xout.at + 3 * i;
        if (w.okind[w.xs[at]] !== K_MADE) { keep(w, w.xs[at]); if (w.xs[at + 2] !== EMPTY_REF) keep(w, objOf(w.xs[at + 2])); }
    }
    for (let at = 0; at < w.work.n; at++) {
        const obj = w.work.at[at];
        for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) keepSet(w, w.eto[k - 1]);
    }
}

/** The kept objects numbered: roots by kind and place, then parts under their holder by depth, then rest objects. */
function order(w: Walk, node: Uint32Array): number {
    const kept = w.work.n;
    const sorted: number[] = [];
    for (let level = 0; level <= DEPTH + 1; level++) {
        const keys: { a: number; b: number; c: number; obj: number }[] = [];
        for (let i = 0; i < kept; i++) {
            const obj = w.work.at[i];
            const kind = w.okind[obj], isRest = kind === K_REST, isPart = kind === K_PART;
            if (level === 0 && !isRest && !isPart) keys.push({ a: kind * 256 + w.oidx[obj], b: w.oa[obj] >>> 0, c: w.ob[obj] >>> 0, obj });
            else if (level > 0 && level <= DEPTH && isPart && w.odepth[obj] === level) keys.push({ a: node[w.oa[obj]], b: w.ob[obj] >>> 0, c: 0, obj });
            else if (level === DEPTH + 1 && isRest) keys.push({ a: node[w.oa[obj]], b: w.ofn[obj] >>> 0, c: w.ob[obj] >>> 0, obj });
        }
        keys.sort((x, y) => x.a - y.a || x.b - y.b || x.c - y.c);
        for (const k of keys) { node[k.obj] = sorted.length; sorted.push(k.obj); }
    }
    for (let i = 0; i < sorted.length; i++) w.work.at[i] = sorted[i];
    return sorted.length;
}

/** A set of the walk as a set of the facts, over node numbers; equal sets of one body are written once. */
function putSet(w: Walk, s: ASet, node: Uint32Array, seen: Map<string, ASet>, sure: number): ASet {
    const an = w.an;
    const t: number[] = [];
    for (let i = 0; i < s.n; i++) {
        const r = w.refs.at[s.at + i];
        const stored = !sure && (r & (KEPT | DIRECT)) === KEPT ? LOOSE : 0;
        t.push(mk(node[objOf(r)], (r & (CONST | LOOSE | sure)) | stored));
    }
    t.sort((x, y) => x - y);
    let k = 0;
    for (let i = 0; i < t.length; i++) {
        if (k && objOf(t[k - 1]) === objOf(t[i])) {
            const marks = ((t[k - 1] | t[i]) & (CONST | sure)) | (t[k - 1] & t[i] & LOOSE);
            t[k - 1] = mk(objOf(t[i]), marks);
        } else t[k++] = t[i];
    }
    if (!k) return EMPTY;
    t.length = k;
    const key = t.join(',');
    const known = seen.get(key);
    if (known) return known;
    an.frefs.room(k);
    const out = aset(an.frefs.n, k);
    for (let i = 0; i < k; i++) an.frefs.at[an.frefs.n++] = t[i];
    seen.set(key, out);
    return out;
}

function putEdges(w: Walk, obj: number, at: number, node: Uint32Array, seen: Map<string, ASet>): void {
    const list: { part: number; to: ASet; flags: number }[] = [];
    for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) {
        if (!w.eto[k - 1].n) continue;
        list.push({ part: w.epart[k - 1], to: w.eto[k - 1], flags: w.eflags[k - 1] });
    }
    for (let k = 0; k < w.nones.length; k += 2) if (w.nones[k] === obj) list.push({ part: w.nones[k + 1], to: EMPTY, flags: E_NONE });
    list.sort((x, y) => x.part - y.part);
    for (const e of list) w.an.fedges.push({ obj: at, part: e.part, to: e.to.n ? putSet(w, e.to, node, seen, 0) : EMPTY, flags: e.flags });
}

/** The facts of the walked body (`an_facts_take`). */
export function factsTake(w: Walk): Facts {
    const an = w.an;
    keepAll(w);
    const node = new Uint32Array(w.nobjs + 1);
    const n = order(w, node);
    const out: Facts = {
        nodes: an.fnodes.length, nnodes: n, edges: an.fedges.length, nedges: 0, results: 0, nresults: 0, runs: 0, nruns: 0,
        needs: 0, nneeds: 0, lefts: 0, nlefts: 0, exacts: 0, nexacts: 0, writes: EMPTY, swrites: EMPTY, owrites: EMPTY, okeeps: EMPTY, gives: EMPTY,
        transfers: EMPTY, localFlow: EMPTY, access: EMPTY, fresh: EMPTY, flags: FACT_READY | w.flags
    };
    for (let i = 0; i < n; i++) {
        const o = w.work.at[i];
        const kind = w.okind[o];
        an.fnodes.push({
            // a node that stands for several objects stands for several in the callers too
            kind, flags: (w.oflags[o] & ~F_KEEP) | (kind === K_MADE && ((moreOf(w, o) & M_SEVERAL) ||
                (w.oa[o] >= 0 && w.oa[o] < w.b.ops.length && (w.opf[w.oa[o]] & OP_LOOP))) ? F_MANY : 0), depth: w.odepth[o], idx: w.oidx[o],
            a: kind === K_PART || kind === K_REST ? node[w.oa[o]] : w.oa[o], b: w.ob[o], fn: w.ofn[o]
        });
        if (kind === K_MADE) out.flags |= FACT_MAKES;
    }
    const seen = new Map<string, ASet>();
    for (let i = 0; i < n; i++) putEdges(w, w.work.at[i], i, node, seen);
    out.nedges = an.fedges.length - out.edges;
    out.results = an.fsets.length; out.nresults = w.results.length;
    for (const r of w.results) an.fsets.push(putSet(w, r, node, seen, 0));
    out.writes = putSet(w, w.writes, node, seen, SURE);
    out.swrites = putSet(w, w.swrites, node, seen, SURE);
    out.owrites = putSet(w, w.owrites, node, seen, SURE);
    out.okeeps = putSet(w, w.okeeps, node, seen, SURE);
    out.gives = putSet(w, w.gave, node, seen, SURE);
    out.transfers = putSet(w, w.transfers, node, seen, 0);
    out.localFlow = putSet(w, w.localFlow, node, seen, 0);
    out.access = putSet(w, w.access, node, seen, 0);
    const start = an.frefs.n;
    for (let i = 0; i < n; i++) if (freshRoot(w, w.work.at[i])) an.frefs.push(mk(i, 0));
    out.fresh = aset(start, an.frefs.n - start);
    out.exacts = an.fexacts.length;
    for (let i = 0; i < w.xout.n; i++) {
        const at = w.xout.at + 3 * i;
        if (w.okind[w.xs[at]] === K_MADE) continue;
        an.fexacts.push(node[w.xs[at]], w.xs[at + 1], w.xs[at + 2] === EMPTY_REF ? EMPTY_REF : mk(node[objOf(w.xs[at + 2])], w.xs[at + 2] & CONST));
    }
    out.nexacts = (an.fexacts.length - out.exacts) / 3;
    out.lefts = an.flefts.length; out.nlefts = w.left.length;
    const lefts = w.left.map(i => {
        const sh = w.shares[i];
        return {
            roots: putSet(w, sh.roots, node, seen, SURE), flags: (sh.flags & SH_FROZEN) | (shareSure(w, i) ? SH_SURE : 0), line: sh.line,
            site: sh.site, origin: sh.origin, handle: sh.handle && sh.handle !== NOPE ? node[sh.handle] : NOPE
        };
    });
    lefts.sort((x, y) => x.site - y.site || x.origin - y.origin);
    an.flefts.push(...lefts);
    out.runs = an.fruns.length; out.nruns = w.runs.length;
    const runs: Run[] = [];
    for (const run of w.runs) {
        const args = an.fsets.length;
        for (let i = 0; i < run.nargs; i++) an.fsets.push(putSet(w, w.runargs[run.args + i], node, seen, 0));
        const stores = run.stores && new Map<string, FactEdge>();
        for (const e of run.stores?.values() ?? []) {
            const obj = node[e.obj];
            stores!.set(obj + ':' + e.part, { ...e, obj, to: putSet(w, e.to, node, seen, 0) });
        }
        runs.push({ ...run, fn: putSet(w, run.fn, node, seen, 0), args, stores });
    }
    runs.sort((x, y) => x.site - y.site || x.origin - y.origin || x.owner - y.owner);
    an.fruns.push(...runs);
    out.needs = an.fneeds.length; out.nneeds = w.needs.length;
    const needs = w.needs.map(need => {
        const args = an.fsets.length;
        for (let k = 0; k < need.nargs; k++) an.fsets.push(putSet(w, w.needargs[need.args + k], node, seen, 0));
        return { ...need, p: node[need.p], w: node[need.w], args };
    });
    needs.sort((x, y) => x.kind - y.kind || x.p - y.p || x.w - y.w || x.nargs - y.nargs);
    an.fneeds.push(...needs);
    for (let i = 0; i < w.work.n; i++) w.oflags[w.work.at[i]] &= ~F_KEEP;
    w.work.n = 0;
    return out;
}

function oldSet(w: Walk, s: ASet, obj: Uint32Array): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < s.n; i++) {
        const r = w.an.frefs.at[s.at + i];
        w.tmp.push(mk(obj[objOf(r)], r & MARKS));
    }
    return seal(w, mark);
}

export function runStore(w: Walk, run: Run, e: FactEdge): void {
    const key = e.obj + ':' + e.part;
    const stores = run.stores ??= new Map<string, FactEdge>();
    const old = stores.get(key);
    if (!old) stores.set(key, e);
    else { old.to = union(w, old.to, e.to); old.flags |= e.flags; }
}

function oldRun(w: Walk, run: Run, obj: Uint32Array): void {
    let mine = w.runs.find(r => r.site === run.site && r.origin === run.origin && r.nargs === run.nargs && r.owner === run.owner);
    if (!mine) {
        mine = { ...run, fn: EMPTY, args: w.runargs.length, stores: undefined };
        for (let i = 0; i < run.nargs; i++) w.runargs.push(EMPTY);
        w.runs.push(mine);
    }
    for (const e of run.stores?.values() ?? []) runStore(w, mine, { ...e, obj: obj[e.obj], to: oldSet(w, e.to, obj) });
    mine.fn = union(w, mine.fn, oldSet(w, run.fn, obj));
    mine.mask |= run.mask; mine.several |= run.several; mine.unseen &= run.unseen;
    for (let i = 0; i < run.nargs; i++)
        w.runargs[mine.args + i] = union(w, w.runargs[mine.args + i], oldSet(w, w.an.fsets[run.args + i], obj));
}

/** The facts of an earlier walk joined into the state: the facts of a recursive group only grow (`an_facts_join`). */
export function factsJoin(w: Walk, old: Facts): void {
    const an = w.an;
    const obj = new Uint32Array(old.nnodes + 1);
    for (let i = 0; i < old.nnodes; i++) {
        const n = factNode(an, old, i);
        const a = n.kind === K_PART || n.kind === K_REST ? obj[n.a] : n.a;
        obj[i] = n.kind === K_UNKNOWN ? 0 : n.kind === K_REST ? rest(w, a, n.fn, n.b) : anObject(w, n.kind, a, n.b, n.idx);
        if ((n.kind !== K_MADE && n.kind !== K_GIVEN) || obj[i] === w.fold) continue;
        w.oflags[obj[i]] |= n.flags & ~F_MANY;
        if (n.flags & F_MANY) moreSet(w, obj[i], M_SEVERAL);
        if (n.kind === K_MADE) w.ofn[obj[i]] = n.fn;
    }
    for (let i = 0; i < old.nedges; i++) {
        const e = an.fedges[old.edges + i];
        if (e.flags & E_NONE) { none(w, obj[e.obj], e.part); continue; }
        hold(w, obj[e.obj], e.part, oldSet(w, e.to, obj), e.flags);
    }
    for (let k = 0; k < old.nresults; k++) {
        while (w.results.length <= k) w.results.push(EMPTY);
        w.results[k] = union(w, w.results[k], oldSet(w, an.fsets[old.results + k], obj));
    }
    w.writes = union(w, w.writes, oldSet(w, old.writes, obj));
    w.swrites = union(w, w.swrites, oldSet(w, old.swrites, obj));
    w.owrites = union(w, w.owrites, oldSet(w, old.owrites, obj));
    w.okeeps = union(w, w.okeeps, oldSet(w, old.okeeps, obj));
    w.gave = union(w, w.gave, oldSet(w, old.gives, obj));
    transfer(w, oldSet(w, old.transfers, obj));
    w.localFlow = union(w, w.localFlow, oldSet(w, old.localFlow, obj));
    w.access = union(w, w.access, oldSet(w, old.access, obj));
    for (let i = 0; i < old.nlefts; i++) {
        const l = an.flefts[old.lefts + i];
        shareKeep(w, l.site, l.origin, oldSet(w, l.roots, obj), l.line, l.flags, l.handle !== NOPE ? one(w, mk(obj[l.handle], 0)) : EMPTY);
    }
    for (let i = 0; i < old.nruns; i++) oldRun(w, an.fruns[old.runs + i], obj);
    for (let i = 0; i < old.nneeds; i++) {
        const n = an.fneeds[old.needs + i];
        const args = room(w, n.nargs);
        for (let k = 0; k < n.nargs; k++) w.sets.at[args + k] = oldSet(w, an.fsets[n.args + k], obj);
        needAdd(w, n.kind, obj[n.p], obj[n.w], args, n.nargs, n.mask);
        w.sets.n = args;
    }
    w.flags |= old.flags & (FACT_UNKNOWN | FACT_BREAKS | FACT_GIVES | FACT_HANDS | FACT_ALIAS);
}

function setSame(an: Analysis, a: ASet, b: ASet): boolean {
    if (a.n !== b.n) return false;
    for (let i = 0; i < a.n; i++) if (an.frefs.at[a.at + i] !== an.frefs.at[b.at + i]) return false;
    return true;
}

function nodeSame(x: AnObj, y: AnObj): boolean {
    return x.kind === y.kind && x.flags === y.flags && x.depth === y.depth && x.idx === y.idx && x.a === y.a && x.b === y.b && x.fn === y.fn;
}

/** Whether two facts of one body are the same (`an_facts_same`). */
export function factsSame(an: Analysis, a: Facts, b: Facts): boolean {
    if (a.flags !== b.flags || a.nnodes !== b.nnodes || a.nedges !== b.nedges || a.nresults !== b.nresults || a.nruns !== b.nruns ||
        a.nneeds !== b.nneeds || a.nlefts !== b.nlefts || a.nexacts !== b.nexacts || !setSame(an, a.writes, b.writes) || !setSame(an, a.swrites, b.swrites) ||
        !setSame(an, a.transfers, b.transfers) || !setSame(an, a.localFlow, b.localFlow) || !setSame(an, a.access, b.access) || !setSame(an, a.fresh, b.fresh) ||
        !setSame(an, a.owrites, b.owrites) || !setSame(an, a.okeeps, b.okeeps) || !setSame(an, a.gives, b.gives)) return false;
    for (let i = 0; i < 3 * a.nexacts; i++) if (an.fexacts[a.exacts + i] !== an.fexacts[b.exacts + i]) return false;
    for (let i = 0; i < a.nlefts; i++) {
        const x = an.flefts[a.lefts + i], y = an.flefts[b.lefts + i];
        if (x.site !== y.site || x.origin !== y.origin || x.flags !== y.flags || x.handle !== y.handle || !setSame(an, x.roots, y.roots)) return false;
    }
    for (let i = 0; i < a.nnodes; i++) if (!nodeSame(an.fnodes[a.nodes + i], an.fnodes[b.nodes + i])) return false;
    for (let i = 0; i < a.nneeds; i++) {
        const x = an.fneeds[a.needs + i], y = an.fneeds[b.needs + i];
        if (x.kind !== y.kind || x.p !== y.p || x.w !== y.w || x.nargs !== y.nargs || x.mask !== y.mask) return false;
        for (let k = 0; k < x.nargs; k++) if (!setSame(an, an.fsets[x.args + k], an.fsets[y.args + k])) return false;
    }
    for (let i = 0; i < a.nedges; i++) {
        const x = an.fedges[a.edges + i], y = an.fedges[b.edges + i];
        if (x.obj !== y.obj || x.part !== y.part || x.flags !== y.flags || !setSame(an, x.to, y.to)) return false;
    }
    for (let i = 0; i < a.nresults; i++) if (!setSame(an, an.fsets[a.results + i], an.fsets[b.results + i])) return false;
    for (let i = 0; i < a.nruns; i++) {
        const x = an.fruns[a.runs + i], y = an.fruns[b.runs + i];
        if (x.stores?.size !== y.stores?.size) return false;
        for (const [key, e] of x.stores ?? []) {
            const other = y.stores?.get(key);
            if (!other || e.flags !== other.flags || !setSame(an, e.to, other.to)) return false;
        }
        if (x.site !== y.site || x.origin !== y.origin || x.nargs !== y.nargs || x.mask !== y.mask || x.nres !== y.nres || x.owner !== y.owner ||
            x.several !== y.several || x.unseen !== y.unseen || !setSame(an, x.fn, y.fn)) return false;
        for (let k = 0; k < x.nargs; k++) if (!setSame(an, an.fsets[x.args + k], an.fsets[y.args + k])) return false;
    }
    return true;
}
