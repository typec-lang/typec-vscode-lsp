/**
 * The order of the work over the whole program, port of the compiler's `tc_an.c`: the bodies each
 * body names, the groups of bodies that call each other, the walk of each group until its facts
 * settle, and the table of function types that write what they hold.
 */

import { checkPermissions } from './star.js';
import type { AstNode } from 'langium';
import { BodyFlag, BodyKind, ContractKind, Op, SlotKind, Target, TypeFlag, TypeKind, NONE, typeOf, type Lowered, type Operation } from '../form.js';
import {
    FACT_READY, FACT_STRICT, FACT_UNKNOWN, MAX_ROUNDS, P_ANY, P_FIELD, Vec, noFacts,
    type AnObj, type ASet, type Diag, type FactEdge, type Facts, type Left, type Need, type Run, type Start, type Stats
} from './data.js';
import { walkBegin, Walk } from './state.js';
import { walkBody } from './walk.js';
import { factHolds, factsJoin, factsSame, factsTake } from './facts.js';
import { startsTake } from './share.js';
import { covering } from './calls.js';
import { intern, reportSort } from './report.js';

/** What the analysis keeps over the whole program (`struct tc_an`). */
export class Analysis {
    facts: Facts[];
    fnodes: AnObj[] = [];
    fedges: FactEdge[] = [];
    frefs = new Vec();
    fsets: ASet[] = [];
    fruns: Run[] = [];
    fneeds: Need[] = [];
    flefts: Left[] = [];
    fexacts: number[] = [];
    opbase: Uint32Array;
    judged: Uint8Array;
    constrained: Uint8Array;
    generic: Uint8Array;
    writers: Uint8Array;
    wrote: Uint32Array;
    partids: Int32Array[] = [];
    gfnpart: number[] = [];
    pubs: number[][] = [];
    methods = new Map<number, number[]>();
    opnames = new Map<number, number[]>();
    starts: Start[] = [];
    spath: number[] = [];
    group: Int32Array = new Int32Array(0);
    names = new Map<string, number>();
    nameList: string[] = [];
    pairs = new Map<number, boolean>();
    diags: Diag[] = [];
    /** The checked copies whose own check fails (`copyFails`), found in the report walks. */
    failed = new Set<number>();
    stats: Stats = {
        bodies: 0, walks: 0, rounds: 0, applied: 0, objects: 0, edges: 0, factNodes: 0, factEdges: 0,
        folded: 0, deep: 0, nested: 0, unsettled: 0, unready: 0, retried: 0
    };
    asked = 0;
    solving = false;
    live?: Uint8Array;
    restart = false;
    w = new Walk();

    constructor(readonly p: Lowered) {
        const n = p.bodies.length;
        this.facts = p.bodies.map(() => noFacts());
        this.opbase = new Uint32Array(n + 1);
        this.judged = new Uint8Array(n + 1);
        this.constrained = new Uint8Array(n + 1);
        this.generic = new Uint8Array(n + 1);
        this.writers = new Uint8Array(p.types.length + 1);
        let base = 0;
        for (const b of p.bodies) base += b.ops.length + b.slots.length + 1;
        this.wrote = new Uint32Array(base * 2 + 2);
    }

    /** The method bodies of the program with the field name `id` as their own name. */
    methodsNamed(id: number): number[] { return this.methods.get(id) ?? []; }
}

function prepare(an: Analysis): void {
    const p = an.p;
    const copied = new Uint8Array(p.bodies.length + 1);
    let base = 0;
    p.bodies.forEach((b, i) => {
        an.opbase[i] = base;
        base += b.ops.length + b.slots.length + 1;
        if (b.origin >= 0) copied[b.origin] = 1;
        for (const o of b.ops) if (o.kind === Op.CALL && o.part === Target.OPERATOR) an.constrained[i] = 1;
        const ids = new Int32Array(b.names.length + 1);
        b.names.forEach((s, k) => { ids[k] = intern(an, s); });
        an.partids[i] = ids;
    });
    an.gfnpart = p.gfns.map(g => g.field !== undefined ? P_FIELD + intern(an, g.field) : P_ANY);
    an.pubs = p.globals.map(() => []);
    p.bodies.forEach((b, i) => { for (const o of b.ops) if (o.kind === Op.PUBLISH) an.pubs[o.ref].push(i); });
    p.bodies.forEach((b, i) => {
        for (let up = i; up >= 0 && !an.generic[i]; up = p.bodies[up].parent) an.generic[i] = p.bodies[up].flags & BodyFlag.GENERIC ? 1 : 0;
        if (b.mname) intern(an, b.mname);
    });
    p.bodies.forEach((b, i) => {
        if (!b.mname) return;
        const id = intern(an, b.mname);
        const list = an.methods.get(id) ?? [];
        list.push(i);
        an.methods.set(id, list);
    });
    p.bodies.forEach((_b, i) => {
        let top = i;
        while (p.bodies[top].parent >= 0) top = p.bodies[top].parent;
        an.judged[i] = (p.bodies[top].flags & BodyFlag.GENERIC) && copied[top] ? 0 : 1;
    });
}

/** The `k`-th body operation `o` of `body` names as a target, or -1. */
function targets(an: Analysis, body: number, o: Operation, k: number): number {
    const names = o.kind === Op.CALL || o.kind === Op.MAKEFN || o.kind === Op.SPAWN || o.kind === Op.OWNER;
    if (o.kind === Op.GET) return !k && an.p.bodies[body].slots[o.a].kind === SlotKind.SELF ? body : NONE;
    if (o.kind === Op.GLOBAL) {
        const g = an.p.globals[o.ref];
        if (k < g.nfns) return an.p.gfns[g.fns + k].body;
        const pubs = an.pubs[o.ref];
        return k - g.nfns < pubs.length ? pubs[k - g.nfns] : NONE;
    }
    if (!names) return NONE;
    if (o.part === Target.OPERATOR) {
        const list = an.methodsNamed(an.partids[body][o.ref]);
        return k < list.length ? list[k] : NONE;
    }
    if (o.part === Target.BODY) return k ? NONE : o.ref;
    if (o.part !== Target.DECLARED || an.p.contracts[o.ref].kind !== ContractKind.INTERFACE) return NONE;
    return covering(an.p.contracts[o.ref], k);
}

interface Graph { n: number; to: number[][]; self: Uint8Array; order: number[]; group: Int32Array }

function edges(an: Analysis): Graph {
    const n = an.p.bodies.length;
    const g: Graph = { n, to: [], self: new Uint8Array(n + 1), order: [], group: new Int32Array(n + 1).fill(-1) };
    an.p.bodies.forEach((b, i) => {
        const list: number[] = [];
        for (const o of b.ops)
            for (let k = 0, t; (t = targets(an, i, o, k)) >= 0; k++) {
                list.push(t);
                if (t === i) g.self[i] = 1;
            }
        g.to.push(list);
    });
    return g;
}

/** The groups of bodies that call each other (strongly connected components), a group after the groups it calls. */
function groups(g: Graph): void {
    const n = g.n;
    const index = new Int32Array(n).fill(-1), low = new Int32Array(n), stack: number[] = [], frame: number[] = [], edge: number[] = [];
    let next = 0, ngroups = 0;
    for (let start = 0; start < n; start++) {
        if (index[start] >= 0) continue;
        let depth = 0;
        frame[0] = start; edge[0] = 0;
        index[start] = low[start] = next++; stack.push(start);
        while (depth >= 0) {
            const v = frame[depth];
            if (edge[depth] < g.to[v].length) {
                const t = g.to[v][edge[depth]++];
                if (index[t] < 0) {
                    index[t] = low[t] = next++; stack.push(t);
                    frame[++depth] = t; edge[depth] = 0;
                } else if (g.group[t] < 0 && index[t] < low[v]) low[v] = index[t];
                continue;
            }
            if (low[v] === index[v]) {
                let t;
                do { t = stack.pop()!; g.group[t] = ngroups; g.order.push(t); } while (t !== v);
                ngroups++;
            }
            if (--depth >= 0 && low[v] < low[frame[depth]]) low[frame[depth]] = low[v];
        }
    }
}

function solve(an: Analysis, body: number, report: boolean, again: boolean): boolean {
    const w = an.w;
    const nodes = an.fnodes.length, fedges = an.fedges.length, refs = an.frefs.n, sets = an.fsets.length, runs = an.fruns.length,
        needs = an.fneeds.length, lefts = an.flefts.length, exacts = an.fexacts.length;
    const old = an.facts[body];
    walkBegin(w, an, body, report);
    walkBody(w);
    if (again && (old.flags & FACT_READY)) factsJoin(w, old);
    const fresh = factsTake(w);
    if (w.b.kind === BodyKind.GLOBAL || w.b.kind === BodyKind.STATIC_ATTR || w.b.kind === BodyKind.STATIC_BLOCK) startsTake(w);
    fresh.flags |= old.flags & FACT_STRICT;
    if ((old.flags & FACT_READY) && factsSame(an, old, fresh)) {
        an.fnodes.length = nodes; an.fedges.length = fedges; an.frefs.n = refs; an.fsets.length = sets; an.fruns.length = runs;
        an.fneeds.length = needs; an.flefts.length = lefts; an.fexacts.length = exacts;
        return false;
    }
    an.facts[body] = fresh;
    return true;
}

function solveGroup(an: Analysis, g: Graph, from: number, to: number): void {
    const alone = to - from === 1 && !g.self[g.order[from]];
    an.solving = !alone;
    for (let round = 0; !alone; round++) {
        let changed = false;
        for (let i = from; i < to; i++) changed = solve(an, g.order[i], false, true) || changed;
        if (!changed) break;
        if (round < MAX_ROUNDS) continue;
        for (let i = from; i < to; i++) an.facts[g.order[i]].flags |= FACT_STRICT;
        an.stats.unsettled++;
        break;
    }
    for (let i = from; i < to; i++) solve(an, g.order[i], true, !alone);
}

/** 1 when the facts of `body` are there; 0 inside its group walked in rounds; -1 otherwise (a target that is not known). */
export function ready(w: Walk, body: number): number {
    const an = w.an;
    if (an.facts[body].flags & FACT_READY) return 1;
    if (an.solving && an.group[body] === an.group[w.body]) return 0;
    if (an.live && !an.live[an.group[body]]) an.restart = true;
    an.stats.unready++;
    return -1;
}

/** The table of function types a possible target of which writes what it holds; whether an answer asked for changed. */
function writersTable(an: Analysis): boolean {
    const p = an.p, ntypes = p.types.length;
    const next = new Uint8Array(ntypes + 1);
    let changed = false;
    for (const b of p.bodies)
        for (const o of b.ops) {
            if (o.kind !== Op.MAKEFN || o.part !== Target.BODY) continue;
            const f = an.facts[o.ref];
            let writes = (f.flags & FACT_UNKNOWN) !== 0 || f.nruns > 0 || f.owrites.n > 0 || f.okeeps.n > 0;
            const t = typeOf(b, o.res);
            for (let r = 0; r < f.writes.n && !writes; r++) writes = factHolds(an, f, o.ref, an.frefs.at[f.writes.at + r] >>> 4);
            for (let r = 0; r < f.swrites.n && !writes; r++) writes = factHolds(an, f, o.ref, an.frefs.at[f.swrites.at + r] >>> 4);
            if (writes) next[t >= 0 ? t : ntypes] = next[ntypes] = 1;
        }
    for (let k = 0; k <= ntypes; k++) {
        if ((an.asked & 1) && an.writers[k] !== next[k]) changed = true;
        an.writers[k] = next[k];
    }
    return changed;
}

/** Whether a possible target of a run of this function type writes what it holds (decision 4). */
export function writers(an: Analysis, type: number): boolean {
    const p = an.p;
    an.asked |= 1;
    if (type < 0 || p.types[type].kind !== TypeKind.FUNCTION || !(p.types[type].flags & TypeFlag.RUN)) return an.writers[p.types.length] !== 0;
    for (const k of p.types[type].fits) if (an.writers[k]) return true;
    return false;
}

/** The operator names a body uses under a constraint, also in the generic bodies it calls or makes. */
export function opNames(an: Analysis, body: number): number[] {
    const known = an.opnames.get(body);
    if (known) return known;
    const p = an.p;
    const out: number[] = [];
    const seen = new Set<number>([body]);
    const stack = [body];
    while (stack.length) {
        const b = stack.pop()!;
        for (const o of p.bodies[b].ops) {
            const names = o.kind === Op.CALL || o.kind === Op.MAKEFN || o.kind === Op.SPAWN || o.kind === Op.OWNER;
            if (o.kind === Op.CALL && o.part === Target.OPERATOR) {
                const id = an.partids[b][o.ref];
                if (!out.includes(id)) out.push(id);
            } else if (names && o.part === Target.BODY && an.generic[o.ref] && !seen.has(o.ref)) {
                seen.add(o.ref);
                stack.push(o.ref);
            }
        }
    }
    an.opnames.set(body, out);
    return out;
}

/** The declarations the types reach through their parts; open when one is open, an interface, or past `cap`. */
export function typeOwners(an: Analysis, types: number[], cap: number): { open: boolean; decls: AstNode[]; proto: boolean } {
    const p = an.p;
    const seen = new Set<number>(), stack: number[] = [], decls: AstNode[] = [];
    let open = false, proto = false;
    for (const t of types) {
        if (t < 0) { open = true; continue; }
        if (!seen.has(t)) { seen.add(t); stack.push(t); }
    }
    while (stack.length) {
        const t = p.types[stack.pop()!];
        if (t.kind === TypeKind.OPEN || t.kind === TypeKind.INTERFACE) open = true;
        if (t.kind === TypeKind.STRUCT && !t.decl) proto = true;
        if (t.decl && !decls.includes(t.decl)) { if (decls.length < cap) decls.push(t.decl); else open = true; }
        for (const part of t.parts) if (!seen.has(part)) { seen.add(part); stack.push(part); }
    }
    return { open, decls, proto };
}

function holdsAny(kind: TypeKind): boolean { return kind === TypeKind.OPEN || kind === TypeKind.INTERFACE || kind === TypeKind.FUNCTION; }

/** Two struct types whose field names lead one another (width subtyping). */
function prefix(x: readonly string[] | undefined, y: readonly string[] | undefined): boolean {
    if (!x || !y) return true;
    for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return false;
    return true;
}

function mayBe(p: Lowered, a: number, b: number): boolean {
    const x = p.types[a], y = p.types[b];
    if (a === b || x.kind === TypeKind.OPEN || y.kind === TypeKind.OPEN) return true;
    if (x.kind === TypeKind.INTERFACE || y.kind === TypeKind.INTERFACE)
        return (x.kind === TypeKind.INTERFACE || x.kind === TypeKind.CLASS) && (y.kind === TypeKind.INTERFACE || y.kind === TypeKind.CLASS);
    if (x.kind !== y.kind) return false;
    if (x.kind === TypeKind.CLASS || x.kind === TypeKind.VARIANT || x.kind === TypeKind.HANDLE || (x.kind === TypeKind.OTHER && x.decl && y.decl))
        return x.decl === y.decl;
    if (x.kind === TypeKind.STRUCT) return prefix(x.fields, y.fields);
    if (x.kind === TypeKind.ARRAY && x.parts.length && y.parts.length) return mayBe(p, x.parts[0], y.parts[0]);
    if (x.kind === TypeKind.ARRAY) return !x.parts.length && !y.parts.length && x.elem === y.elem;
    return true;
}

function reaches(an: Analysis, from: number, to: number): boolean {
    const p = an.p;
    const seen = new Set<number>([from]), stack = [from];
    while (stack.length) {
        const t = stack.pop()!;
        const ty = p.types[t];
        if (mayBe(p, t, to) || holdsAny(ty.kind)) return true;
        for (const part of ty.parts) if (!seen.has(part)) { seen.add(part); stack.push(part); }
    }
    return false;
}

/** Whether a value of type `a` may be one of type `b`. */
export function typeMayBe(an: Analysis, a: number, b: number): boolean { return a < 0 || b < 0 || mayBe(an.p, a, b); }

/** Whether a value of type `from` may hold one of type `to` through its parts. */
export function typeReaches(an: Analysis, from: number, to: number): boolean {
    if (from < 0 || to < 0) return true;
    const key = from * 0x10000 + to;
    let r = an.pairs.get(key);
    if (r === undefined) { r = reaches(an, from, to); an.pairs.set(key, r); }
    return r;
}

/** Reachable types, stopping at callables for data and at const parts for writes. */
function reached(p: Lowered, start: number, data: boolean, writable = false): Set<number> {
    const seen = new Set<number>();
    const add = (t: number) => { if (t >= 0 && !(data && p.types[t].kind === TypeKind.FUNCTION)) seen.add(t); };
    add(start);
    for (const i of seen) {
        const t = p.types[i];
        if (writable && t.components) {
            for (const part of t.components) if (!part.readonly) add(part.type);
        } else for (const part of t.parts) add(part);
    }
    return seen;
}

export function typesShare(p: Lowered, from: number, to: number, write: boolean): boolean {
    if (from < 0 || to < 0) return true;
    const a = reached(p, from, true, write), b = reached(p, to, write);
    for (const x of a) for (const y of b)
        if (holdsAny(p.types[x].kind) || holdsAny(p.types[y].kind) || mayBe(p, x, y)) return true;
    return false;
}

export function runsType(p: Lowered, type: number, open: boolean): boolean {
    if (type < 0) return !open;
    for (const i of reached(p, type, false)) {
        const t = p.types[i];
        if (open ? t.kind === TypeKind.OPEN : t.kind === TypeKind.INTERFACE || (t.kind === TypeKind.FUNCTION && t.parts.length)) return true;
    }
    return false;
}

function startsNow(an: Analysis): string {
    return an.starts.map(s => `${s.body},${s.global},${s.rec},${s.npath},${s.line}:${an.spath.slice(s.path, s.path + s.npath).join(',')}`).join(';');
}

/** Pre-mark callback targets and owners exposed by RUN before following ordinary call edges.
 * The group order is topological, so a single reverse pass marks all dependencies. */
function neededGroups(an: Analysis, g: Graph): Uint8Array {
    const live = new Uint8Array(g.n), owners = new Set<AstNode>(), seen = new Set<number>();
    const p = an.p;
    p.bodies.forEach((b, i) => {
        if (an.judged[i] || b.parent >= 0 || b.kind === BodyKind.GLOBAL ||
            b.kind === BodyKind.STATIC_ATTR || b.kind === BodyKind.STATIC_BLOCK) live[g.group[i]] = 1;
        for (const o of b.ops) {
            if (o.kind === Op.MAKEFN && o.part === Target.BODY) live[g.group[o.ref]] = 1;
            if (o.kind !== Op.RUN) continue;
            for (let j = 0; j < b.pool[o.args] && owners.size < 32; j++) {
                const type = typeOf(b, b.pool[o.args + j + 1]);
                if (type < 0 || seen.has(type)) continue;
                seen.add(type);
                for (const owner of typeOwners(an, [type], 32).decls) {
                    owners.add(owner);
                    if (owners.size === 32) break;
                }
            }
        }
    });
    p.bodies.forEach((b, i) => { if (b.mname && b.owner && owners.has(b.owner)) live[g.group[i]] = 1; });
    for (const fn of p.gfns) live[g.group[fn.body]] = 1;
    for (let i = g.n - 1; i >= 0; i--) {
        const b = g.order[i];
        if (live[g.group[b]]) for (const t of g.to[b]) live[g.group[t]] = 1;
    }
    return live;
}

/** The analysis of a lowered program (`tc_an_run`): its diagnostics, its facts and the counters of the work. */
export function analyse(p: Lowered, full = false): Analysis {
    const an = new Analysis(p);
    prepare(an);
    const g = edges(an);
    groups(g);
    an.group = g.group;
    if (!full) an.live = neededGroups(an, g);
    an.stats.bodies = p.bodies.length;
    an.writers.fill(1);
    for (let pass = 0, all = false; ; pass++) {
        const before = startsNow(an);
        an.asked = 0; an.diags = []; an.failed.clear();
        for (let from = 0, to; from < g.n; from = to) {
            for (to = from + 1; to < g.n && g.group[g.order[to]] === g.group[g.order[from]]; to++) { /* the bodies of one group */ }
            if (an.live && !an.live[g.group[g.order[from]]]) continue;
            solveGroup(an, g, from, to);
            if (an.restart && !full) return analyse(p, true);
        }
        const moved = before !== startsNow(an);
        const tables = an.asked !== 0 && !all && writersTable(an);
        if ((!tables && !moved) || pass === 5) break;
        if (tables && pass >= 3) { an.writers.fill(1); all = true; }
        an.stats.retried++;
    }
    an.stats.factNodes = an.fnodes.length; an.stats.factEdges = an.fedges.length;
    checkPermissions(an);
    reportSort(an);
    return an;
}
