/**
 * The state of one body, port of the compiler's `tc_an_state.c`: sets, objects, the holds
 * relation, reads, reaches, and the start of a body walk.
 */

import type { Body, Lowered, Operation } from '../form.js';
import { BodyFlag, SlotFlag, SlotKind } from '../form.js';
import type { Analysis } from './run.js';
import {
    CONST, DEPTH, DIRECT, DIRECT_THROUGH_STORAGE, E_ADD, E_CHANGED, E_STORED, E_SURE, EMPTY, F_BLOB, F_COPY, F_FN, F_NONE, FACT_STRICT, FACT_UNKNOWN,
    IN_PARENT, INT32_MIN, K_GLOBAL, K_INPUT, K_MADE, K_PART, K_REST, K_UNKNOWN, KEPT, LOOSE, MARKS, MAX_NESTED, MAX_OBJECTS, NOPE,
    ORIGIN_GROUP, OP_LOOP, P_ANY, P_ARG, P_CAPTURE, P_COROFN, P_ELEMENT, P_FIELD, P_FIELDS, P_HELD, P_KEPT, P_OWNED, P_PAYLOAD, P_RESULT, P_SELF, SURE,
    BUT_REST, BUT_WHOLE, aset, mix, mk, objOf, Sets, Vec,
    type ASet, type Far, type Frame, type Level, type Memo, type Need, type QMemo, type QRun, type Run, type Share, K_GIVEN
} from './data.js';
import { memoClear } from './calls.js';
import { startsBegin } from './share.js';

/** The walk of one body (`an_walk`): every array is cleared for each body. */
export class Walk {
    /** Protected inputs are identified by slot + 1. Zero means no obligation, -1 means unknown origin. */
    someParam = 0;
    /** A speculative body walk with caller-proven input identities and a shared operation budget. */
    replay?: { budget: { left: number }; active: Set<string>; aliases: Map<number, number>; separate: Set<string>; error: boolean };
    paramOf: number[] = [];
    stash = new Map<number, number>();
    an!: Analysis;
    p!: Lowered;
    b!: Body;
    body = 0;
    report = false;
    nested = 0;
    loops = 0;
    applying: Level[] = new Array<Level>(MAX_NESTED + 1);
    partid: Int32Array = new Int32Array(0);
    refs = new Vec();
    tmp = new Vec();
    tmp2 = new Vec();
    work = new Vec();

    // the objects, one column per field
    nobjs = 0;
    okind = new Uint8Array(256);
    oflags = new Uint8Array(256);
    odepth = new Uint8Array(256);
    oidx = new Uint8Array(256);
    oa = new Int32Array(256);
    ob = new Int32Array(256);
    ofn = new Int32Array(256);
    efirst = new Uint32Array(256);
    ohash = new Uint32Array(0);

    // the edges, one column per field
    nedges = 0;
    eobj = new Uint32Array(256);
    epart = new Uint32Array(256);
    enext = new Uint32Array(256);
    eflags = new Uint32Array(256);
    eto: ASet[] = [];
    ehash = new Uint32Array(0);

    seen = new Uint32Array(1024);
    epoch = 0;
    once = new Uint32Array(1024);
    onceepoch = 0;
    val: ASet[] = [];
    def = new Int32Array(0);
    cur: ASet[] = [];
    init: ASet[] = [];
    dead = false;
    states = new Sets();
    results: ASet[] = [];
    sets = new Sets();
    frames: Frame[] = [];
    runs: Run[] = [];
    writableEdges: number[] = [];
    resultSources = new Map<number, ASet>();
    /** Top-level limited searches during this walk, indexed by callee. */
    deferred = new Map<number, string>();
    runargs: ASet[] = [];
    kept: ASet[] = [];
    memo: Memo[] = [];
    mindex = new Map<number, number>();
    qindex = new Map<number, number>();
    needs: Need[] = [];
    needargs: ASet[] = [];
    qargs: ASet[] = [];
    qruns: QRun[] = [];
    qmemo: QMemo[] = [];
    qkept: ASet[] = [];
    qscope = 0;
    qscopes = 0;
    writes: ASet = EMPTY;
    swrites: ASet = EMPTY;
    owrites: ASet = EMPTY;
    okeeps: ASet = EMPTY;
    gave: ASet = EMPTY;
    transfers: ASet = EMPTY;
    localFlow: ASet = EMPTY;
    access: ASet = EMPTY;
    previousYield: number[] = [];
    given: ASet = EMPTY;
    flags = 0;
    grow = 0;
    fold = 0;
    ownHandle = NOPE;
    far: Far = { held: EMPTY, near: EMPTY, roots: EMPTY, coarse: EMPTY };
    farMap = -1;
    maps = 0;
    farRoot = 0;
    farFirst = 0;
    shares: Share[] = [];
    left: number[] = [];
    stamp = new Uint32Array(256);
    sepoch = 0;
    stamped = NOPE;
    stampgrow = 0;
    exits = 0;
    nst = 0;
    /** The triples (object, part, reference) of the exact maps; a slice is never changed in place. */
    xs: number[] = [];
    /** Changes whenever the exact map of the current point does. */
    xgen = 0;
    /** The entries every point where the body returns has (`xout`), once one such point was met. */
    xout: ASet = EMPTY;
    xoutAny = false;
    /** Per object: M_NAMED, M_SEVERAL (`more`). */
    more: number[] = [];
    /** Pairs (object, part): a field of an outside object was given no object (`nones`). */
    nones: number[] = [];
    /** Inside a resume, a run or a query: no read through the exact map. */
    blind = 0;
    /** Per object: the application and the callee node that last gave it (`madeby`). */
    madeApp: number[] = [];
    madeNode: number[] = [];
    apps = 1;
    in = IN_PARENT;
    rec = -1;
    quiet = false;
    maybe = 0;
    /** While a run found inside a callee's facts is applied with an argument the caller cannot name. */
    vague = 0;
    /** While an indirect need is checked: whether the callee's facts run the protected function value. */
    ran = false;
    unsure = 0;
    pushing = false;
    opf = new Uint8Array(0);
    inAt: Operation | undefined = undefined;
}

// ---- sets ----

/** The references pushed on `tmp` since `mark`, sorted, without repeats, as one set. */
export function seal(w: Walk, mark: number): ASet {
    const t = w.tmp.at;
    const n = w.tmp.n - mark;
    if (n > 24) t.subarray(mark, mark + n).sort();
    else {
        for (let i = mark + 1; i < mark + n; i++) {
            const x = t[i];
            let j = i;
            for (; j > mark && t[j - 1] > x; j--) t[j] = t[j - 1];
            t[j] = x;
        }
    }
    let k = 0;
    for (let i = 0; i < n; i++) if (!k || t[mark + k - 1] !== t[mark + i]) t[mark + k++] = t[mark + i];
    w.tmp.n = mark;
    if (!k) return EMPTY;
    w.refs.room(k);
    const s = aset(w.refs.n, k);
    w.refs.at.set(w.tmp.at.subarray(mark, mark + k), w.refs.n);
    w.refs.n += k;
    return s;
}

export function one(w: Walk, r: number): ASet {
    w.refs.push(r);
    return aset(w.refs.n - 1, 1);
}

export function union(w: Walk, a: ASet, b: ASet): ASet {
    if (!b.n || (a.at === b.at && a.n === b.n)) return a;
    if (!a.n) return b;
    w.refs.room(a.n + b.n);
    const r = w.refs.at, out = w.refs.n;
    let i = 0, j = 0, k = 0;
    while (i < a.n && j < b.n) {
        const x = r[a.at + i], y = r[b.at + j];
        if (x < y) { r[out + k++] = x; i++; }
        else if (x > y) { r[out + k++] = y; j++; }
        else { r[out + k++] = x; i++; j++; }
    }
    while (i < a.n) r[out + k++] = r[a.at + i++];
    while (j < b.n) r[out + k++] = r[b.at + j++];
    if (k === a.n) return a;
    if (k === b.n) return b;
    w.refs.n += k;
    return aset(out, k);
}

export function marked(w: Walk, s: ASet, add: number, drop: number): ASet {
    const r = w.refs.at;
    let same = true;
    for (let i = 0; i < s.n && same; i++) same = (((r[s.at + i] | add) & ~drop) >>> 0) === r[s.at + i];
    if (same) return s;
    const mark = w.tmp.n;
    for (let i = 0; i < s.n; i++) w.tmp.push(((w.refs.at[s.at + i] | add) & ~drop) >>> 0);
    return seal(w, mark);
}

/** What goes into storage: a direct reference loses its direct mark and is kept. */
export function placed(w: Walk, s: ASet): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < s.n; i++) {
        const r = w.refs.at[s.at + i];
        w.tmp.push(r & DIRECT ? ((r & ~DIRECT) | KEPT) >>> 0 : r);
    }
    return seal(w, mark);
}

export function without(w: Walk, s: ASet, mark: number): ASet {
    const at = w.tmp.n;
    for (let i = 0; i < s.n; i++) if (!(w.refs.at[s.at + i] & mark)) w.tmp.push(w.refs.at[s.at + i]);
    if (w.tmp.n - at === s.n) { w.tmp.n = at; return s; }
    return seal(w, at);
}

export function subset(w: Walk, a: ASet, b: ASet): boolean {
    if (a.at === b.at && a.n === b.n) return true;
    const r = w.refs.at;
    let j = 0;
    for (let i = 0; i < a.n; i++) {
        while (j < b.n && r[b.at + j] < r[a.at + i]) j++;
        if (j === b.n || r[b.at + j] !== r[a.at + i]) return false;
    }
    return true;
}

// ---- objects ----

function growObjects(w: Walk): void {
    const cap = w.okind.length * 2;
    const g8 = (a: Uint8Array) => { const n = new Uint8Array(cap); n.set(a); return n; };
    const g32 = (a: Int32Array) => { const n = new Int32Array(cap); n.set(a); return n; };
    w.okind = g8(w.okind); w.oflags = g8(w.oflags); w.odepth = g8(w.odepth); w.oidx = g8(w.oidx);
    w.oa = g32(w.oa); w.ob = g32(w.ob); w.ofn = g32(w.ofn);
    const e = new Uint32Array(cap); e.set(w.efirst); w.efirst = e;
}

function objectSlot(w: Walk, kind: number, a: number, b: number, idx: number, first: number): number {
    const salt = kind === K_REST ? Math.imul(first, 2654435761) : 0;
    return mix(a, b ^ salt, (kind << 8) | idx) & (w.ohash.length - 1);
}

function objectsRehash(w: Walk): void {
    const cap = w.ohash.length ? w.ohash.length * 2 : 256;
    w.ohash = new Uint32Array(cap);
    for (let i = 0; i < w.nobjs; i++) {
        let at = objectSlot(w, w.okind[i], w.oa[i], w.ob[i], w.oidx[i], w.ofn[i]);
        while (w.ohash[at]) at = (at + 1) & (cap - 1);
        w.ohash[at] = i + 1;
    }
}

function object(w: Walk, kind: number, a: number, b: number, idx: number, first: number): number {
    if (idx > 255) idx = 255;
    if ((w.nobjs + 1) * 2 > w.ohash.length) objectsRehash(w);
    const cap = w.ohash.length;
    let at = objectSlot(w, kind, a, b, idx, first);
    for (; w.ohash[at]; at = (at + 1) & (cap - 1)) {
        const o = w.ohash[at] - 1;
        if (w.okind[o] === kind && w.oa[o] === a && w.ob[o] === b && w.oidx[o] === idx && (kind !== K_REST || w.ofn[o] === first)) return o;
    }
    if (w.nobjs >= MAX_OBJECTS && w.fold) return kind === K_MADE ? w.fold : 0;
    if (w.nobjs === w.okind.length) growObjects(w);
    const o = w.nobjs++;
    w.okind[o] = kind; w.oidx[o] = idx; w.oa[o] = a; w.ob[o] = b; w.ofn[o] = first;
    w.oflags[o] = kind === K_UNKNOWN || (kind === K_REST && b === P_ANY) ? F_BLOB : 0;
    w.odepth[o] = kind === K_PART ? w.odepth[a] + 1 : kind === K_REST ? DEPTH : 0;
    w.efirst[o] = 0;
    w.ohash[at] = w.nobjs;
    w.grow++;
    if (w.nobjs === MAX_OBJECTS) {
        w.an.stats.folded++;
        w.flags |= FACT_UNKNOWN | FACT_STRICT;
        w.fold = object(w, K_MADE, -1, -1, 0, -1);
        w.oflags[w.fold] = F_BLOB;
    }
    return o;
}

export function anObject(w: Walk, kind: number, a: number, b: number, idx: number): number { return object(w, kind, a, b, idx, -1); }

export function rest(w: Walk, root: number, first: number, last: number): number {
    return object(w, K_REST, root, last, 0, last === P_ANY ? -1 : first);
}

function firstOf(w: Walk, obj: number): number {
    if (w.okind[obj] === K_REST) return w.ofn[obj];
    let o = obj;
    while (w.okind[o] === K_PART && w.odepth[o] > 1) o = w.oa[o];
    return w.okind[o] === K_PART ? w.ob[o] : -1;
}

export function made(w: Walk, site: number, origin: number, idx: number, flags: number): number {
    const n = w.nobjs, o = anObject(w, K_MADE, site, origin, idx);
    if (o === w.fold && w.fold) return o;
    if (o >= n) w.oflags[o] = flags;
    else if ((w.oflags[o] | flags) !== w.oflags[o]) { w.oflags[o] |= flags; w.grow++; }
    return o;
}

export function ofGlobal(w: Walk, obj: number): boolean {
    for (let o = obj; ; o = w.oa[o]) {
        if (w.okind[o] === K_REST || (w.okind[o] === K_PART && w.ob[o] === P_OWNED)) return false;
        if (w.okind[o] !== K_PART) return w.okind[o] === K_GLOBAL;
    }
}

export function root(w: Walk, obj: number): number {
    while (w.okind[obj] === K_PART || w.okind[obj] === K_REST) obj = w.oa[obj];
    return obj;
}

export function part(w: Walk, obj: number, p: number): number {
    if (w.oflags[obj] & F_BLOB) return obj;
    if (w.odepth[obj] >= DEPTH || p === P_FIELDS) {
        if (p !== P_FIELDS) w.an.stats.deep++;
        return rest(w, root(w, obj), firstOf(w, obj), p === P_FIELDS ? P_ANY : p);
    }
    const id = anObject(w, K_PART, obj, p, 0);
    return w.replay?.aliases.get(id) ?? id;
}

// ---- edges ----

function edgesRehash(w: Walk): void {
    const cap = w.ehash.length ? w.ehash.length * 2 : 256;
    w.ehash = new Uint32Array(cap);
    for (let i = 0; i < w.nedges; i++) {
        let at = mix(w.eobj[i], w.epart[i], 7) & (cap - 1);
        while (w.ehash[at]) at = (at + 1) & (cap - 1);
        w.ehash[at] = i + 1;
    }
}

function edgeSlot(w: Walk, obj: number, p: number): number {
    const cap = w.ehash.length;
    let at = mix(obj, p, 7) & (cap - 1);
    for (; w.ehash[at]; at = (at + 1) & (cap - 1)) {
        const e = w.ehash[at] - 1;
        if (w.eobj[e] === obj && w.epart[e] === p) break;
    }
    return at;
}

/** The edge of `obj` in part `p`, or -1. */
export function edgeOf(w: Walk, obj: number, p: number): number {
    if (!w.ehash.length) return -1;
    const at = edgeSlot(w, obj, p);
    return w.ehash[at] ? w.ehash[at] - 1 : -1;
}

function growEdges(w: Walk): void {
    const cap = w.eobj.length * 2;
    const g = (a: Uint32Array) => { const n = new Uint32Array(cap); n.set(a); return n; };
    w.eobj = g(w.eobj); w.epart = g(w.epart); w.enext = g(w.enext); w.eflags = g(w.eflags);
}

/** `obj` holds `v` in part `p`: a store adds to a part and never replaces it. */
export const EXACT_MAX = 32;
export const NO_REF = -1, EMPTY_REF = -2;

/** What an application or a query was computed with: the lasting data and the exact map (`an_stamp`). */
export function stamp(w: Walk): number { return w.grow + w.xgen; }

/**
 * The exact map of a point (`an_exact_*`): for a part of one object, the one reference the last
 * store of this body put there on every path to the point. It is the last entry of the state
 * (`cur`), a slice of triples in `xs`.
 */
function exactNow(w: Walk): ASet { return w.cur[w.b.slots.length + 1]; }

export function exactGet(w: Walk, obj: number, p: number): number {
    const x = exactNow(w);
    for (let i = 0; i < x.n; i++) if (w.xs[x.at + 3 * i] === obj && w.xs[x.at + 3 * i + 1] === p) return w.xs[x.at + 3 * i + 2];
    return NO_REF;
}

/** The current slice without the entries a store to (obj, p) may change; `add` is appended. */
/** More about an object than its flags hold (`AN_M_*`). */
export const M_NAMED = 1, M_SEVERAL = 2;

export function moreOf(w: Walk, obj: number): number { return w.more[obj] ?? 0; }

export function moreSet(w: Walk, obj: number, bits: number): void {
    const have = w.more[obj] ?? 0;
    if ((have & bits) === bits) return;
    w.more[obj] = have | bits;
    if (bits & M_SEVERAL) w.grow++;
}

/** Code this body does not see was given `roots`: whatever they reach may have another name after it (`an_named_reach`). */
export function namedReach(w: Walk, roots: ASet): void {
    const all = reach(w, roots);
    for (let i = 0; i < all.n; i++) moreSet(w, objOf(w.refs.at[all.at + i]), M_NAMED);
}

/** A callee's made node is given the caller's object in the application running now (`an_made_by`). */
export function madeBy(w: Walk, obj: number, node: number): void {
    if (w.madeApp[obj] === w.apps && w.madeNode[obj] !== node) moreSet(w, obj, M_SEVERAL);
    w.madeApp[obj] = w.apps; w.madeNode[obj] = node;
}

/**
 * An object that another reference may name (`exact_outside`): every outside object, an object of
 * unknown content, and a made object once a part of some object holds it or unseen code was given it.
 */
function exactOutside(w: Walk, obj: number): boolean {
    return w.okind[obj] !== K_MADE || (w.oflags[obj] & F_BLOB) !== 0 || (moreOf(w, obj) & M_NAMED) !== 0;
}

function exactRebuild(w: Walk, obj: number, p: number, whole: boolean, add: number): void {
    const x = exactNow(w);
    const at = w.xs.length, outside = exactOutside(w, obj);
    let kept = 0, changed = false;
    for (let i = 0; i < x.n; i++) {
        const o = w.xs[x.at + 3 * i], q = w.xs[x.at + 3 * i + 1], r = w.xs[x.at + 3 * i + 2];
        // two objects that other references may name may be one object
        const same = o === obj || (outside && exactOutside(w, o));
        if (same && (whole || q === p)) { changed = true; continue; }
        w.xs.push(o, q, r);
        kept++;
    }
    if (add !== NO_REF && kept < EXACT_MAX) { w.xs.push(obj, p, add); kept++; changed = true; }
    if (!changed) { w.xs.length = at; return; }
    w.cur[w.b.slots.length + 1] = aset(at, kept);
    w.xgen++;
}

export function exactSet(w: Walk, obj: number, p: number, r: number): void {
    if (exactGet(w, obj, p) !== r) exactRebuild(w, obj, p, false, r);
}

export function exactDrop(w: Walk, obj: number, p: number): void {
    if (exactNow(w).n) exactRebuild(w, obj, p, p === P_ANY || p === P_HELD || p === P_FIELDS, NO_REF);
}

export function exactClear(w: Walk): void {
    if (!exactNow(w).n) return;
    w.cur[w.b.slots.length + 1] = EMPTY;
    w.xgen++;
}

/** Code that this body does not see runs with `roots`: it may store into whatever they reach (`an_exact_drop_reach`). */
export function exactDropReach(w: Walk, roots: ASet): void {
    const x = exactNow(w);
    if (!x.n) return;
    const all = reach(w, roots);
    const at = w.xs.length;
    let kept = 0;
    for (let i = 0; i < x.n; i++) {
        let hit = false;
        for (let k = 0; k < all.n && !hit; k++) hit = objOf(w.refs.at[all.at + k]) === w.xs[x.at + 3 * i];
        if (hit) continue;
        w.xs.push(w.xs[x.at + 3 * i], w.xs[x.at + 3 * i + 1], w.xs[x.at + 3 * i + 2]);
        kept++;
    }
    if (kept === x.n) { w.xs.length = at; return; }
    w.cur[w.b.slots.length + 1] = aset(at, kept);
    w.xgen++;
}

/** An object made, or given back by a call, at a place of this body after `from` and before `to` (`an_made_between`). */
export function madeBetween(w: Walk, obj: number, from: number, to: number): boolean {
    const kind = w.okind[obj], a = w.oa[obj];
    return (kind === K_MADE || kind === K_GIVEN) && a > from && a < to;
}

/** The exact map without the entries that name an object of the loop (`an_exact_drop_made`). */
export function exactDropMade(w: Walk, from: number, to: number): void {
    const x = exactNow(w);
    if (!x.n) return;
    const at = w.xs.length;
    let kept = 0;
    for (let i = 0; i < x.n; i++) {
        const e = x.at + 3 * i;
        if (madeBetween(w, w.xs[e], from, to) || (w.xs[e + 2] !== EMPTY_REF && madeBetween(w, objOf(w.xs[e + 2]), from, to))) continue;
        w.xs.push(w.xs[e], w.xs[e + 1], w.xs[e + 2]);
        kept++;
    }
    if (kept === x.n) { w.xs.length = at; return; }
    w.cur[w.b.slots.length + 1] = aset(at, kept);
    w.xgen++;
}

/** A point where the body returns: its facts keep the entries every such point has (`an_exact_leave`). */
export function exactLeave(w: Walk): void {
    w.xout = w.xoutAny ? exactJoin(w, w.xout, exactNow(w)) : exactNow(w);
    w.xoutAny = true;
}

/** After two paths: the entries both have. */
export function exactJoin(w: Walk, a: ASet, b: ASet): ASet {
    if (!a.n || !b.n) return EMPTY;
    const at = w.xs.length;
    let kept = 0;
    for (let i = 0; i < a.n; i++)
        for (let k = 0; k < b.n; k++)
            if (w.xs[a.at + 3 * i] === w.xs[b.at + 3 * k] && w.xs[a.at + 3 * i + 1] === w.xs[b.at + 3 * k + 1] && w.xs[a.at + 3 * i + 2] === w.xs[b.at + 3 * k + 2]) {
                w.xs.push(w.xs[a.at + 3 * i], w.xs[a.at + 3 * i + 1], w.xs[a.at + 3 * i + 2]);
                kept++;
                break;
            }
    if (kept === a.n) { w.xs.length = at; return a; }
    return aset(at, kept);
}

/**
 * A field of an object this body did not make is given no object. The holds table has nothing to
 * keep for it, so it is kept here, for the callers (`an_none`).
 */
export function none(w: Walk, obj: number, p: number): void {
    if (w.okind[obj] === K_MADE) return;
    for (let i = 0; i < w.nones.length; i += 2) if (w.nones[i] === obj && w.nones[i + 1] === p) return;
    w.nones.push(obj, p);
    w.grow++;
}

/** A transfer remains observable even after the child has been awaited. */
export function transfer(w: Walk, v: ASet): void {
    const all = union(w, w.transfers, marked(w, v, 0, MARKS));
    if (all.n !== w.transfers.n) w.grow++;
    w.transfers = all;
}

export function writableInput(w: Walk, obj: number): boolean {
    while (w.okind[obj] === K_PART || w.okind[obj] === K_REST) {
        const p = w.ob[obj];
        if (w.okind[obj] !== K_REST && p !== P_ELEMENT && !fieldPart(p)) return false;
        obj = w.oa[obj];
    }
    if (w.okind[obj] !== K_INPUT) return false;
    const slot = w.b.slots[w.oa[obj]];
    return slot.kind === SlotKind.PARAM ? !!(slot.flags & SlotFlag.MUT) :
        slot.kind === SlotKind.RECEIVER && !(w.b.flags & BodyFlag.PURE);
}

export function hold(w: Walk, obj: number, p: number, v: ASet, flags: number): void {
    if (!v.n && !flags) { exactDrop(w, obj, p); return; }   // a store of no object still replaces what the part held
    if (w.cur[w.b.slots.length].n) exactClear(w); else exactDrop(w, obj, p);
    for (let i = 0; i < v.n; i++) moreSet(w, objOf(w.refs.at[v.at + i]), M_NAMED);
    if (!(flags & E_SURE)) flags &= ~E_ADD;
    if ((w.oflags[obj] & F_BLOB) && p !== P_HELD) {
        if (p !== P_ANY && v.n) flags |= E_STORED;
        p = P_ANY;
    }
    if ((w.nedges + 1) * 2 > w.ehash.length) edgesRehash(w);
    const at = edgeSlot(w, obj, p);
    if (!w.ehash[at]) {
        if (w.nedges === w.eobj.length) growEdges(w);
        const e = w.nedges++;
        if (writableInput(w, obj)) w.writableEdges.push(e);
        w.eobj[e] = obj; w.epart[e] = p; w.eto[e] = v; w.enext[e] = w.efirst[obj]; w.eflags[e] = flags & ~E_ADD;
        w.ehash[at] = w.efirst[obj] = w.nedges;
        w.grow++;
        return;
    }
    const i = w.ehash[at] - 1;
    const all = union(w, w.eto[i], v);
    let f = (w.eflags[i] | flags | (all.n !== w.eto[i].n && !(flags & E_ADD) ? E_CHANGED : 0)) & ~E_ADD;
    if (f & E_CHANGED) f &= ~E_SURE;
    if (all.n !== w.eto[i].n || f !== w.eflags[i]) w.grow++;
    w.eflags[i] = f;
    w.eto[i] = all;
}

// ---- reads ----

function fieldPart(p: number): boolean { return p >= P_PAYLOAD && p < P_ARG ? true : p >= P_FIELD; }

const READ_STORED = 1, READ_LOOSE = 2, READ_PLACED = 4;

function readEdge(w: Walk, e: number, marks: number, seen: number): number {
    if (e < 0) return seen;
    const p = w.epart[e];
    const carried = p >= P_COROFN && p < P_FIELD && p !== P_FIELDS && !fieldPart(p);
    const copy = (w.oflags[w.eobj[e]] & F_COPY) !== 0;
    const to = w.eto[e];
    for (let i = 0; i < to.n; i++) {
        const t = w.refs.at[to.at + i];
        if ((marks & DIRECT) || carried) { w.tmp.push((t | marks) >>> 0); continue; }
        seen |= t & DIRECT ? READ_STORED : READ_STORED | READ_LOOSE;
        if (!copy && !DIRECT_THROUGH_STORAGE) seen |= READ_PLACED;
        w.tmp2.push((t | marks) >>> 0);
    }
    return seen;
}

function globalField(w: Walk, global: number, p: number, marks: number): void {
    const g = w.p.globals[global];
    for (let i = g.fns; i < g.fns + g.nfns; i++) {
        if (w.p.gfns[i].field === undefined || w.an.gfnpart[i] !== p) continue;
        const obj = made(w, -16 - i, -16, 0, F_FN);
        w.ofn[obj] = w.p.gfns[i].body;
        w.tmp.push(mk(obj, marks));
    }
}

function judgeRead(w: Walk, from: number, seen: number): void {
    for (let i = from; i < w.tmp2.n; i++) {
        let r = w.tmp2.at[i];
        if (seen === READ_STORED) r |= KEPT;
        else if (seen === (READ_STORED | READ_PLACED)) r = (r & ~DIRECT) | KEPT;
        else if (seen & READ_STORED) r = (r & ~(DIRECT | KEPT)) | LOOSE;
        w.tmp.push(r >>> 0);
    }
    w.tmp2.n = from;
}

function surePart(w: Walk, v: ASet, o: number, p: number, marks: number): number {
    const e = edgeOf(w, o, p);
    for (let i = 1; i < v.n; i++) if (objOf(w.refs.at[v.at + i]) !== o) return -1;
    if (e < 0 || !(w.eflags[e] & E_SURE) || w.eto[e].n !== 1 || (marks & DIRECT) || (w.refs.at[w.eto[e].at] & DIRECT) || w.okind[o] !== K_MADE) return -1;
    return edgeOf(w, o, P_ANY) >= 0 || edgeOf(w, o, P_HELD) >= 0 ? -1 : e;
}

/**
 * The part read from the exact map (`exact_part`): all of `v` is one object, not reached through a
 * parameter without `mut`, with no content of unknown code.
 */
function exactPart(w: Walk, v: ASet, p: number): number {
    const o = objOf(w.refs.at[v.at]);
    let marks = 0;
    for (let i = 0; i < v.n; i++) {
        if (objOf(w.refs.at[v.at + i]) !== o) return NO_REF;
        marks |= w.refs.at[v.at + i] & MARKS;
    }
    if (w.blind) return NO_REF;
    const x = exactGet(w, o, p);
    if (x === NO_REF || (marks & DIRECT) || edgeOf(w, o, P_ANY) >= 0 || edgeOf(w, o, P_HELD) >= 0) return NO_REF;
    return x === EMPTY_REF ? x : (x | marks) >>> 0;
}

/** What the objects of `v` hold in part `p` (`an_read`). */
export function read(w: Walk, v: ASet, p: number): ASet {
    if (p === P_SELF || !v.n) return v;
    const mark = w.tmp.n, mark2 = w.tmp2.n;
    if (p !== P_FIELDS && p !== P_ANY && w.cur[w.b.slots.length + 1].n) {
        const x = exactPart(w, v, p);
        if (x === EMPTY_REF) return EMPTY;
        if (x !== NO_REF) return one(w, x);
    }
    if (p !== P_FIELDS && p !== P_ANY) {
        const first = w.refs.at[v.at];
        const e = surePart(w, v, objOf(first), p, first & MARKS);
        if (e >= 0) return one(w, (w.refs.at[w.eto[e].at] | (first & MARKS)) >>> 0);
    }
    for (let i = 0; i < v.n; i++) {
        const h = w.refs.at[v.at + i];
        const o = objOf(h), marks = h & (p === P_OWNED ? MARKS & ~CONST : MARKS);
        const blob = (w.oflags[o] & F_BLOB) !== 0, outside = w.okind[o] !== K_MADE, kind = w.okind[o], global = w.oa[o];
        let seen = 0;
        if (blob || outside) {
            const own = mk(blob ? o : part(w, o, p), marks);
            if (marks & DIRECT) w.tmp.push(own); else { w.tmp2.push(own); seen |= READ_LOOSE; }
        }
        if (kind === K_GLOBAL) globalField(w, global, p, marks);
        if (p === P_FIELDS && !blob) {
            for (let k = w.efirst[o]; k; k = w.enext[k - 1])
                if (fieldPart(w.epart[k - 1]) || w.epart[k - 1] === P_ANY) seen = readEdge(w, k - 1, marks, seen);
        } else {
            if (!blob) seen = readEdge(w, edgeOf(w, o, p), marks, seen);
            seen = readEdge(w, edgeOf(w, o, P_ANY), marks, seen);
        }
        judgeRead(w, mark2, seen);
        const held = p < P_HELD || p === P_FIELDS || (p >= P_PAYLOAD && p < P_ARG) || p >= P_FIELD ? edgeOf(w, o, P_HELD) : -1;
        if (held >= 0 && w.eto[held].n) {
            const all = reach(w, w.eto[held]);
            for (let k = 0; k < all.n; k++) w.tmp.push(((w.refs.at[all.at + k] & ~(MARKS & ~CONST)) | (marks & CONST) | LOOSE) >>> 0);
        }
    }
    return seal(w, mark);
}

/** A read that finds nothing through a const value gives the const placeholder (`an_read_value`). */
export function readValue(w: Walk, v: ASet, p: number): ASet {
    const out = read(w, v, p);
    if (out.n) return out;
    for (let i = 0; i < v.n; i++)
        if (w.refs.at[v.at + i] & CONST) return one(w, mk(made(w, INT32_MIN, INT32_MIN, 0, F_NONE), CONST));
    return out;
}

// ---- reaches ----

function visit(w: Walk, r: number): void {
    if (r >= w.seen.length) {
        let cap = w.seen.length;
        while (cap <= r) cap *= 2;
        const n = new Uint32Array(cap); n.set(w.seen); w.seen = n;
    }
    if (w.seen[r] === w.epoch) return;
    w.seen[r] = w.epoch;
    w.work.push(r);
}

function stopped(w: Walk, stops: ASet, obj: number): boolean {
    for (let i = 0; i < stops.n; i++) if (objOf(w.refs.at[stops.at + i]) === obj) return true;
    return false;
}

function closure(w: Walk, from: ASet, natural: boolean, owned: boolean, stops: ASet, whole: boolean, data = false): ASet {
    const mark = w.tmp.n, base = w.work.n;
    w.epoch++;
    for (let i = 0; i < from.n; i++) visit(w, w.refs.at[from.at + i]);
    while (w.work.n > base) {
        const r = w.work.at[--w.work.n];
        const o = objOf(r), marks = r & MARKS;
        if (whole && stopped(w, stops, o)) continue;
        w.tmp.push(r);
        if (natural && w.okind[o] !== K_MADE && !(w.oflags[o] & F_BLOB))
            visit(w, mk(anObject(w, K_REST, root(w, o), P_ANY, 0), marks));
        for (let k = w.efirst[o]; k; k = w.enext[k - 1]) {
            const to = w.eto[k - 1];
            if (data && innerPart(w.epart[k - 1])) continue;
            if (w.epart[k - 1] === P_OWNED && !owned) continue;
            if (w.epart[k - 1] === P_RESULT && stops.n && stopped(w, stops, o)) continue;
            for (let i = 0; i < to.n; i++) visit(w, mk(objOf(w.refs.at[to.at + i]), marks | (w.refs.at[to.at + i] & CONST)));
        }
    }
    return seal(w, mark);
}

export function reach(w: Walk, from: ASet): ASet { return closure(w, from, true, false, EMPTY, false); }

export function reachAll(w: Walk, from: ASet): ASet { return closure(w, from, true, true, EMPTY, false); }

export function reachStored(w: Walk, from: ASet): ASet { return closure(w, from, false, false, EMPTY, false); }

function innerPart(p: number): boolean {
    return p === P_COROFN || p === P_KEPT || (p >= P_ARG && p < P_FIELD);
}

/** Include stores into a subobject even if its parent has no explicit edge to it. */
export function reachFrom(w: Walk, from: ASet, data = true): ASet {
    if (!from.n) return from;
    let all = closure(w, from, false, false, EMPTY, false, data);
    for (;;) {
        const mark = w.tmp.n;
        for (let e = 0; e < w.nedges; e++) {
            let obj = w.eobj[e];
            if (data && innerPart(w.epart[e])) continue;
            if (w.okind[obj] !== K_PART && w.okind[obj] !== K_REST) continue;
            while (!stopped(w, all, obj) && (w.okind[obj] === K_PART || w.okind[obj] === K_REST)) obj = w.oa[obj];
            if (!stopped(w, all, obj)) continue;
            const to = w.eto[e];
            for (let i = 0; i < to.n; i++) w.tmp.push(w.refs.at[to.at + i] & ~(MARKS & ~CONST));
        }
        const next = union(w, all, closure(w, seal(w, mark), false, false, EMPTY, false, data));
        if (next.n === all.n) return all;
        all = next;
    }
}

export function reachBut(w: Walk, from: ASet, stops: ASet, how: number): ASet {
    return closure(w, from, (how & BUT_REST) !== 0, false, stops, (how & BUT_WHOLE) !== 0);
}

/**
 * The object, or an object it is a part of, has one id for several objects (`an_several_above`):
 * the mark, or what a run gave back.
 */
export function severalAbove(w: Walk, obj: number): boolean {
    for (;;) {
        const kind = w.okind[obj];
        if ((moreOf(w, obj) & M_SEVERAL) || kind === K_GIVEN) return true;
        if (kind !== K_PART && kind !== K_REST) return false;
        obj = w.oa[obj];
    }
}

export function oneObject(w: Walk, obj: number): boolean {
    switch (w.okind[obj]) {
        case K_INPUT: return !(moreOf(w, obj) & M_SEVERAL);
        case K_GLOBAL: return true;
        case K_PART: {
            const b = w.ob[obj];
            // a part of an id that stands for several objects, or of what a run gave back, is not one object
            return (b === P_RESULT || b === P_OWNED || b === P_COROFN || (b >= P_PAYLOAD && b < P_ARG) || b >= P_CAPTURE) && !severalAbove(w, w.oa[obj]);
        }
        case K_MADE:
            return !(w.oflags[obj] & (F_BLOB | F_NONE)) && w.ob[obj] !== ORIGIN_GROUP && (!w.fold || obj !== w.fold) && !(moreOf(w, obj) & M_SEVERAL);
        default: return false;
    }
}

export function many(w: Walk, r: number): boolean {
    const o = objOf(r), a = w.oa[o];
    return (r & (KEPT | LOOSE)) !== 0 && w.okind[o] === K_MADE && (a < 0 || a >= w.b.ops.length || (w.opf[a] & OP_LOOP) !== 0);
}

export function sureOf(w: Walk, v: ASet): ASet {
    const r = w.refs.at;
    for (let i = 0; i < v.n; i++) if (objOf(r[v.at + i]) !== objOf(r[v.at]) || (r[v.at + i] & (KEPT | LOOSE))) return EMPTY;
    return v.n && oneObject(w, objOf(r[v.at])) ? one(w, mk(objOf(r[v.at]), SURE)) : EMPTY;
}

export function reachSure(w: Walk, from: ASet): ASet { return reachSureBut(w, from, EMPTY); }

/**
 * What `from` certainly reaches as data (`an_reach_sure_data`): the captures of a function value
 * are not followed, as holding a function value runs nothing (spec 3.7).
 */
export function reachSureData(w: Walk, from: ASet): ASet {
    const mark = w.tmp.n, base = w.work.n;
    w.epoch++;
    for (let i = 0; i < from.n; i++) if (w.refs.at[from.at + i] & SURE) visit(w, mk(objOf(w.refs.at[from.at + i]), 0));
    while (w.work.n > base) {
        const r = w.work.at[--w.work.n];
        w.tmp.push(r);
        for (let k = w.efirst[objOf(r)]; k; k = w.enext[k - 1]) {
            const e = k - 1, to = w.eto[e], part = w.epart[e];
            if (!(w.eflags[e] & E_SURE) || part === P_OWNED || (part >= P_CAPTURE && part < P_FIELD) || (to.n !== 1 && part !== P_ELEMENT)) continue;
            for (let t = 0; t < to.n; t++)
                if (oneObject(w, objOf(w.refs.at[to.at + t]))) visit(w, mk(objOf(w.refs.at[to.at + t]), 0));
        }
    }
    return seal(w, mark);
}

export function reachSureBut(w: Walk, from: ASet, stops: ASet): ASet {
    const mark = w.tmp.n, base = w.work.n;
    w.epoch++;
    for (let i = 0; i < stops.n; i++) visit(w, mk(objOf(w.refs.at[stops.at + i]), 0));
    w.work.n = base;
    for (let i = 0; i < from.n; i++) if (w.refs.at[from.at + i] & SURE) visit(w, mk(objOf(w.refs.at[from.at + i]), 0));
    while (w.work.n > base) {
        const r = w.work.at[--w.work.n];
        w.tmp.push(r);
        for (let k = w.efirst[objOf(r)]; k; k = w.enext[k - 1]) {
            const e = k - 1, to = w.eto[e];
            if (!(w.eflags[e] & E_SURE) || w.epart[e] === P_OWNED || (to.n !== 1 && w.epart[e] !== P_ELEMENT)) continue;
            for (let t = 0; t < to.n; t++)
                if (oneObject(w, objOf(w.refs.at[to.at + t]))) visit(w, mk(objOf(w.refs.at[to.at + t]), 0));
        }
    }
    return seal(w, mark);
}

// ---- far objects of a rest node ----

function heldIn(w: Walk, r: number, p: number): void {
    const o = objOf(r), marks = r & MARKS, kept = w.oflags[o] & F_COPY ? CONST | DIRECT | KEPT : CONST;
    for (let k = w.efirst[o]; k; k = w.enext[k - 1]) {
        const to = w.eto[k - 1];
        if (p !== P_ANY && w.epart[k - 1] !== p && w.epart[k - 1] !== P_ANY) continue;
        for (let t = 0; t < to.n; t++) w.tmp.push(mk(objOf(w.refs.at[to.at + t]), marks | (w.refs.at[to.at + t] & kept)));
    }
}

function below(w: Walk, r: number, steps: number): void {
    const o = objOf(r);
    const marks = steps && !(r & DIRECT) ? (r & CONST) | LOOSE : r & MARKS;
    if (w.okind[o] === K_MADE) return;
    if (w.oflags[o] & F_BLOB) { w.tmp2.push(mk(o, marks)); return; }
    const top = root(w, o);
    w.work.push(mk(steps ? top : o, marks));
    if (w.odepth[o] < steps) w.tmp2.push(mk(anObject(w, K_REST, top, P_ANY, 0), marks));
}

export function farOf(w: Walk, from: ASet, first: number): Far {
    let layer = from;
    const coarse = w.tmp2.n, roots = w.work.n;
    const far: Far = { held: EMPTY, near: EMPTY, roots: EMPTY, coarse: EMPTY };
    for (let steps = 0; steps < DEPTH && layer.n; steps++) {
        const mark = w.tmp.n;
        for (let i = 0; i < layer.n; i++) {
            below(w, w.refs.at[layer.at + i], steps);
            heldIn(w, w.refs.at[layer.at + i], steps || first < 0 ? P_ANY : first);
        }
        layer = seal(w, mark);
        if (!steps) {
            for (let i = roots; i < w.work.n; i++) w.tmp.push(w.work.at[i]);
            w.work.n = roots;
            far.near = seal(w, mark);
        }
    }
    const kept = w.work.n;
    far.held = closure(w, layer, false, false, EMPTY, false);
    w.work.n = kept;
    for (let i = 0; i < far.held.n; i++) below(w, w.refs.at[far.held.at + i], DEPTH);
    const mark = w.tmp.n;
    for (let i = roots; i < w.work.n; i++) w.tmp.push(w.work.at[i]);
    w.work.n = roots;
    far.roots = seal(w, mark);
    for (let i = coarse; i < w.tmp2.n; i++) w.tmp.push(w.tmp2.at[i]);
    w.tmp2.n = coarse;
    far.coarse = seal(w, mark);
    return far;
}

export function beyond(w: Walk, far: Far, first: number, p: number): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < far.held.n; i++) heldIn(w, w.refs.at[far.held.at + i], p);
    for (let i = 0; i < far.near.n; i++) {
        const r = w.refs.at[far.near.at + i];
        const own = firstOf(w, objOf(r));
        w.tmp.push(mk(rest(w, root(w, objOf(r)), own < 0 ? first : own, p), r & MARKS));
    }
    for (let i = 0; i < far.roots.n; i++) {
        const r = w.refs.at[far.roots.at + i];
        w.tmp.push(mk(rest(w, objOf(r), -1, p), r & MARKS));
    }
    for (let i = 0; i < far.coarse.n; i++) w.tmp.push(w.refs.at[far.coarse.at + i]);
    const out = seal(w, mark);
    return p === P_ANY ? reach(w, out) : out;
}

// ---- the start of a body ----

/**
 * Whether a slot is a parameter without `mut`, the receiver of a `pure` method, or a capture that
 * names one of them through the bodies around; `pure` gets the body of that `pure` method.
 */
export function slotProtected(p: Lowered, body: number, slot: number, pure?: { body: number }): boolean {
    for (;;) {
        const b = p.bodies[body], s = b.slots[slot];
        if (pure) pure.body = -1;
        if (s.kind === SlotKind.PARAM) return !(s.flags & SlotFlag.MUT);
        if (s.kind === SlotKind.RECEIVER) {
            if (pure && (b.flags & BodyFlag.PURE)) pure.body = body;
            return (b.flags & BodyFlag.PURE) !== 0;
        }
        if (s.kind !== SlotKind.CAPTURE || b.parent < 0 || s.outer < 0 || (b.flags & BodyFlag.BUILDER)) return false;
        slot = s.outer; body = b.parent;
    }
}

export function origin(w: Walk, op: number): number { return w.an.opbase[w.body] + op; }

export function fromParam(w: Walk, obj: number): number {
    for (;;) {
        const kind = w.okind[obj];
        if (kind === K_UNKNOWN) return w.someParam;
        if (kind === K_INPUT) {
            const i = w.oa[obj], s = w.b.slots[i];
            return ((s.flags & SlotFlag.NO_WRITE) || s.kind === SlotKind.RECEIVER) && slotProtected(w.p, w.body, i) ? i + 1 : 0;
        }
        if (kind !== K_PART && kind !== K_REST) return w.paramOf[obj] ?? 0;
        if (kind === K_PART && (w.ob[obj] === P_RESULT || w.ob[obj] === P_OWNED)) return 0;
        obj = w.oa[obj];
    }
}

function slotsBegin(w: Walk): void {
    const b = w.b;
    const n = b.slots.length;
    w.cur[n] = w.cur[n + 1] = w.xout = EMPTY;
    w.xoutAny = false;
    for (let s = 0; s < n; s++) {
        const kind = b.slots[s].kind;
        w.init[s] = EMPTY;
        if (kind === SlotKind.CAPTURE && (b.flags & BodyFlag.BUILDER))
            w.init[s] = one(w, mk(made(w, -1 - s, -2 - origin(w, s), 0, 0), 0));
        else if (kind === SlotKind.RECEIVER || kind === SlotKind.PARAM || kind === SlotKind.CAPTURE)
            w.init[s] = one(w, mk(anObject(w, K_INPUT, s, 0, 0), slotProtected(w.p, w.body, s) ? DIRECT : 0));
    }
    for (let s = 0; s < n; s++) {
        if (b.slots[s].kind !== SlotKind.SELF) continue;
        const self = made(w, -1 - s, -2 - origin(w, s), 0, F_FN);
        w.ofn[self] = w.body;
        let capture = 0;
        for (let k = 0; k < n; k++)
            if (b.slots[k].kind === SlotKind.CAPTURE) hold(w, self, P_CAPTURE + capture++, w.init[k], 0);
        w.init[s] = one(w, mk(self, 0));
    }
    w.init[n] = w.init[n + 1] = EMPTY;
    for (let i = 0; i < w.nst; i++) w.cur[i] = w.init[i];
}

export function walkBegin(w: Walk, an: Analysis, body: number, report: boolean): void {
    const b = an.p.bodies[body];
    w.an = an; w.p = an.p; w.b = b; w.body = body; w.report = report; w.nested = w.loops = 0;
    w.partid = an.partids[body];
    w.refs.n = w.tmp.n = w.tmp2.n = w.work.n = 0;
    w.nobjs = w.nedges = w.writableEdges.length = 0;
    w.resultSources.clear();
    w.deferred.clear();
    w.more.length = 0; w.nones.length = 0; w.blind = 0; w.madeApp.length = 0; w.madeNode.length = 0; w.apps = 1;
    w.paramOf.length = 0;
    w.stash.clear();
    w.someParam = b.slots.some((s, i) => ((s.flags & SlotFlag.NO_WRITE) || s.kind === SlotKind.RECEIVER) &&
        slotProtected(w.p, body, i)) ? -1 : 0;
    w.eto.length = 0;
    w.states.n = w.sets.n = 0;
    w.results.length = w.frames.length = w.runs.length = w.runargs.length = w.needs.length = w.needargs.length = 0;
    w.qargs.length = w.qruns.length = w.kept.length = w.qmemo.length = w.qkept.length = 0;
    memoClear(w);
    w.qindex.clear();
    w.shares.length = w.left.length = 0;
    if (w.ohash.length) w.ohash.fill(0);
    if (w.ehash.length) w.ehash.fill(0);
    w.writes = w.swrites = w.owrites = w.okeeps = w.gave = w.given = w.transfers = w.localFlow = w.access = EMPTY;
    w.previousYield.length = 0;
    w.flags = w.grow = w.fold = 0;
    w.ownHandle = NOPE;
    w.dead = false;
    w.nst = b.slots.length + 2 + (b.flags & BodyFlag.CORO ? b.slots.length : 0);
    w.xs.length = 0; w.xgen = 0;
    w.in = IN_PARENT; w.rec = -1; w.inAt = undefined; w.exits = 0; w.maybe = w.unsure = w.vague = 0; w.pushing = false; w.ran = false;
    w.stamped = NOPE;
    w.farMap = -1;
    w.val = new Array<ASet>(b.nvalues).fill(EMPTY);
    w.def = new Int32Array(b.nvalues);
    w.cur = new Array<ASet>(w.nst).fill(EMPTY);
    w.init = new Array<ASet>(w.nst).fill(EMPTY);
    w.refs.push(0);
    anObject(w, K_UNKNOWN, 0, 0, 0);
    slotsBegin(w);
    startsBegin(w);
}
