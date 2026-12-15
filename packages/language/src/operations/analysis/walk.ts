/**
 * The walk over the operations of one body, port of the compiler's `tc_an_walk.c`: control
 * (branches, loops, `do` blocks, jumps) and one case per operation.
 */

import { New, Op, OpFlag, Part, SlotFlag, SlotKind, Target, TypeFlag, BodyFlag, typeOf, type Operation } from '../form.js';
import {
    CONST, DIRECT, E_OPEN, E_SURE, EMPTY, F_BLOB, F_COPY, F_FN, F_HANDLE, F_HELD, F_NONE, FACT_STRICT, K_GIVEN, K_GLOBAL, K_MADE,
    MAX_ROUNDS, OP_LOOP, OP_SURE, P_ANY, P_CAPTURE, P_ELEMENT, P_FIELD, P_FIELDS, P_PAYLOAD, P_SELF, mk, objOf,
    type ASet, type State, LOOSE
} from './data.js';
import {
    anObject, made, marked, one, origin, placed, readValue, reach, seal, subset, sureOf, union, hold, transfer, type Walk, exactClear, exactJoin, exactLeave, exactDropMade, madeBetween, namedReach, moreSet, M_SEVERAL
} from './state.js';
import { call, makeCoro, memoClear, resume, runOp } from './calls.js';
import { closureCheck, publish, store, write } from './checks.js';
import { recordsJoin, shareGiven, shareLeave, shareSettle } from './share.js';
import { ask, await_, awaitAll, ownerProcess, spawn } from './proc.js';

export function value(w: Walk, v: number): ASet { return v >= 0 ? w.val[v] : EMPTY; }

/** The values of the operation's list as sets on `sets`; the index of the first. */
export function args(w: Walk, o: Operation): { at: number; n: number } {
    const pool = w.b.pool, n = pool[o.args];
    const at = w.sets.n;
    for (let i = 0; i < n; i++) w.sets.at[at + i] = value(w, pool[o.args + 1 + i]);
    w.sets.n += n;
    for (let i = 0; i < n; i++) shareGiven(w, w.sets.at[at + i]);
    return { at, n };
}

function give(w: Walk, o: Operation, s: ASet): void {
    if (o.res < 0) return;
    w.val[o.res] = o.flags & OpFlag.CONST ? marked(w, s, CONST, 0) : s;
}

export function partOf(w: Walk, o: Operation): number {
    switch (o.part) {
        case Part.FIELD: return P_FIELD + w.partid[o.ref];
        case Part.ELEMENT: return P_ELEMENT;
        case Part.UNWRAPPED: return P_SELF;
        case Part.PAYLOAD: return P_PAYLOAD + (o.ref < 4000 ? o.ref : 4000);
        case Part.FIELDS: return P_FIELDS;
    }
    return P_ANY;
}

function save(w: Walk, dead: boolean): State {
    const n = w.nst;
    const s: State = { at: w.states.n, dead };
    if (!dead) for (let i = 0; i < n; i++) w.states.at[s.at + i] = w.cur[i];
    else for (let i = 0; i < n; i++) w.states.at[s.at + i] = EMPTY;
    w.states.n += n;
    return s;
}

/** The exact map of the point changed without a store: what was computed with the other one is not reused (`exact_moved`). */
function exactMoved(w: Walk, was: ASet): void {
    const now = w.cur[w.b.slots.length + 1];
    if (now.n !== was.n || (now.n && now.at !== was.at)) w.xgen++;
}

function load(w: Walk, s: State): void {
    const was = w.cur[w.b.slots.length + 1];
    if (!s.dead) for (let i = 0; i < w.nst; i++) w.cur[i] = w.states.at[s.at + i];
    w.dead = s.dead;
    exactMoved(w, was);
}

function joined(w: Walk, i: number, a: ASet, b: ASet): ASet {
    return i === w.b.slots.length ? recordsJoin(w, a, b) : i === w.b.slots.length + 1 ? exactJoin(w, a, b) : union(w, a, b);
}

function join(w: Walk, into: State): boolean {
    const n = w.nst;
    let grew = false;
    if (w.dead) return false;
    if (into.dead) {
        for (let i = 0; i < n; i++) w.states.at[into.at + i] = w.cur[i];
        into.dead = false;
        return true;
    }
    for (let i = 0; i < n; i++) {
        const old = w.states.at[into.at + i], all = joined(w, i, old, w.cur[i]);
        if (all.n !== old.n || (i === w.b.slots.length && !subset(w, all, old))) grew = true;
        w.states.at[into.at + i] = all;
    }
    return grew;
}

function merge(w: Walk, from: State): void {
    if (from.dead) return;
    if (w.dead) { load(w, from); return; }
    const was = w.cur[w.b.slots.length + 1];
    for (let i = 0; i < w.nst; i++) w.cur[i] = joined(w, i, w.cur[i], w.states.at[from.at + i]);
    exactMoved(w, was);
}

function frameOf(w: Walk, op: number) {
    for (let i = w.frames.length; i > 0; i--) if (w.frames[i - 1].op === op) return w.frames[i - 1];
    return undefined;
}

/**
 * A branch, loop or `do` being walked (the compiler's `branch`, `loop` and `block`), kept on an
 * explicit stack so that nesting as deep as the parser takes cannot run out of the call stack.
 * `next` runs when the range it asked for is walked: it asks for the next range, or gives the
 * index of the construct's last operation.
 */
interface Control {
    next(w: Walk): { from: number; to: number } | number;
}

function branch(w: Walk, at: number): { control: Control; from: number; to: number } {
    const ops = w.b.ops;
    const end = ops[at].b;
    let next = ops[at].a;
    const base = w.states.n;
    const before = save(w, w.dead), all = save(w, true);
    load(w, before);
    const control: Control = {
        next(w) {
            join(w, all);
            if (next === end) {
                load(w, all);
                w.states.n = base;
                return end;
            }
            const from = next + 1;
            next = ops[next].a;
            load(w, before);
            return { from, to: next };
        }
    };
    return { control, from: at + 1, to: next };
}

/** Every local name holds what any name holds: the head of a loop that does not settle. */
function widen(w: Walk, head: State): void {
    const slots = w.b.slots;
    let all = EMPTY;
    for (let i = 0; i < slots.length; i++) all = union(w, all, w.cur[i]);
    for (let i = 0; !head.dead && i < slots.length; i++) all = union(w, all, w.states.at[head.at + i]);
    for (let i = 0; i < slots.length; i++) if (slots[i].kind === SlotKind.LOCAL || slots[i].kind === SlotKind.TEMP) w.cur[i] = all;
}

/**
 * A new round begins (`round_begin`): what the names hold of the objects this loop makes is from an
 * earlier round, so it is no longer known to be the object of this round (`LOOSE`), and no exact
 * entry names one.
 */
function roundBegin(w: Walk, at: number, end: number): void {
    if (w.dead) return;
    const n = w.b.slots.length;
    for (let i = 0; i < n; i++) {
        const s = w.cur[i];
        let any = false;
        for (let k = 0; k < s.n && !any; k++) any = !(w.refs.at[s.at + k] & LOOSE) && madeBetween(w, objOf(w.refs.at[s.at + k]), at, end);
        if (!any) continue;
        const mark = w.tmp.n;
        for (let k = 0; k < s.n; k++) {
            const r = w.refs.at[s.at + k];
            w.tmp.push(madeBetween(w, objOf(r), at, end) ? (r | LOOSE) >>> 0 : r);
        }
        w.cur[i] = seal(w, mark);
    }
    exactDropMade(w, at, end);
}

function loop(w: Walk, at: number): { control: Control; from: number; to: number } {
    const ops = w.b.ops;
    const end = ops[at].b, step = ops[at].a;
    const base = w.states.n;
    let round = 0, grown = 0, inStep = false;
    const head = save(w, w.dead);
    const depth = w.frames.length;
    w.frames.push({ op: at, brk: save(w, true), cont: save(w, true) });
    w.loops++;
    const said = w.an.diags.length;
    const begin = (): { from: number; to: number } => {
        w.an.diags.length = said;
        grown = w.grow;
        memoClear(w);
        w.an.stats.rounds++;
        w.frames[depth].brk.dead = w.frames[depth].cont.dead = true;
        load(w, head);
        if (round >= MAX_ROUNDS && !w.dead) widen(w, head);
        roundBegin(w, at, end);
        inStep = false;
        return { from: at + 1, to: step };
    };
    const control: Control = {
        next(w) {
            if (!inStep) {
                merge(w, w.frames[depth].cont);
                if (step !== end) {
                    inStep = true;
                    return { from: step + 1, to: end };
                }
            }
            if (!((!join(w, head) || head.dead) && grown === w.grow)) {
                round++;
                return begin();
            }
            load(w, w.frames[depth].brk);
            if (round >= MAX_ROUNDS) {
                w.an.stats.unsettled++; w.flags |= FACT_STRICT;
                if (!w.dead) widen(w, head);
            }
            w.loops--;
            w.frames.length = depth;
            w.states.n = base;
            return end;
        }
    };
    return { control, ...begin() };
}

function block(w: Walk, at: number): { control: Control; from: number; to: number } {
    const end = w.b.ops[at].b;
    const base = w.states.n, depth = w.frames.length;
    w.frames.push({ op: at, brk: save(w, true), cont: save(w, true) });
    const control: Control = {
        next(w) {
            merge(w, w.frames[depth].brk);
            w.frames.length = depth;
            w.states.n = base;
            return end;
        }
    };
    return { control, from: at + 1, to: end };
}

function jump(w: Walk, op: number, again: boolean, ends: boolean): void {
    const f = frameOf(w, op);
    if (f) join(w, again ? f.cont : f.brk);
    if (ends) w.dead = true;
}

function resultAdd(w: Walk, k: number, v: ASet): void {
    while (w.results.length <= k) w.results.push(EMPTY);
    const all = union(w, w.results[k], v);
    if (all.n !== w.results[k].n) w.grow++;
    w.results[k] = all;
}

function leave(w: Walk, o: Operation): void {
    const pool = w.b.pool;
    if (!o.args) resultAdd(w, 0, value(w, o.a));
    for (let k = 0; o.args && k < pool[o.args]; k++) resultAdd(w, k, value(w, pool[o.args + 1 + k]));
}

/** The objects a slot reaches at a `yield`: kept by the coroutine instance across it. */
/** A reference crosses a suspension only if an operand or a live slot uses it again. */
function suspended(w: Walk, at: number, o: Operation): void {
    const slot = w.b.slots.length + 2 + o.a;
    if (o.kind === Op.GET) w.localFlow = union(w, w.localFlow, w.cur[slot]);
    if (o.kind === Op.SET) w.cur[slot] = EMPTY;
    const before = w.previousYield[at];
    if (before < 1) return;
    function use(v: number): void {
        if (v >= 0 && w.def[v] < before) w.localFlow = union(w, w.localFlow, value(w, v));
    }
    const step = o.kind === Op.NEW && o.part === New.STRUCT ? 2 : 1;
    for (let i = 0; i < w.b.pool[o.args]; i += step) use(w.b.pool[o.args + i + 1]);
    switch (o.kind) {
        case Op.COPY: case Op.STORE: case Op.SEND: case Op.ASK: case Op.POST:
            use(o.b); use(o.a); break;
        case Op.READ: case Op.WRITE: case Op.CALL: case Op.RUN: case Op.SPAWN:
        case Op.AWAIT: case Op.AWAITALL: case Op.MAKECORO: case Op.RESUME: case Op.PUBLISH:
        case Op.OWNER: case Op.YIELD: case Op.RETURN: case Op.FAIL:
            use(o.a); break;
        case Op.SET: use(o.b); break;
    }
}

function keptAcross(w: Walk): void {
    if (w.b.flags & BodyFlag.CORO) w.cur.copyWithin(w.b.slots.length + 2, 0, w.b.slots.length);
    let all = EMPTY;
    for (let i = 0; i < w.b.slots.length; i++) all = union(w, all, w.cur[i]);
    const r = reach(w, all);
    for (let i = 0; i < r.n; i++) {
        const obj = objOf(w.refs.at[r.at + i]);
        const kind = w.okind[obj];
        if ((kind !== K_MADE && kind !== K_GIVEN) || (w.oflags[obj] & (F_HELD | F_NONE))) continue;
        w.oflags[obj] |= F_HELD;
        w.grow++;
    }
}

function yield_(w: Walk, o: Operation): void {
    const b = w.b;
    const n = o.b > 1 ? o.b : 1;
    let param = 0;
    leave(w, o);
    {   // the code that resumes this body holds what was yielded
        let out = o.args ? EMPTY : value(w, o.a);
        for (let k = 0; o.args && k < b.pool[o.args]; k++) out = union(w, out, value(w, b.pool[o.args + 1 + k]));
        namedReach(w, out);
    }
    shareLeave(w);
    keptAcross(w);
    if (o.res < 0) return;
    for (let k = 0; k < n; k++) w.val[o.res + k] = one(w, mk(0, 0));
    if (n !== b.params.length) return;
    for (let s = 0; s < b.slots.length && param < n; s++)
        if (b.slots[s].kind === SlotKind.PARAM) {     // each resume gives its own objects under the parameter's one id
            for (let i = 0; i < w.init[s].n; i++) moreSet(w, objOf(w.refs.at[w.init[s].at + i]), M_SEVERAL);
            w.val[o.res + param++] = w.init[s];
        }
}

function partValue(w: Walk, o: Operation, v: number): ASet {
    const from = v >= 0 ? w.b.ops[w.def[v]] : undefined;
    if (!(o.flags & OpFlag.COPIED) || !from || (from.kind === Op.READ && (from.flags & OpFlag.COPIED))) return value(w, v);
    return placed(w, value(w, v));
}

function newPart(w: Walk, obj: number, p: number, v: ASet, sure: boolean): void { hold(w, obj, p, v, (v.n ? E_OPEN : 0) | (sure ? E_SURE : 0)); }

function make(w: Walk, at: number, o: Operation): void {
    const pool = w.b.pool, n = pool[o.args];
    const t = typeOf(w.b, o.res);
    const received = o.part === New.COPY && (t < 0 || (w.p.types[t].flags & TypeFlag.FN) !== 0);
    const obj = made(w, at, origin(w, at), 0,
        (o.flags & OpFlag.COPIED ? F_COPY : 0) | (o.part === New.HANDLE ? F_HANDLE : 0) | (received ? F_BLOB : 0));
    if (o.part === New.STRUCT)
        for (let i = 0; i + 1 < n; i += 2) {
            const v = partValue(w, o, pool[o.args + 1 + i]);
            const name = pool[o.args + 2 + i];
            newPart(w, obj, name < 0 ? P_ANY : P_FIELD + w.partid[name], v, sureOf(w, v).n > 0);
        }
    else if (o.part === New.ARRAY) {
        let all = EMPTY, sure = true;
        for (let i = 0; i < n; i++) {
            const v = partValue(w, o, pool[o.args + 1 + i]);
            if (v.n && !sureOf(w, v).n) sure = false;
            all = union(w, all, v);
        }
        newPart(w, obj, P_ELEMENT, all, sure);
    } else if (o.part === New.VARIANT)
        for (let i = 0; i < n; i++) {
            const v = partValue(w, o, pool[o.args + 1 + i]);
            newPart(w, obj, P_PAYLOAD + (i < 4000 ? i : 4000), v, sureOf(w, v).n > 0);
        }
    give(w, o, one(w, mk(obj, 0)));
}

function makeFn(w: Walk, at: number, o: Operation): void {
    const pool = w.b.pool;
    const obj = made(w, at, origin(w, at), 0, F_FN);
    w.ofn[obj] = o.part === Target.BODY ? o.ref : -2 - o.ref;
    for (let i = 0; i < pool[o.args]; i++) {
        const v = value(w, pool[o.args + 1 + i]);
        hold(w, obj, P_CAPTURE + i, v, sureOf(w, v).n ? E_SURE : 0);
    }
    closureCheck(w, o, obj);
    give(w, o, one(w, mk(obj, 0)));
}

function fresh(w: Walk, at: number, o: Operation): void {
    const n = (o.kind === Op.AWAIT || o.kind === Op.AWAITALL) && o.b > 1 ? o.b : 1;
    for (let k = 0; o.res >= 0 && k < n; k++) w.val[o.res + k] = one(w, mk(made(w, at, origin(w, at), k, 0), 0));
}

function freshAt(w: Walk, r: number, site: number): boolean {
    const all = reach(w, one(w, r));
    for (let i = 0; i < all.n; i++) {
        const o = objOf(w.refs.at[all.at + i]);
        if (w.okind[o] !== K_MADE || (w.oflags[o] & F_BLOB) || w.oa[o] !== site) return false;
    }
    return true;
}

/** An item copy: the const and direct marks of the iterated value, except for a fresh object of the `next` call (answer 16.11). */
function item(w: Walk, o: Operation): ASet {
    const of = value(w, o.b), v = value(w, o.a);
    let marks = 0;
    const mark = w.tmp.n, site = w.def[o.a];
    for (let i = 0; i < of.n; i++) marks |= w.refs.at[of.at + i] & (CONST | DIRECT);
    if (!marks) return v;
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i];
        w.tmp.push(freshAt(w, r, site) ? r : (r | marks) >>> 0);
    }
    return seal(w, mark);
}

function global(w: Walk, at: number, o: Operation): ASet {
    const g = w.p.globals[o.ref];
    const mark = w.tmp.n;
    let whole = false;
    for (let i = 0; i < g.nfns; i++) {
        const f = w.p.gfns[g.fns + i];
        if (f.field !== undefined) continue;
        const obj = made(w, at, origin(w, at), i, F_FN);
        w.ofn[obj] = f.body;
        w.tmp.push(mk(obj, CONST));
        whole = true;
    }
    if (g.open || !whole) w.tmp.push(mk(anObject(w, K_GLOBAL, o.ref, 0, 0), CONST));
    return seal(w, mark);
}

function get(w: Walk, o: Operation): void {
    const s = w.b.slots[o.a];
    let v = w.cur[o.a];
    const copied = s.kind === SlotKind.CAPTURE && (w.b.flags & BodyFlag.BUILDER) !== 0;
    if (!copied && (s.flags & (SlotFlag.CONST | SlotFlag.CONST_TYPE))) v = marked(w, v, CONST, 0);
    give(w, o, v);
}

function operation(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const sets = w.sets.n;
    if (w.b.flags & BodyFlag.CORO) suspended(w, at, o);
    switch (o.kind) {
        case Op.NEW: make(w, at, o); break;
        case Op.COPY: give(w, o, o.flags & OpFlag.ITEM ? item(w, o) : value(w, o.a)); break;
        case Op.READ:
            if (o.flags & OpFlag.OWNER) ownerProcess(w, at);
            else give(w, o, readValue(w, value(w, o.a), partOf(w, o)));
            break;
        case Op.WRITE: write(w, o, value(w, o.a), undefined); break;
        case Op.STORE: store(w, at, value(w, o.a), partOf(w, o), value(w, o.b)); break;
        case Op.CALL: call(w, at); break;
        case Op.MAKEFN: makeFn(w, at, o); break;
        case Op.RUN: runOp(w, at); break;
        case Op.MAKECORO: makeCoro(w, at); break;
        case Op.RESUME: resume(w, at); break;
        case Op.SPAWN: case Op.OWNER: spawn(w, at); break;
        case Op.AWAIT: fresh(w, at, o); await_(w, at); break;
        case Op.AWAITALL: fresh(w, at, o); awaitAll(w, at); break;
        case Op.ASK: case Op.POST: transfer(w, value(w, o.b)); ask(w, at); exactClear(w); break;
        case Op.PUBLISH: publish(w, o); exactClear(w); break;
        case Op.SEND: transfer(w, value(w, o.b)); exactClear(w); break;
        case Op.GET: get(w, o); break;
        case Op.SET: w.cur[o.a] = value(w, o.b); break;
        case Op.GLOBAL: give(w, o, global(w, at, o)); break;
        case Op.YIELD: yield_(w, o); exactClear(w); exactLeave(w); break;
        case Op.RETURN: leave(w, o); shareLeave(w); exactLeave(w); w.dead = true; break;
        case Op.FAIL: w.dead = true; break;
        case Op.BREAK: jump(w, o.a, false, true); break;
        case Op.BREAKIF: jump(w, o.a, false, false); break;
        case Op.CONTINUE: jump(w, o.a, true, true); break;
        case Op.LEAVE: jump(w, o.a, false, true); break;
        default: break;
    }
    if (w.given.n) shareSettle(w);
    w.sets.n = sets;
}

/** Walks the operations from `from` up to `to`, the constructs inside them included. */
function range(w: Walk, from: number, to: number): void {
    const ops = w.b.ops;
    const open: { control: Control; to: number }[] = [];
    let i = from, end = to;
    while (!w.replay || (!w.replay.error && !(w.flags & FACT_STRICT))) {
        if (i < end) {
            const kind = ops[i].kind;
            if (kind === Op.BRANCH || kind === Op.LOOP || kind === Op.DO) {
                const entered = kind === Op.BRANCH ? branch(w, i) : kind === Op.LOOP ? loop(w, i) : block(w, i);
                open.push({ control: entered.control, to: end });
                i = entered.from; end = entered.to;
            } else {
                operation(w, i);
                i++;
            }
            continue;
        }
        const top = open[open.length - 1];
        if (!top) return;
        const next = top.control.next(w);
        if (typeof next === 'number') {
            open.pop();
            i = next + 1; end = top.to;
        } else {
            i = next.from; end = next.to;
        }
    }
}

export function walkBody(w: Walk): void {
    const b = w.b, ops = b.ops, nops = ops.length;
    let exited = false, loops = 0;
    const open: number[] = [];
    w.opf = new Uint8Array(nops + 1);
    for (let i = 0; i < nops; i++) {
        const o = ops[i];
        for (; open.length && (open[open.length - 1] >>> 1) < i; open.pop()) loops -= open[open.length - 1] & 1;
        const nested = open.length > 0;
        w.opf[i] = (loops ? OP_LOOP : 0) | (!nested && !exited ? OP_SURE : 0);
        if ((nested && o.kind === Op.RETURN) || o.kind === Op.YIELD) exited = true;
        if (o.kind === Op.BRANCH || o.kind === Op.LOOP || o.kind === Op.DO) {
            open.push((o.b << 1) | (o.kind === Op.LOOP ? 1 : 0));
            if (o.kind === Op.LOOP) loops++;
        }
    }
    for (let i = 0, previous = -1; i < nops; i++) {
        const o = ops[i], kind = o.kind;
        if (w.b.flags & BodyFlag.CORO) {
            w.previousYield[i] = previous;
            if (kind === Op.YIELD) previous = i;
        }
        const several = o.b > 1 && (kind === Op.CALL || kind === Op.RUN || kind === Op.AWAIT || kind === Op.AWAITALL || kind === Op.RESUME || kind === Op.YIELD);
        for (let k = 0; o.res >= 0 && k < (several ? o.b : 1); k++) w.def[o.res + k] = i;
    }
    w.an.stats.walks++;
    range(w, 0, nops);
    if (!w.dead) { shareLeave(w); exactLeave(w); }
    w.an.stats.objects += w.nobjs;
    w.an.stats.edges += w.nedges;
}
