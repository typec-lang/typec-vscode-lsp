/**
 * The effects of running a value, port of the compiler's `tc_an_effects.c`: what it may write,
 * the runs whose value is not known here, and whether a sharing need of a body it runs is hit,
 * asked by code that does not apply the value itself.
 */

import { NONE, mutBit } from '../form.js';
import {
    EMPTY, F_BLOB, F_CORO, F_FN, F_NONE, FACT_STRICT, INT32_MIN, K_MADE, Key, MARKS, MAX_NESTED, NEED_SHARED_WRITE, P_ARG, P_COROFN, P_HELD,
    SITE_QUERY, SURE, BUT_REST, BUT_WHOLE, heldKey, mk, objOf,
    type ASet, type Effects, type Facts, type Site
} from './data.js';
import { edgeOf, hold, made, marked, one, read, reach, reachBut, union, type Walk, stamp
} from './state.js';
import { covered, enter, fillGiven, gain, heldRun, mapEdges, mapNode, mapped, mapSure, remap, remapUnknown, room, salted, runSalt, manyInstances
} from './calls.js';
import { replay } from './aliases.js';
import { ready } from './run.js';
import { shareNeedHit } from './share.js';

function isMut(mask: bigint, i: number): boolean { return mask !== 0n && (mask & mutBit(i)) !== 0n; }

function bare(w: Walk, s: ASet): ASet { return marked(w, s, 0, MARKS); }

function add(w: Walk, out: Effects, v: ASet): void { out.writes = union(w, out.writes, v); }

function inputs(w: Walk, fns: ASet, args: number, nargs: number): ASet {
    let all = bare(w, fns);
    for (let i = 0; i < nargs; i++) all = union(w, all, bare(w, w.sets.at[args + i]));
    return all;
}

function qrun(w: Walk, type: number, obj: number, args: number, nargs: number, mask: bigint, out: Effects): void {
    const q = { type, obj, args: w.qargs.length, nargs, mask };
    for (let i = 0; i < nargs; i++) w.qargs.push(w.sets.at[args + i]);
    w.qruns.push(q);
    out.qn++;
}

function unknown(w: Walk, q: Site, fns: ASet, args: number, nargs: number, mask: bigint, origin: number, out: Effects, res: number,
    nres: number, limit: boolean): void {
    const all = inputs(w, out.captures && !limit ? EMPTY : fns, args, nargs), held = limit ? reach(w, all) : all;
    if (limit) out.limited = true;
    if (limit) add(w, out, bare(w, held));
    else for (let i = 0; i < fns.n; i++) qrun(w, q.type, objOf(w.refs.at[fns.at + i]), args, nargs, mask, out);
    for (let i = 0; i < nargs; i++)
        if (isMut(mask, i)) add(w, out, bare(w, reachBut(w, w.sets.at[args + i], fns, BUT_REST | BUT_WHOLE)));
    for (let k = 0; k < nres; k++) {
        const obj = made(w, q.keyall ? q.held : q.at, salted(origin, q.salt) | 0, k, F_BLOB);
        hold(w, obj, P_HELD, held, 0);
        gain(w, res, k, one(w, mk(obj, 0)));
        if (limit) gain(w, res, k, held);
    }
}

function runs(w: Walk, q: Site, b: number, f: Facts, map: number, out: Effects): boolean {
    const an = w.an;
    let grew = false, seen = w.grow;
    for (let r = 0; r < f.nruns; r++) {
        const run = an.fruns[f.runs + r];
        if (out.captures && run.owner) continue;
        const args = room(w, run.nargs), res = room(w, run.nres);
        for (let i = 0; i < run.nargs; i++) w.sets.at[args + i] = mapped(w, map, an.fsets[run.args + i]);
        const fns = mapped(w, map, run.fn);
        const inner: Site = { ...q, type: run.type, salt: runSalt(run), keyall: q.keyall || (q.held !== 0 && heldRun(w, f, run)), several: q.several || run.several !== 0 || q.salt !== 0 };
        for (let i = 0; i < fns.n; i++) value(w, inner, w.refs.at[fns.at + i], args, run.nargs, run.mask, run.origin, out, res, run.nres);
        const filled = fillGiven(w, f, map, run, res);
        w.sets.n = args;
        if (filled || seen !== w.grow) { grew = remap(w, q, b, f, map) || filled || grew; seen = w.grow; }
    }
    return grew;
}

function queryKey(w: Walk, q: Site, b: number, fn: number, args: number, nargs: number, mask: bigint): number {
    const k = new Key().add(b).add(fn).big(mask).add(q.salt).add(q.held).add(q.keyall ? 1 : 0).add(w.in).add(w.rec);
    for (let i = 0; i < nargs; i++) {
        const s = w.sets.at[args + i];
        k.add(s.n);
        for (let j = 0; j < s.n; j++) k.add(w.refs.at[s.at + j]);
    }
    return k.value();
}

function queryKnown(w: Walk, key: number, b: number, out: Effects, res: number, nres: number): boolean {
    const at = w.qindex.get(key);
    if (at === undefined || at >= w.qmemo.length || w.qmemo[at].key !== key) return false;
    const m = w.qmemo[at];
    if (m.body !== b || m.scope !== w.qscope || m.grow !== stamp(w) || m.nres < nres) return false;
    add(w, out, m.writes);
    if (m.need) out.need = true;
    if (m.limited) out.limited = true;
    for (let k = m.qfrom; k < m.qto; k++) { w.qruns.push(w.qruns[k]); out.qn++; }
    for (let k = 0; k < nres; k++) gain(w, res, k, w.qkept[m.res + k]);
    return true;
}

function body(w: Walk, q: Site, b: number, fn: number, args: number, nargs: number, mask: bigint, origin: number, out: Effects, res: number,
    nres: number): void {
    const an = w.an;
    let f = an.facts[b];
    const r = ready(w, b);
    if (!r) return;
    if (r > 0 && covered(w, b, objOf(fn), EMPTY, args, nargs, true)) {
        out.limited = true;
        for (let k = 0; k < nres; k++) gain(w, res, k, reach(w, inputs(w, one(w, fn), args, nargs)));
        return;
    }
    if (r < 0 || (f.flags & FACT_STRICT) || w.nested >= MAX_NESTED) {
        unknown(w, q, one(w, fn), args, nargs, mask, origin, out, res, nres, true);
        return;
    }
    const key = queryKey(w, q, b, fn, args, nargs, mask);
    if (queryKnown(w, key, b, out, res, nres)) return;
    const specialized = replay(w, q, b, f, EMPTY, args, nargs, fn, true, 'query');
    if (specialized?.limited) {
        unknown(w, q, one(w, fn), args, nargs, mask, origin, out, res, nres, true);
        return;
    }
    if (specialized) f = specialized.facts;
    const t = w.p.bodies[b];
    const map = room(w, f.nnodes), qfrom = w.qruns.length, kept = w.qkept.length;
    for (let k = 0; k < nres; k++) w.qkept.push(EMPTY);
    w.maps++;
    enter(w, b, objOf(fn), EMPTY, args, nargs, true);
    w.apps++;
    for (let i = 0; i < f.nnodes; i++) mapNode(w, q, b, f, map, i, EMPTY, args, nargs, fn, true);
    mapEdges(w, q, t, f, map, true, false);
    for (let round = 0; f.nruns && runs(w, q, b, f, map, out); round++) {
        if (round < 2) continue;
        remapUnknown(w, f, map);
        out.limited = true;
        break;
    }
    if (f.nruns) mapEdges(w, q, t, f, map, true, false);
    if (out.stores) mapEdges(w, q, t, f, map, false, false);
    add(w, out, mapSure(w, map, f.writes, 0));
    add(w, out, mapSure(w, map, f.swrites, 0));
    if (!out.captures) {
        add(w, out, mapSure(w, map, f.owrites, 0));
        add(w, out, bare(w, reach(w, mapped(w, map, f.okeeps))));
    }
    // Ordinary stores can discard read qualifiers. Preserve the actual access for the handoff query.
    if (out.qualified) {
        for (let i = 0; i < f.nedges; i++) {
            const edge = an.fedges[f.edges + i], to = mapped(w, map, edge.to), targets = w.sets.at[map + edge.obj];
            for (let j = 0; j < targets.n; j++) hold(w, objOf(w.refs.at[targets.at + j]), edge.part, to, edge.flags);
        }
    }
    for (let i = 0; i < f.nneeds && !out.need; i++) {
        const need = an.fneeds[f.needs + i];
        if (need.kind < NEED_SHARED_WRITE) continue;
        const a = room(w, need.nargs);
        for (let k = 0; k < need.nargs; k++) w.sets.at[a + k] = mapped(w, map, an.fsets[need.args + k]);
        out.need = shareNeedHit(w, need, w.sets.at[map + need.p], w.sets.at[map + need.w], a);
        w.sets.n = a;
    }
    for (let k = 0; k < nres && k < f.nresults; k++) {
        const got = mapped(w, map, an.fsets[f.results + k]);
        gain(w, res, k, got);
        w.qkept[kept + k] = got;
    }
    w.qmemo.push({ key, grow: stamp(w), body: b, scope: w.qscope, writes: out.writes, need: out.need, qfrom, qto: w.qruns.length, res: kept, nres, limited: out.limited });
    w.qindex.set(key, w.qmemo.length - 1);
    w.nested--;
    w.sets.n = map;
    specialized?.release();
}

function resume(w: Walk, q: Site, r: number, args: number, nargs: number, mask: bigint, origin: number, out: Effects, res: number, nres: number): void {
    const obj = objOf(r);
    if (!out.captures) add(w, out, one(w, mk(obj, SURE)));
    const fns = read(w, one(w, mk(obj, 0)), P_COROFN);
    if (!fns.n) { unknown(w, q, one(w, mk(obj, 0)), args, nargs, mask, origin, out, res, nres, true); return; }
    for (let i = 0; i < fns.n; i++) {
        const fn = w.refs.at[fns.at + i];
        const fo = objOf(fn);
        if (w.okind[fo] !== K_MADE || !(w.oflags[fo] & F_FN) || w.ofn[fo] < 0) {
            unknown(w, q, one(w, fn), args, nargs, mask, origin, out, res, nres, false);
            continue;
        }
        const target = w.ofn[fo];
        const n = w.p.bodies[target].params.length;
        const all = room(w, n);
        for (let k = 0; k < n; k++) {
            const e = edgeOf(w, obj, P_ARG + k);
            let held = e >= 0 ? w.eto[e] : EMPTY;
            if (k < nargs) held = union(w, held, w.sets.at[args + k]);
            w.sets.at[all + k] = held;
        }
        body(w, { ...q, held: heldKey(obj), keyall: false, salt: 0, instances: q.instances || manyInstances(w, obj) }, target, fn, all, n, mask, origin, out, res, nres);
        w.sets.n = all;
    }
}

function value(w: Walk, q: Site, r: number, args: number, nargs: number, mask: bigint, origin: number, out: Effects, res: number, nres: number): void {
    const obj = objOf(r), kind = w.okind[obj], flags = w.oflags[obj];
    if (flags & F_NONE) return;
    if (kind === K_MADE && (flags & F_CORO)) resume(w, q, r, args, nargs, mask, origin, out, res, nres);
    else if (kind === K_MADE && (flags & F_FN) && w.ofn[obj] >= 0) body(w, q, w.ofn[obj], out.qualified ? r : mk(obj, 0), args, nargs, mask, origin, out, res, nres);
    else if (kind === K_MADE && (flags & F_FN)) unknown(w, q, EMPTY, args, nargs, mask, origin, out, res, nres, false);
    else if (kind !== K_MADE || (flags & F_BLOB)) unknown(w, q, one(w, mk(obj, 0)), args, nargs, mask, origin, out, res, nres, false);
}

/** What running the value `r` with these arguments may do (`an_effects_of`); each question is its own scope. */
export function effectsOf(w: Walk, r: number, args: number, nargs: number, mask: bigint, result?: ASet[], stores = false, nres = result ? 1 : 0, mode?: 'captures' | 'const'): Effects {
    const e: Effects = { writes: EMPTY, qfirst: w.qruns.length, qn: 0, need: false, stores, captures: mode === 'captures', qualified: mode === 'const', limited: false };
    const q: Site = { o: undefined, at: SITE_QUERY, values: -1, name: undefined, mut: 0n, constrained: false, type: NONE, salt: e.qualified ? 0x6a09e667 : 0, held: 0, keyall: false, several: false };
    const base = w.sets.n, scope = w.qscope, memo = w.qmemo.length, kept = w.qkept.length;
    w.qscope = ++w.qscopes;
    w.blind++;                                   // when the value runs is not known here
    const res = room(w, nres);
    value(w, q, e.qualified ? r : mk(objOf(r), 0), args, nargs, mask, INT32_MIN + 7, e, res, nres);
    if (result) for (let k = 0; k < nres; k++) result.push(w.sets.at[res + k]);
    w.blind--;
    w.sets.n = base;
    w.qscope = scope; w.qmemo.length = memo; w.qkept.length = kept;
    return e;
}
