/**
 * Processes, port of the compiler's `tc_an_proc.c`: SPAWN, OWNER, AWAIT, AWAITALL, ASK, POST and
 * the read of `s.p`.
 */

import { NONE, Op, OpFlag, Target, mutBit, typeOf, type Operation } from '../form.js';
import {
    CONST, DIRECT, E_SURE, EMPTY, F_HANDLE, IN_CHILD, IN_OWNER, IN_PARENT, K_GLOBAL, K_MADE, K_PART, KEPT, LOOSE, MARKS, NOPE, OP_LOOP,
    P_ELEMENT, P_FIELD, P_OWNED, P_RESULT, SH_FROZEN, SH_OWNER, mk, objOf,
    type ASet, type Site
} from './data.js';
import { hold, made, marked, one, origin, read, sureOf, union, transfer, type Walk } from './state.js';
import { apply, room, runSet } from './calls.js';
import { shareEnd, shareHolder, shareInbound, shareLoosen, shareOwnPayload, shareStart } from './share.js';
import { args as argsOf, value } from './walk.js';

function siteOf(w: Walk, o: Operation, at: number): Site {
    const s: Site = { o, at, values: o.args + 1, name: 'this function', mut: 0n, constrained: false, type: NONE, salt: 0, held: 0, keyall: false, several: false };
    if (o.part === Target.BODY) {
        const t = w.p.bodies[o.ref];
        s.name = t.mname ?? t.name;
    } else if (o.part === Target.VALUE) s.type = typeOf(w.b, o.a);
    return s;
}

function rootsOf(w: Walk, v: ASet, roots: ASet): ASet {
    const bare = marked(w, v, 0, MARKS), sure = sureOf(w, v);
    return union(w, roots, union(w, bare, sure));
}

/** SPAWN and OWNER (rules 2.9, 2.13): a record over the entry and its arguments, and the entry applied in the child. */
export function spawn(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const owner = o.kind === Op.OWNER;
    const orig = origin(w, at);
    const a = argsOf(w, o);
    const first = value(w, o.a);
    let roots = rootsOf(w, first, EMPTY);
    for (let i = 0; i < a.n; i++) roots = rootsOf(w, w.sets.at[a.at + i], roots);
    transfer(w, roots);
    const handle = made(w, at, orig, 0, F_HANDLE);
    const r = shareStart(w, at, orig, roots, o.line, o.col, owner ? SH_OWNER : 0);
    w.shares[r].handle = handle;
    shareOwnPayload(w, roots, o);
    const was = w.in, rec = w.rec, t = o.res >= 0 ? typeOf(w.b, o.res) : NONE;
    const nres = owner || t < 0 || w.p.types[t].parts.length ? 1 : 0;
    const wasAt = w.inAt, flags = w.flags, res = room(w, 1);
    const s = siteOf(w, o, at);
    w.in = IN_CHILD; w.rec = r; w.inAt = o;
    if (o.part === Target.BODY) apply(w, s, o.ref, first, a.at, a.n, 0, false, res, nres);
    else if (o.part === Target.VALUE) runSet(w, s, orig, first, a.at, a.n, 0n, res, nres);
    w.in = was; w.rec = rec; w.inAt = wasAt; w.flags = flags;
    if (owner) {
        const v = marked(w, w.sets.at[res], 0, MARKS & ~CONST);
        hold(w, handle, P_OWNED, v, sureOf(w, v).n ? E_SURE : 0);
        shareInbound(w, sureOf(w, v));
    } else hold(w, handle, P_RESULT, marked(w, w.sets.at[res], 0, MARKS), 0);
    w.sets.n = res;
    if (o.res >= 0) w.val[o.res] = one(w, mk(handle, 0));
}

function endAll(w: Walk, handles: ASet, maybe: boolean): void {
    for (let i = 0; i < handles.n; i++) {
        const h = objOf(w.refs.at[handles.at + i]);
        const a = w.oa[h], b = w.ob[h];
        const op = w.okind[h] === K_MADE && !w.oidx[h] && a >= 0 && a < w.b.ops.length && (b >>> 0) === origin(w, a) ? w.b.ops[a] : undefined;
        if (op && op.kind === Op.READ && (op.flags & OpFlag.OWNER)) { endAll(w, value(w, op.a), maybe); continue; }
        for (let r = 0; r < w.shares.length; r++) {
            const sh = w.shares[r];
            if ((sh.site === a && sh.origin === b) || (sh.handle === h && !(sh.flags & SH_FROZEN))) {
                if (maybe) shareLoosen(w, r); else shareEnd(w, r);
            }
        }
    }
}

/** The read of `s.p`: an owner process object whose result is the owner's value, frozen. */
export function ownerProcess(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const obj = made(w, at, origin(w, at), 0, F_HANDLE);
    const v = read(w, value(w, o.a), P_OWNED);
    hold(w, obj, P_RESULT, v, 0);
    if (v.n) {
        const r = shareStart(w, at, origin(w, at), rootsOf(w, v, EMPTY), o.line, o.col, SH_FROZEN);
        shareHolder(w, r, value(w, o.a));
    }
    if (o.res >= 0) w.val[o.res] = one(w, mk(obj, 0));
}

export function await_(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const v = value(w, o.a);
    if (o.res >= 0) {
        const got = marked(w, read(w, v, P_RESULT), LOOSE, DIRECT | KEPT);
        if (got.n) w.val[o.res] = got;
    }
    endAll(w, v, (o.flags & OpFlag.TRY) !== 0);
}

export function awaitAll(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const hs = read(w, value(w, o.a), P_ELEMENT);
    if (o.res >= 0) {
        const got = marked(w, read(w, hs, P_RESULT), LOOSE, DIRECT | KEPT);
        const arr = made(w, at, origin(w, at), 2, 0);
        hold(w, arr, P_ELEMENT, got, 0);
        w.val[o.res] = one(w, mk(arr, 0));
    }
    endAll(w, hs, false);
}

/** The handle when it is one owner: made by an OWNER of this body outside any loop, a global, or a field of a global. */
function oneOwner(w: Walk, h: ASet): number {
    if (h.n !== 1) return NOPE;
    const handle = objOf(w.refs.at[h.at]);
    for (let up = handle; w.okind[up] === K_PART && w.ob[up] >= P_FIELD; up = w.oa[up])
        if (w.okind[w.oa[up]] === K_GLOBAL) return handle;
    if (w.okind[handle] === K_GLOBAL) return handle;
    const a = w.oa[handle];
    if (w.okind[handle] !== K_MADE || w.oidx[handle] || a < 0 || a >= w.b.ops.length || w.b.ops[a].kind !== Op.OWNER || (w.ob[handle] >>> 0) !== origin(w, a)) return NOPE;
    return w.opf[a] & OP_LOOP ? NOPE : handle;
}

/** ASK and POST: the `when` body runs in the owner with the owner's value as its `mut` argument. */
export function ask(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const fn = value(w, o.b), v = read(w, value(w, o.a), P_OWNED);
    let got = EMPTY;
    const args = room(w, 1), res = room(w, 1);
    const was = w.in, rec = w.rec, wasAt = w.inAt, flags = w.flags, own = w.ownHandle;
    const s: Site = { o, at, values: -1, name: 'this \'when\' body', mut: mutBit(0), constrained: false, type: typeOf(w.b, o.b), salt: 0, held: 0, keyall: false, several: false };
    w.sets.at[args] = v;
    w.in = IN_OWNER; w.inAt = was === IN_PARENT ? o : wasAt; w.ownHandle = oneOwner(w, value(w, o.a));
    runSet(w, s, origin(w, at), fn, args, 1, mutBit(0), res, 1);
    if (o.res >= 0) got = marked(w, w.sets.at[res], LOOSE, DIRECT | KEPT);
    w.in = was; w.rec = rec; w.inAt = wasAt; w.flags = flags; w.ownHandle = own;
    if (o.res >= 0) w.val[o.res] = got;
    w.sets.n = args;
}
