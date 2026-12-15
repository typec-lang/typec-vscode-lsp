/**
 * Sharing with other processes, port of the compiler's `tc_an_share.c`: sharing records and their
 * end, the shared checks of a write, the sharing needs, the owner's payload, and the records the
 * initializers leave to every body. An error is given only when it is certain.
 */

import { BodyFlag, Op, SlotKind, type Operation } from '../form.js';
import {
    E_CHANGED, E_SURE, EMPTY, F_BLOB, F_HANDLE, F_NONE, FACT_GIVES, IN_CHILD, IN_OWNER, IN_PARENT, K_GLOBAL, K_INPUT, K_MADE, K_PART,
    K_REST, K_UNKNOWN, MARKS, NEED_SHARED_RUN, NEED_SHARED_WRITE, NOPE, DEPTH, P_ANY, P_ELEMENT, P_FIELDS, P_HELD, P_OWNED, P_SELF, Rule,
    SH_FROZEN, SH_LOCAL, SH_MAYBE, SH_OWNER, SH_SURE, SITE_START, SURE, mk, objOf,
    type ASet, type Need, type Via
} from './data.js';
import {
    anObject, edgeOf, many, marked, ofGlobal, one, oneObject, part, reach, reachAll, reachSure, reachSureBut, root, seal, sureOf, union,
    type Walk, exactDropReach, severalAbove
} from './state.js';
import { effectsOf } from './effects.js';
import { needAdd, written } from './checks.js';
import { room } from './calls.js';
import { say } from './report.js';
import { value } from './walk.js';

export function records(w: Walk): ASet { return w.cur[w.b.slots.length]; }

function outside(w: Walk, o: number): boolean { return w.okind[o] !== K_MADE && w.okind[o] !== K_GLOBAL; }

function named(w: Walk, o: number): boolean { return outside(w, o) && w.okind[o] !== K_UNKNOWN && !(w.oflags[o] & F_BLOB); }

/** The marks of the record at `recs[i]`, all its entries merged; `i` moves past them. */
function marksOf(w: Walk, recs: ASet, i: { v: number }): number {
    const r = w.refs.at[recs.at + i.v] >>> 4;
    let m = 0;
    for (; i.v < recs.n && w.refs.at[recs.at + i.v] >>> 4 === r; i.v++) m |= w.refs.at[recs.at + i.v] & 15;
    return m;
}

/** The active records after a join: one active on one side only is maybe. */
export function recordsJoin(w: Walk, a: ASet, b: ASet): ASet {
    if (a.at === b.at && a.n === b.n) return a;
    const mark = w.tmp.n, i = { v: 0 }, k = { v: 0 };
    while (i.v < a.n || k.v < b.n) {
        const ra = i.v < a.n ? w.refs.at[a.at + i.v] >>> 4 : NOPE, rb = k.v < b.n ? w.refs.at[b.at + k.v] >>> 4 : NOPE;
        const r = ra < rb ? ra : rb;
        let m = ra === rb ? 0 : SH_MAYBE;
        if (ra === r) m |= marksOf(w, a, i);
        if (rb === r) m |= marksOf(w, b, k);
        w.tmp.push(((r << 4) | m) >>> 0);
    }
    return seal(w, mark);
}

function setEntry(w: Walk, r: number, keep: boolean, m: number): void {
    const recs = records(w);
    const mark = w.tmp.n;
    for (let i = 0; i < recs.n; i++) if (w.refs.at[recs.at + i] >>> 4 !== r) w.tmp.push(w.refs.at[recs.at + i]);
    if (keep) w.tmp.push(((r << 4) | m) >>> 0);
    w.cur[w.b.slots.length] = seal(w, mark);
}

export function shareEnd(w: Walk, r: number): void { setEntry(w, r, false, 0); }

export function shareLoosen(w: Walk, r: number): void {
    const recs = records(w);
    for (let i = 0; i < recs.n; i++) if (w.refs.at[recs.at + i] >>> 4 === r) { setEntry(w, r, true, SH_MAYBE); return; }
}

/** A record whose handle `v` reaches is maybe after this operation: the other code may await it. */
export function shareGiven(w: Walk, v: ASet): void {
    const recs = records(w);
    let all = EMPTY;
    for (const i = { v: 0 }; i.v < recs.n && v.n;) {
        const r = w.refs.at[recs.at + i.v] >>> 4, m = marksOf(w, recs, i), h = w.shares[r].handle;
        if ((m & SH_MAYBE) || !h || h === NOPE || (w.shares[r].flags & SH_FROZEN)) continue;
        if (!all.n) all = reachAll(w, v);
        for (let k = 0; k < all.n; k++)
            if (objOf(w.refs.at[all.at + k]) === h) { w.given = union(w, w.given, one(w, (r << 4) >>> 0)); break; }
    }
}

export function shareSettle(w: Walk): void {
    for (let i = 0; i < w.given.n; i++) shareLoosen(w, w.refs.at[w.given.at + i] >>> 4);
    w.given = EMPTY;
}

function stampSet(w: Walk, all: ASet): void {
    if (w.nobjs > w.stamp.length) {
        let cap = w.stamp.length;
        while (cap < w.nobjs) cap *= 2;
        const n = new Uint32Array(cap); n.set(w.stamp); w.stamp = n;
    }
    if (++w.sepoch > 0xFFFFFFFF) { w.stamp.fill(0); w.sepoch = 1; }
    for (let i = 0; i < all.n; i++) w.stamp[objOf(w.refs.at[all.at + i])] = w.sepoch;
    w.stamped = NOPE;
}

/** Whether `obj` is certainly in the stamped reach, or a part of an object in it whose part the body did not store into. */
function within(w: Walk, obj: number): boolean {
    if (severalAbove(w, obj)) return false;
    for (;;) {
        if (obj < w.stamp.length && w.stamp[obj] === w.sepoch) return true;
        const kind = w.okind[obj];
        if (kind !== K_PART && kind !== K_REST) return false;
        if (kind === K_PART) {
            const p = w.ob[obj];
            if (p === P_OWNED) return false;
            const e = edgeOf(w, w.oa[obj], p);
            if (e >= 0 && (p !== P_ELEMENT || (w.eflags[e] & E_CHANGED))) return false;
        }
        obj = w.oa[obj];
    }
}

function allWithin(w: Walk, v: ASet): boolean {
    for (let i = 0; i < v.n; i++) if (many(w, w.refs.at[v.at + i]) || !within(w, objOf(w.refs.at[v.at + i]))) return false;
    return v.n > 0;
}

function stampRecord(w: Walk, r: number): ASet {
    const sh = w.shares[r];
    if (sh.grow !== w.grow) {
        sh.reach = reachSure(w, sh.roots);
        sh.grow = w.grow;
    }
    if (w.stamped === r && w.stampgrow === w.grow) return sh.reach;
    stampSet(w, sh.reach);
    w.stamped = r; w.stampgrow = w.grow;
    return sh.reach;
}

/** The frozen record of the owner that runs or may run: not refused in the owner. */
function ownFinal(w: Walk, r: number): boolean {
    const h = w.shares[r].handle;
    return w.in === IN_OWNER && (w.shares[r].flags & SH_FROZEN) !== 0 && (w.ownHandle === NOPE || h === w.ownHandle || h === NOPE);
}

function recsOf(w: Walk): ASet { return w.in === IN_CHILD ? one(w, (w.rec << 4) >>> 0) : records(w); }

function parentReaches(w: Walk, v: ASet): boolean {
    let all = EMPTY;
    for (let i = 0; i < w.b.slots.length; i++) all = union(w, all, w.cur[i]);
    stampSet(w, reach(w, all));
    for (let i = 0; i < v.n; i++) {
        const obj = objOf(w.refs.at[v.at + i]);
        if (!outside(w, obj) && !within(w, obj)) return false;
    }
    return true;
}

function hit(w: Walk, v: ASet): number {
    const recs = recsOf(w);
    for (const i = { v: 0 }; i.v < recs.n && v.n;) {
        const r = w.refs.at[recs.at + i.v] >>> 4, m = marksOf(w, recs, i);
        if ((m & SH_MAYBE) || ownFinal(w, r)) continue;
        stampRecord(w, r);
        if (!allWithin(w, v) || (w.in === IN_OWNER && (w.shares[r].flags & SH_OWNER) && !parentReaches(w, v))) continue;
        return r;
    }
    return -1;
}

function needTops(w: Walk, kind: number, all: ASet, obj: number, args: number, nargs: number, mask: bigint): void {
    const tops: number[] = [];
    for (let i = 0; i < all.n; i++) {
        const top = objOf(w.refs.at[all.at + i]);
        const k = w.okind[top];
        if (severalAbove(w, top) || severalAbove(w, obj)) continue;
        if (named(w, top) && ((k !== K_PART && k !== K_REST) || !within(w, w.oa[top]))) tops.push(top);
    }
    for (const top of tops) needAdd(w, kind, top, obj, args, nargs, mask);
}

function single(w: Walk, v: ASet): number {
    for (let i = 1; i < v.n; i++) if (objOf(w.refs.at[v.at + i]) !== objOf(w.refs.at[v.at])) return NOPE;
    return v.n ? objOf(w.refs.at[v.at]) : NOPE;
}

function sayHit(w: Walk, o: Operation, via: Via | undefined, r: number): void {
    const at = via && via.at ? via.at : o;
    const line = w.shares[r].line;
    if (w.in === IN_CHILD)
        say(w, w.inAt!.line, w.inAt!.col, Rule.SHARED_WRITE, 'this spawned function writes what it captures: its parent shares that data');
    else if (w.shares[r].flags & SH_FROZEN)
        say(w, at.line, at.col, Rule.SHARED_WRITE, 'this write changes the final value of a shared owner: it is frozen');
    else if (w.in === IN_OWNER)
        say(w, w.inAt!.line, w.inAt!.col, Rule.SHARED_WRITE, `this 'when' body runs in the owner and writes data shared with the process started on line ${line}`);
    else if (via && via.name)
        say(w, at.line, at.col, Rule.SHARED_WRITE, `'${via.name}' writes data shared with the process spawned on line ${line}`);
    else say(w, at.line, at.col, Rule.SHARED_WRITE, `this write changes data shared with the process spawned on line ${line}`);
}

function addTo(w: Walk, into: ASet, v: ASet, marks: number): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < v.n; i++) {
        const obj = objOf(w.refs.at[v.at + i]);
        if (outside(w, obj)) w.tmp.push(mk(obj, marks));
    }
    const all = union(w, into, seal(w, mark));
    if (all.n !== into.n) w.grow++;
    return all;
}

/** The shared checks of a write (rule 2.4): a write certainly in a certain record is refused; one outside object not hit is a need. */
export function shareWrite(w: Walk, o: Operation, v: ASet, via: Via | undefined): void {
    if (w.unsure) return;
    const mark = w.tmp.n;
    for (let i = 0; i < v.n; i++) if (!(w.oflags[objOf(w.refs.at[v.at + i])] & F_NONE)) w.tmp.push(w.refs.at[v.at + i]);
    v = seal(w, mark);
    const once = single(w, v);
    if (w.in === IN_OWNER) w.owrites = addTo(w, w.owrites, v, once !== NOPE ? SURE : 0);
    const r = hit(w, v);
    if (r >= 0) { sayHit(w, o, via, r); return; }
    if (w.in === IN_CHILD || once === NOPE || !named(w, once)) return;
    const recs = records(w);
    for (const i = { v: 0 }; i.v < recs.n;) {
        const rr = w.refs.at[recs.at + i.v] >>> 4, m = marksOf(w, recs, i);
        if (!(m & SH_MAYBE) && !ownFinal(w, rr)) needTops(w, NEED_SHARED_WRITE, stampRecord(w, rr), once, 0, 0, 0n);
    }
}

/** A write for sharing only: the resume of a coroutine instance. */
export function swrite(w: Walk, o: Operation, v: ASet, via: Via | undefined): void {
    v = written(w, v);
    shareWrite(w, o, v, via);
    if (w.in === IN_PARENT && !w.quiet) w.swrites = addTo(w, w.swrites, v, single(w, v) !== NOPE && !w.unsure ? SURE : 0);
}

/** A run of a value from outside while a certain record is active: a sharing need of the caller. */
export function shareRun(w: Walk, fns: ASet, args: number, nargs: number, mask: bigint): void {
    if (w.unsure) return;
    const recs = recsOf(w);
    for (const i = { v: 0 }; i.v < recs.n;) {
        const r = w.refs.at[recs.at + i.v] >>> 4, m = marksOf(w, recs, i);
        if ((m & SH_MAYBE) || ownFinal(w, r)) continue;
        const all = stampRecord(w, r);
        for (let k = 0; k < fns.n; k++) needTops(w, NEED_SHARED_RUN, all, objOf(w.refs.at[fns.at + k]), args, nargs, mask);
    }
}

function keepRecord(w: Walk, site: number, origin: number, roots: ASet, line: number, col: number, flags: number): number {
    let r = w.shares.findIndex(s => s.site === site && s.origin === origin);
    roots = marked(w, roots, 0, MARKS & ~SURE);
    if (r < 0) {
        w.shares.push({ site, origin, roots, reach: EMPTY, line, col, flags, grow: NOPE, handle: 0, exits: 0, sure: 0 });
        w.grow++;
        return w.shares.length - 1;
    }
    const sh = w.shares[r];
    const all = union(w, sh.roots, roots);
    if (all.n !== sh.roots.n || (sh.flags | flags) !== sh.flags) w.grow++;
    sh.roots = all;
    sh.flags |= flags;
    sh.grow = NOPE;
    if (w.stamped === r) w.stamped = NOPE;
    return r;
}

export function shareHolder(w: Walk, r: number, handle: ASet): void {
    const h = handle.n === 1 ? objOf(w.refs.at[handle.at]) : NOPE;
    if (!w.shares[r].handle) w.shares[r].handle = h;
    else if (w.shares[r].handle !== h) w.shares[r].handle = NOPE;
}

function inLeft(w: Walk, r: number): boolean { return w.left.includes(r); }

/** A left record of earlier facts, kept for the next facts of a recursive group. */
export function shareKeep(w: Walk, site: number, origin: number, roots: ASet, line: number, flags: number, handle: ASet): void {
    const r = keepRecord(w, site, origin, roots, line, 0, flags & SH_FROZEN);
    if (flags & SH_FROZEN) shareHolder(w, r, handle);
    if (inLeft(w, r)) { w.shares[r].sure &= flags & SH_SURE ? 1 : 0; return; }
    w.left.push(r);
    w.shares[r].exits = w.exits;
    w.shares[r].sure = flags & SH_SURE ? 1 : 0;
}

/** At a `RETURN`, a `YIELD` and the end of a body: each active record is left to the callers. */
export function shareLeave(w: Walk): void {
    const recs = records(w);
    w.exits++;
    for (const i = { v: 0 }; i.v < recs.n;) {
        const r = w.refs.at[recs.at + i.v] >>> 4, m = marksOf(w, recs, i);
        const sh = w.shares[r];
        if (sh.flags & SH_LOCAL) continue;
        if (!inLeft(w, r)) { w.left.push(r); sh.exits = 0; sh.sure = w.exits === 1 ? 1 : 0; w.grow++; }
        sh.exits++;
        if (m & SH_MAYBE) sh.sure = 0;
    }
}

export function shareSure(w: Walk, r: number): boolean { return w.shares[r].sure !== 0 && w.shares[r].exits === w.exits; }

/** Data nobody writes: a global's own data, and what a frozen record reaches but the owner's own. */
function readOnly(w: Walk): ASet {
    let fixed = EMPTY;
    for (const sh of w.shares)
        if ((sh.flags & SH_FROZEN) && (w.ownHandle === NOPE || sh.handle !== w.ownHandle)) fixed = union(w, fixed, reach(w, sh.roots));
    const mark = w.tmp.n;
    for (let i = 0; i < w.nobjs; i++) if (ofGlobal(w, i)) w.tmp.push(mk(i, 0));
    return union(w, fixed, seal(w, mark));
}

/** The owner's payload: the certain reach of the owner's values, but read-only data. */
function payload(w: Walk): ASet {
    const fixed = readOnly(w);
    const mark = w.tmp.n;
    for (let i = 0; i < w.nedges; i++)
        if (w.epart[i] === P_OWNED && w.eto[i].n === 1) w.tmp.push(mk(objOf(w.refs.at[w.eto[i].at]), SURE));
    for (let i = 0; i < w.nobjs; i++)
        if (w.okind[i] === K_PART && w.ob[i] === P_OWNED) w.tmp.push(mk(i, SURE));
    const all = reachSureBut(w, seal(w, mark), fixed);
    for (let i = 0; i < all.n; i++)
        if (!(w.oflags[objOf(w.refs.at[all.at + i])] & F_HANDLE)) w.tmp.push(w.refs.at[all.at + i]);
    return seal(w, mark);
}

function escapePayload(w: Walk, given: ASet): void {
    if (w.in !== IN_OWNER || !given.n || w.unsure) return;
    const kept = payload(w);
    if (!kept.n) return;
    const all = reachSure(w, given);
    stampSet(w, kept);
    for (let i = 0; i < all.n; i++) {
        if (!within(w, objOf(w.refs.at[all.at + i]))) continue;
        say(w, w.inAt!.line, w.inAt!.col, Rule.PAYLOAD_ESCAPE, 'this \'when\' body gives the owner\'s payload to another process: it must stay in its owner');
        return;
    }
}

/** The check inside a `when` body: a made object its parameter certainly holds that a spawn certainly reaches. */
export function shareOwnPayload(w: Walk, roots: ASet, o: Operation): void {
    if (w.in !== IN_PARENT || w.maybe || w.unsure || !(w.b.flags & BodyFlag.WHEN) || !roots.n) return;
    let slot = 0;
    while (slot < w.b.slots.length && w.b.slots[slot].kind !== SlotKind.PARAM) slot++;
    if (slot === w.b.slots.length) return;
    const x = anObject(w, K_INPUT, slot, 0, 0);
    const given = reachSure(w, roots), fixed = readOnly(w);
    const mark = w.tmp.n;
    for (let i = 0; i < w.nobjs; i++) if (root(w, i) === x) w.tmp.push(mk(i, SURE));
    stampSet(w, reachSureBut(w, seal(w, mark), fixed));
    for (let i = 0; i < given.n; i++) {
        const obj = objOf(w.refs.at[given.at + i]);
        if (outside(w, obj) || (w.oflags[obj] & F_HANDLE) || !within(w, obj)) continue;
        say(w, o.line, o.col, Rule.PAYLOAD_ESCAPE, 'this \'when\' body gives the owner\'s payload to another process: it must stay in its owner');
        return;
    }
}

function gave(w: Walk, roots: ASet): void {
    const all = reachSure(w, roots);
    stampSet(w, all);
    const mark = w.tmp.n;
    for (let i = 0; i < all.n; i++) {
        const o = objOf(w.refs.at[all.at + i]);
        const k = w.okind[o];
        if (named(w, o) && ((k !== K_PART && k !== K_REST) || !within(w, w.oa[o]))) w.tmp.push(mk(o, SURE));
    }
    const got = union(w, w.gave, seal(w, mark));
    if (got.n !== w.gave.n) w.grow++;
    w.gave = got;
}

/** What a callee gave to a process: refused in the owner when it holds the payload, and passed on. */
export function shareGave(w: Walk, v: ASet): void {
    if (w.in === IN_CHILD || !v.n || w.unsure) return;
    escapePayload(w, v);
    gave(w, v);
}

/** What enters an owner's data: recorded as the keeps in an owner. */
export function shareInbound(w: Walk, v: ASet): void {
    if (!v.n || w.unsure) return;
    const all = reachSure(w, v);
    const mark = w.tmp.n;
    for (let i = 0; i < all.n; i++) {
        const o = objOf(w.refs.at[all.at + i]);
        if (outside(w, o) && !(w.oflags[o] & F_HANDLE)) w.tmp.push(mk(o, SURE));
    }
    const got = union(w, w.okeeps, seal(w, mark));
    if (got.n !== w.okeeps.n) w.grow++;
    w.okeeps = got;
}

/** The start of a sharing record. */
export function shareStart(w: Walk, site: number, origin: number, roots: ASet, line: number, col: number, flags: number): number {
    exactDropReach(w, roots);
    if (w.in === IN_CHILD && !(flags & SH_FROZEN)) {
        let r = w.rec;
        const sh = w.shares[r];
        const all = union(w, sh.roots, marked(w, roots, 0, MARKS & ~SURE));
        if (all.n !== sh.roots.n) w.grow++;
        sh.roots = all; sh.grow = NOPE;
        w.stamped = NOPE;
        if (w.maybe || w.unsure) return r;
        r = keepRecord(w, site, origin, roots, line, col, flags);
        setEntry(w, r, true, 0);
        return r;
    }
    const r = keepRecord(w, site, origin, roots, line, col, flags);
    setEntry(w, r, true, w.maybe || w.unsure ? SH_MAYBE : 0);
    const all = reach(w, w.shares[r].roots);
    for (let i = 0; !(flags & SH_LOCAL) && i < all.n; i++)
        if (outside(w, objOf(w.refs.at[all.at + i]))) { w.flags |= FACT_GIVES; break; }
    if (!(flags & (SH_LOCAL | SH_FROZEN))) { escapePayload(w, roots); if (!w.unsure) gave(w, roots); }
    return r;
}

function sureWritten(w: Walk, writes: ASet): boolean {
    for (let i = 0; i < writes.n; i++) {
        const r = w.refs.at[writes.at + i];
        if ((r & SURE) && within(w, objOf(r))) return true;
    }
    return false;
}

/** Whether a sharing need of a callee is hit with the caller's objects. */
export function shareNeedHit(w: Walk, need: Need, p: ASet, wr: ASet, args: number): boolean {
    const sp = sureOf(w, p);
    if (!sp.n || !wr.n) return false;
    if (need.kind === NEED_SHARED_WRITE) { stampSet(w, reachSure(w, sp)); return allWithin(w, wr); }
    for (let i = 0; i < wr.n; i++) {
        const qmark = w.qruns.length, amark = w.qargs.length;
        const e = effectsOf(w, w.refs.at[wr.at + i], args, need.nargs, need.mask);
        stampSet(w, reachSure(w, sp));
        const h = e.need || sureWritten(w, e.writes);
        w.qruns.length = qmark; w.qargs.length = amark;
        if (h) return true;
    }
    return false;
}

function passRuns(w: Walk, need: Need, sp: ASet, wr: ASet, args: number): void {
    for (let i = 0; i < wr.n; i++) {
        const obj = objOf(w.refs.at[wr.at + i]);
        if (named(w, obj)) {
            needTops(w, NEED_SHARED_RUN, reachSure(w, sp), obj, args, need.nargs, need.mask);
            continue;
        }
        const qmark = w.qruns.length, amark = w.qargs.length;
        const e = effectsOf(w, w.refs.at[wr.at + i], args, need.nargs, need.mask);
        const all = reachSure(w, sp);
        stampSet(w, all);
        for (let k = 0; k < e.qn; k++) {
            const q = w.qruns[e.qfirst + k];
            if (!named(w, q.obj)) continue;
            const a = room(w, q.nargs);
            for (let j = 0; j < q.nargs; j++) w.sets.at[a + j] = w.qargs[q.args + j];
            needTops(w, NEED_SHARED_RUN, all, q.obj, a, q.nargs, q.mask);
            w.sets.n = a;
        }
        w.qruns.length = qmark; w.qargs.length = amark;
    }
}

/** A sharing need of a callee at a call: refused when hit, passed on when it names outside objects. */
export function shareNeed(w: Walk, via: Via, need: Need, p: ASet, wr: ASet, args: number): void {
    if (w.unsure) return;
    if (shareNeedHit(w, need, p, wr, args)) {
        if (w.in === IN_CHILD)
            say(w, w.inAt!.line, w.inAt!.col, Rule.SHARED_WRITE, 'this spawned function writes what it captures: its parent shares that data');
        else if (w.in === IN_OWNER)
            say(w, w.inAt!.line, w.inAt!.col, Rule.SHARED_WRITE, 'this \'when\' body runs in the owner and writes data that it shares with a process');
        else say(w, via.at!.line, via.at!.col, Rule.SHARED_WRITE, `'${via.name}' writes data that it shares with a process`);
        return;
    }
    const sp = sureOf(w, p);
    if (w.in === IN_CHILD || !sp.n || !named(w, objOf(w.refs.at[sp.at]))) return;
    const once = single(w, wr);
    if (need.kind === NEED_SHARED_RUN) passRuns(w, need, sp, wr, args);
    else if (once !== NOPE && named(w, once)) {
        const all = reachSure(w, sp);
        stampSet(w, all);
        needTops(w, NEED_SHARED_WRITE, all, once, 0, 0, 0n);
    }
}

export function shareGives(w: Walk, facts: number): void {
    if (w.in !== IN_CHILD && (facts & FACT_GIVES)) w.flags |= FACT_GIVES;
}

// ---- the records the initializers leave ----

function exactPart(p: number): boolean { return p !== P_ANY && p !== P_HELD && p !== P_SELF && p !== P_FIELDS; }

function sureStep(w: Walk, e: number): boolean {
    const to = w.eto[e];
    return exactPart(w.epart[e]) && to.n === 1 && ((w.eflags[e] & E_SURE) !== 0 || w.epart[e] === P_OWNED) && oneObject(w, objOf(w.refs.at[to.at]));
}

function startAdd(w: Walk, rec: number, global: number, path: number[], npath: number, line: number): void {
    const an = w.an;
    for (const o of an.starts) {
        if (o.body !== w.body || o.global !== global || o.npath !== npath || o.line !== line) continue;
        let k = 0;
        while (k < npath && an.spath[o.path + k] === path[k]) k++;
        if (k === npath) return;
    }
    an.starts.push({ body: w.body, global, rec, path: an.spath.length, npath, line });
    for (let i = 0; i < npath; i++) an.spath.push(path[i]);
}

function startWalk(w: Walk, rec: number, global: number, obj: number, path: number[], depth: number, covered: boolean, line: number): void {
    if (!covered && within(w, obj)) { startAdd(w, rec, global, path, depth, line); covered = true; }
    if (depth === DEPTH) return;
    for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) {
        const e = k - 1;
        if (!sureStep(w, e) || (covered && w.epart[e] !== P_OWNED)) continue;
        path[depth] = w.epart[e];
        startWalk(w, rec, global, objOf(w.refs.at[w.eto[e].at]), path, depth + 1, false, line);
    }
}

function startOther(w: Walk, global: number, obj: number, path: number[], depth: number): void {
    const an = w.an;
    const below: number[] = [];
    let top = obj, known = true;
    for (; w.okind[top] === K_PART || w.okind[top] === K_REST; top = w.oa[top]) {
        if (w.okind[top] === K_REST || below.length === DEPTH) known = false;
        else below.push(w.ob[top]);
    }
    if (w.okind[top] !== K_GLOBAL || w.oa[top] === global) return;
    for (let i = 0, n = an.starts.length; i < n; i++) {
        const e = an.starts[i];
        if (e.global !== w.oa[top]) continue;
        const to = path.slice(0, depth);
        let k = 0;
        while (known && k < below.length && k < e.npath && an.spath[e.path + k] === below[below.length - 1 - k]) k++;
        if (known && k < below.length && k < e.npath) continue;
        for (; known && k < e.npath && to.length < DEPTH; k++) to.push(an.spath[e.path + k]);
        startAdd(w, (0x80000000 | i) >>> 0, global, to, to.length, e.line);
    }
}

function startGlobals(w: Walk, global: number, obj: number, path: number[], depth: number): void {
    startOther(w, global, obj, path, depth);
    if (depth === DEPTH) return;
    for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) {
        const e = k - 1;
        if (!sureStep(w, e)) continue;
        path[depth] = w.epart[e];
        startGlobals(w, global, objOf(w.refs.at[w.eto[e].at]), path, depth + 1);
    }
}

/** After the walk of an initializer: the records it leaves that never end, as paths below the globals it publishes. */
export function startsTake(w: Walk): void {
    const an = w.an;
    const path: number[] = new Array<number>(DEPTH + 1).fill(0);
    an.starts = an.starts.filter(s => s.body !== w.body);
    for (let at = 0; an.starts.length && at < w.b.ops.length; at++) {
        const o = w.b.ops[at];
        const once = o.kind === Op.PUBLISH ? single(w, value(w, o.a)) : NOPE;
        if (once !== NOPE) startGlobals(w, o.ref, once, path, 0);
    }
    for (let li = 0; li < w.left.length; li++) {
        const r = w.left[li];
        if (!shareSure(w, r) || (w.shares[r].flags & SH_FROZEN)) continue;
        for (let at = 0; at < w.b.ops.length; at++) {
            const o = w.b.ops[at];
            const once = o.kind === Op.PUBLISH ? single(w, value(w, o.a)) : NOPE;
            if (once === NOPE) continue;
            w.stamped = NOPE;
            stampRecord(w, r);
            startWalk(w, li, o.ref, once, path, 0, false, w.shares[r].line);
        }
    }
}

/** At the start of every body: the records the initializers of other bodies left, started over the objects at their paths. */
export function startsBegin(w: Walk): void {
    const an = w.an;
    for (let i = 0, end = 0; i < an.starts.length; i = end) {
        const first = an.starts[i];
        const mark = w.tmp.n;
        for (end = i; end < an.starts.length && an.starts[end].body === first.body && an.starts[end].rec === first.rec; end++) {
            const s = an.starts[end];
            if (s.body === w.body) continue;
            let obj = anObject(w, K_GLOBAL, s.global, 0, 0);
            for (let p = 0; p < s.npath; p++) obj = part(w, obj, an.spath[s.path + p]);
            w.tmp.push(mk(obj, oneObject(w, obj) ? SURE : 0));
        }
        const roots = seal(w, mark);
        if (roots.n) shareStart(w, SITE_START, i, roots, first.line, 0, SH_LOCAL);
    }
}

