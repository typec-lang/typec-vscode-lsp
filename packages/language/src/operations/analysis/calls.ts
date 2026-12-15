/**
 * CALL, RUN, RESUME and MAKECORO: the targets of a call and the application of a callee's facts,
 * port of the compiler's `tc_an_calls.c`. The mapping of fact nodes is shared with `effects.ts`.
 */

import { permissionHeader, isFunctionType } from '../../typing/type-c-types.js';
import { isConstType, isMethodHeader } from '../../generated/ast.js';
import { closed, freshCall, signature } from './star.js';
import { BodyFlag, BodyKind, ContractFlag, ContractKind, NONE, Op, OpFlag, Part, SlotFlag, SlotKind, Target, TypeFlag, TypeKind, mutBit, typeOf } from '../form.js';
import type { Body, Contract, Operation } from '../form.js';
import {
    CONST, DIRECT, E_OPEN, E_STORED, E_SURE, EMPTY, F_BLOB, F_COPY, F_CORO, F_FN, F_HANDLE, F_HELD, F_NONE, FACT_BREAKS, FACT_GIVES, FACT_HANDS, FACT_READY, FACT_MAKES, FACT_STRICT,
    FACT_UNKNOWN, IN_CHILD, IN_OWNER, IN_PARENT, INT32_MIN, K_GIVEN, K_GLOBAL, K_INPUT, K_MADE, K_PART, K_REST, K_UNKNOWN, KEPT, Key,
    LOOSE, MARKS, MAX_NESTED, NEED_RETAINED, NEED_CALLED, NEED_INDIRECT_RUN, NEED_SHARED_WRITE, NOPE, OP_SURE, ORIGIN_GROUP, P_ANY, P_ARG, P_CAPTURE, P_COROFN, P_ELEMENT, P_FIELD, P_HELD, P_KEPT,
    ROLE_ARGUMENT, ROLE_CAPTURE, ROLE_OTHER, ROLE_RECEIVER, Rule, SH_FROZEN, SH_SURE, P_OWNED, SITE_CONST, SITE_HANDED, SURE, heldInst, heldKey, mk, objOf,
    type ASet, type AnObj, type Facts, type Run, type Site, type Via, E_NONE, F_MANY, P_FIELDS, OP_LOOP
} from './data.js';
import {
    EMPTY_REF, anObject, beyond, edgeOf, farOf, fromParam, reachFrom, hold, made, marked, ofGlobal, one, oneObject, origin, read, readValue, reach, reachAll, writableInput, reachStored, rest, root, seal,
    subset, sureOf, transfer, union, without, type Walk, stamp, exactClear, exactDropReach, namedReach, madeBy, exactDrop, none, moreSet, M_SEVERAL, moreOf
} from './state.js';
import { closureCheck, escape, exactPut, indirectNeeds, receiverHandoff, retainedMethod, retainedStores, needAdd, needCheck, sayGiven, write } from './checks.js';
import { factNode, runStore } from './facts.js';
import { aliasHandoff, replay } from './aliases.js';
import { effectsOf } from './effects.js';
import { opNames, ready, runsType, typesShare, typeMayBe, typeOwners, typeReaches, writers } from './run.js';
import { copyFails, say } from './report.js';
import {
    records, shareGave, shareGiven, shareGives, shareHolder, shareInbound, shareRun, shareStart, shareWrite, swrite
} from './share.js';
import { args as argsOf, value } from './walk.js';

function isMut(mask: bigint, i: number): boolean { return mask !== 0n && (mask & mutBit(i)) !== 0n; }

export function room(w: Walk, n: number): number { return w.sets.room(n); }

function arg(w: Walk, args: number, i: number): ASet { return w.sets.at[args + i]; }

export function gain(w: Walk, res: number, k: number, v: ASet): void {
    w.sets.at[res + k] = union(w, w.sets.at[res + k], v);
}

function poolAt(w: Walk, s: Site, i: number): number { return w.b.pool[s.values + i]; }

function viaOf(w: Walk, s: Site, role: number, a: number): Via {
    const v: Via = { name: s.name, at: s.o, arg: undefined, role, typed: false, line: 0, col: 0 };
    if (role !== ROLE_ARGUMENT || s.values < 0 || a < 0 || poolAt(w, s, a) < 0) return v;
    v.arg = w.b.ops[w.def[poolAt(w, s, a)]];
    v.typed = (v.arg.flags & (OpFlag.CONST | OpFlag.ATTR)) === OpFlag.CONST && a < 61 && isMut(s.mut, a);
    return v;
}

function bare(w: Walk, s: ASet): ASet { return marked(w, s, 0, MARKS); }

function madeSite(s: Site): number { return s.keyall ? s.held : s.at; }

function hasOutside(w: Walk, v: ASet): boolean {
    for (let i = 0; i < v.n; i++) {
        const kind = w.okind[objOf(w.refs.at[v.at + i])];
        if (kind !== K_MADE && kind !== K_GLOBAL) return true;
    }
    return false;
}

function loose(w: Walk, s: ASet): ASet { return marked(w, s, LOOSE, DIRECT | KEPT); }

function inputType(w: Walk, s: Site, i: number): number {
    if (s.values >= 0 && s.o) return typeOf(w.b, i < 0 ? s.o.a : poolAt(w, s, i));
    const t = w.p.types[s.type];
    return t?.kind === TypeKind.FUNCTION && i >= 0 && i < t.nparams ? t.components?.[i].type ?? NONE : NONE;
}

function typedAs(w: Walk, rt: number, t: number, holds: boolean): boolean { return holds ? typeReaches(w.an, rt, t) : typeMayBe(w.an, rt, t); }

function declaration(w: Walk, s: Site) {
    return s.o?.kind === Op.CALL && s.o.part === Target.DECLARED ? w.p.contracts[s.o.ref].node : undefined;
}

function flowReceiver(w: Walk, s: Site): boolean {
    const node = declaration(w, s);
    return !isMethodHeader(node) || node.flowsSelf;
}

function flowSource(w: Walk, s: Site, i: number): boolean {
    const fn = signature(w.p, s.type);
    if (fn) return !!fn.parameters[i]?.flows;
    return permissionHeader(declaration(w, s))?.args[i]?.flows ?? true;
}

function constParameter(w: Walk, s: Site, i: number): boolean {
    const t = w.p.types[s.type];
    if (t?.kind === TypeKind.FUNCTION) return !!t.components?.[i]?.readonly;
    return isConstType(permissionHeader(declaration(w, s))?.args[i]?.type);
}

function passedAccess(w: Walk, s: Site, args: number, i: number): ASet {
    return marked(w, arg(w, args, i), constParameter(w, s, i) ? CONST : 0, MARKS & ~CONST);
}

function callResultType(w: Walk, s: Site, k: number): number {
    if (s.values >= 0 && s.o && s.o.res >= 0) return typeOf(w.b, s.o.res + k);
    const t = w.p.types[s.type];
    if (t?.kind !== TypeKind.FUNCTION) return NONE;
    const result = t.components?.[t.nparams]?.type ?? NONE;
    const parts = w.p.types[result];
    return parts?.type.kind === 'tuple' ? parts.components?.[k]?.type ?? NONE : k ? NONE : result;
}

function freshResult(w: Walk, s: Site): boolean {
    const fn = signature(w.p, s.type);
    return fn ? isFunctionType(fn) && !!fn.returnsNew : freshCall(w.p, w.b, s.o);
}

/** Shared contents of an opaque fresh result do not make its root shared. */
function opaqueResult(w: Walk, s: Site, orig: number, k: number, limit: boolean): number {
    if (limit || !freshResult(w, s)) return made(w, madeSite(s), orig, k, F_BLOB);
    const root = made(w, madeSite(s), orig, k, 0);
    const contents = made(w, madeSite(s), orig, 255, F_BLOB);
    hold(w, root, P_ANY, one(w, mk(contents, 0)), 0);
    return root;
}

function possibleStore(w: Walk, s: Site, i: number, all: ASet): number {
    if (!all.n) return 0;
    const t = w.p.types[inputType(w, s, i)];
    return !t || t.parts.length || t.kind === TypeKind.INTERFACE || t.kind === TypeKind.OPEN ? E_STORED : 0;
}

/** What a result of a target that is not known may be or hold, by type (answer 16.4); at a limit, all the inputs reach. */
function mayGive(w: Walk, s: Site, recv: ASet, args: number, nargs: number, k: number, limit: boolean, holds: boolean): ASet {
    if (!holds && !limit && freshResult(w, s)) return EMPTY;
    if (limit) {
        let all = recv;
        for (let i = 0; i < nargs; i++) all = union(w, all, arg(w, args, i));
        return reach(w, all);
    }
    const rt = callResultType(w, s, k);
    let may = flowReceiver(w, s) && typedAs(w, rt, inputType(w, s, -1), holds) ? loose(w, recv) : EMPTY;
    for (let i = 0; i < nargs; i++)
        if (flowSource(w, s, i) && !constParameter(w, s, i) && typedAs(w, rt, inputType(w, s, i), holds)) may = union(w, may, loose(w, arg(w, args, i)));
    return may;
}

/** A callable selected from an input supplies the access promised by its signature. */
function fnsGiven(w: Walk, fns: ASet): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < fns.n; i++) {
        const obj = objOf(w.refs.at[fns.at + i]), kind = w.okind[obj];
        if ((kind === K_PART || kind === K_REST) && w.okind[root(w, obj)] === K_INPUT) continue;
        w.tmp.push(mk(obj, 0));
    }
    return seal(w, mark);
}

function dataGiven(w: Walk, s: Site, recv: ASet, args: number, nargs: number): ASet {
    let all = flowReceiver(w, s) ? bare(w, recv) : EMPTY;
    for (let i = 0; i < nargs; i++) {
        if (!flowSource(w, s, i) || constParameter(w, s, i)) continue;
        const v = arg(w, args, i);
        all = union(w, all, w.p.types[inputType(w, s, i)]?.kind === TypeKind.FUNCTION ? fnsGiven(w, v) : bare(w, v));
    }
    return all;
}

function paramMark(w: Walk, s: Site, obj: number, from: ASet, k: number): void {
    if (!w.someParam || w.paramOf[obj]) return;
    const rt = callResultType(w, s, k), all = reachFrom(w, from);
    for (let i = 0; i < all.n; i++) {
        const slot = fromParam(w, objOf(w.refs.at[all.at + i]));
        if (slot && (slot < 0 || typesShare(w.p, w.b.slots[slot - 1].type, rt, false))) {
            w.paramOf[obj] = slot;
            w.grow++;
            return;
        }
    }
}

function writesParam(w: Walk, all: ASet, type: number): number {
    for (let i = 0; i < all.n; i++) {
        const r = w.refs.at[all.at + i], slot = r & CONST ? 0 : fromParam(w, objOf(r));
        if (slot && (slot < 0 || typesShare(w.p, type, w.b.slots[slot - 1].type, true))) return slot;
    }
    return 0;
}

/** Opaque code may write through a writable destination, including storage below it. */
function givenBelow(w: Walk, s: Site, v: ASet, index: number, mappedAccess = false): void {
    if (w.in !== IN_PARENT || !w.someParam || !v.n) return;
    for (let i = 0; i < v.n; i++) if (fromParam(w, objOf(w.refs.at[v.at + i]))) return;
    const all = reachFrom(w, v), slot = writesParam(w, all, mappedAccess ? NONE : inputType(w, s, index));
    if (!slot) return;
    const mark = w.tmp.n;
    for (let i = 0; i < all.n; i++) {
        const r = w.refs.at[all.at + i];
        if (!(r & CONST) && fromParam(w, objOf(r)) === slot) w.tmp.push(mk(objOf(r), 0));
    }
    const writes = union(w, w.writes, seal(w, mark));
    if (writes.n !== w.writes.n) w.grow++;
    w.writes = writes;
    sayGiven(w, s.o!, slot, viaOf(w, s, mappedAccess ? ROLE_OTHER : index < 0 ? ROLE_RECEIVER : ROLE_ARGUMENT, index));
}

function heldResults(w: Walk, recv: ASet, args: number, nargs: number, mask: bigint, results: ASet): void {
    if (!results.n) return;
    for (let i = -1; i < nargs; i++) {
        const v = i < 0 ? recv : isMut(mask, i) ? arg(w, args, i) : EMPTY;
        for (let j = 0; j < v.n; j++) hold(w, objOf(w.refs.at[v.at + j]), P_HELD, results, 0);
    }
}

function opaqueParam(w: Walk, all: ASet, types: number[]): number {
    for (let i = 0; i < all.n; i++) {
        const obj = objOf(w.refs.at[all.at + i]);
        if (w.okind[root(w, obj)] === K_INPUT) continue;
        const slot = fromParam(w, obj);
        if (!slot) continue;
        if (types.some(t => runsType(w.p, t, false))) return slot;
        if (types.some(t => runsType(w.p, t, true))) {
            if (!w.an.generic[w.body]) return slot;
            w.flags |= FACT_HANDS;
        }
        break;
    }
    return 0;
}

function resultType(body: Body, k: number): number {
    let type = NONE;
    for (const o of body.ops) {
        if (o.kind !== Op.RETURN && o.kind !== Op.YIELD) continue;
        const t = typeOf(body, o.args ? k < body.pool[o.args] ? body.pool[o.args + k + 1] : NONE : k ? NONE : o.a);
        if (t < 0 || t === type) continue;
        if (type >= 0) return NONE;
        type = t;
    }
    return type;
}

function hasConst(w: Walk, v: ASet, dataOnly = false): boolean {
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i];
        if ((r & CONST) && (!dataOnly || !(w.oflags[objOf(r)] & (F_FN | F_CORO | F_HANDLE)))) return true;
    }
    return false;
}

function constOutput(w: Walk, v: ASet, type: number, depth = 0): boolean {
    if (!hasConst(w, reachFrom(w, v))) return false;
    if (depth >= MAX_NESTED) return true;
    const t = w.p.types[type];
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i], obj = objOf(r);
        if (w.oflags[obj] & F_FN) continue;
        if (r & CONST) return true;
        for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) {
            const p = w.epart[k - 1];
            if (p === P_COROFN || p === P_KEPT || p === P_OWNED || (p >= P_ARG && p < P_FIELD)) continue;
            const index = p === P_ELEMENT ? 0 : p >= P_FIELD ? t?.fields?.indexOf(w.an.nameList[p - P_FIELD]) : undefined;
            const part = index === undefined ? undefined : t?.components?.[index];
            if (part ? part.readonly : !(w.eflags[k - 1] & E_OPEN)) continue;
            if (constOutput(w, w.eto[k - 1], part?.type ?? NONE, depth + 1)) return true;
        }
    }
    return false;
}

/** At the recursion limit, only replaceable reference slots can grant access. */
function limitedOutput(w: Walk, type: number, replace: boolean, depth = 0): boolean {
    const t = w.p.types[type];
    if (!t || t.kind === TypeKind.HANDLE) return false;
    if (depth >= MAX_NESTED) return true;
    if (t.kind === TypeKind.FUNCTION) {
        const fn = signature(w.p, type);
        return !!t.components?.some((p, i) => !p.readonly && (i === t.nparams || fn?.parameters[i]?.isMut) &&
            limitedOutput(w, p.type, i === t.nparams, depth + 1));
    }
    return replace || t.kind === TypeKind.OPEN || t.kind === TypeKind.INTERFACE ||
        !!t.components?.some(p => !p.readonly && limitedOutput(w, p.type, true, depth + 1));
}

/** Ask a handed-off callable what it can write or expose, including through output parameters. */
function givenBy(w: Walk, obj: number, expected: number, next: { values: ASet }, qualified?: number): number {
    const fn = w.oflags[obj] & F_CORO ? NONE : w.ofn[obj], body = w.p.bodies[fn];
    const n = body?.params.length ?? 0, mask = body ? bodyMask(body) : 0n;
    const f = w.an.facts[fn], nres = f && (f.flags & FACT_READY) ? f.nresults : 1;
    const args = room(w, n), qmark = w.qruns.length, amark = w.qargs.length;
    for (let i = 0; i < n; i++) w.sets.at[args + i] = one(w, mk(made(w, qualified === undefined ? SITE_HANDED : SITE_CONST, obj, i, F_BLOB), 0));
    const outputs: ASet[] = [];
    const e = effectsOf(w, qualified ?? mk(obj, 0), args, n, mask, outputs, true, nres, qualified === undefined ? undefined : 'const');
    const uncertain = qualified !== undefined && e.limited && hasConst(w, reachFrom(w, one(w, qualified), false), true);
    let slot = 0, all = EMPTY;
    const out = (v: ASet, type: number, replace = false) => {
        all = union(w, all, v);
        if (qualified !== undefined) return Number(uncertain ? limitedOutput(w, type, replace) : constOutput(w, v, type));
        return writesParam(w, reachFrom(w, v), type) || opaqueParam(w, reachFrom(w, bare(w, v)), [type]);
    };
    const t = w.p.types[expected];
    for (let i = 0; !slot && i < e.writes.n; i++) {
        const r = w.refs.at[e.writes.at + i];
        slot = qualified === undefined ? fromParam(w, objOf(r)) : r & CONST;
    }
    for (let i = 0; !slot && i < n; i++) {
        if (!isMut(mask, i) || t?.components?.[i]?.readonly) continue;
        slot = out(arg(w, args, i), t?.components?.[i]?.type ?? NONE);
    }
    for (let k = 0; !slot && k < outputs.length; k++) {
        const part = !k ? t?.components?.[t.nparams] : undefined;
        if (part?.readonly || (body && k < 32 && ((body.rconst >>> k) & 1))) continue;
        slot = out(outputs[k], part && part.type >= 0 ? part.type : body ? resultType(body, k) : NONE, true);
    }
    for (let q = e.qfirst; q < e.qfirst + e.qn; q++) {
        const run = w.qruns[q];
        for (let a = 0; a < run.nargs; a++) all = union(w, all, w.qargs[run.args + a]);
    }
    w.qruns.length = qmark; w.qargs.length = amark; w.sets.n = args;
    if (!slot) next.values = union(w, next.values, reachFrom(w, qualified === undefined ? bare(w, all) : all));
    return slot;
}

function constHanded(w: Walk, s: Site, recv: ASet, args: number, nargs: number): void {
    if (!w.report || !s.o) return;
    for (let a = -1; a < nargs; a++) {
        const type = inputType(w, s, a);
        if (type >= 0 && !(w.p.types[type].flags & TypeFlag.FN)) continue;
        let todo = reachFrom(w, a < 0 ? recv : arg(w, args, a));
        const seen = new Set<number>();
        let expected = a < 0 ? NONE : w.p.types[s.type]?.components?.[a]?.type ??
            (s.o.kind === Op.CALL && s.o.part === Target.DECLARED ? w.p.contracts[s.o.ref].inputs?.[a] : undefined) ?? NONE;
        let count = 0;
        while (todo.n) {
            const next = { values: EMPTY }, t = w.p.types[expected];
            for (let i = 0; i < todo.n; i++) {
                const r = w.refs.at[todo.at + i], obj = objOf(r), flags = w.oflags[obj];
                if (w.okind[obj] !== K_MADE || !((flags & F_CORO) || ((flags & F_FN) && w.ofn[obj] >= 0)) || seen.has(r)) continue;
                seen.add(r);
                if (!hasConst(w, reachFrom(w, one(w, r), false))) continue;
                if (++count > 4096 || givenBy(w, obj, t?.kind === TypeKind.FUNCTION ? expected : NONE, next, r)) {
                    say(w, s.o.line, s.o.col, Rule.CONST_ESCAPE, 'this function is read through const data but grants writable access to its captures');
                    return;
                }
            }
            todo = next.values;
            expected = t?.kind === TypeKind.FUNCTION ? t.components?.[t.nparams]?.type ?? NONE : NONE;
        }
    }
}

function handed(w: Walk, s: Site, recv: ASet, args: number, nargs: number, more = EMPTY): void {
    constHanded(w, s, recv, args, nargs);
    aliasHandoff(w, s, recv, args, nargs, more);
    if (!w.someParam) return;
    let first = reachFrom(w, more), slot = 0, count = 0;
    const expected = new Map<number, number>();
    const signature = w.p.types[s.type];
    for (let i = -1; i < nargs && !slot; i++) {
        const v = i < 0 ? recv : arg(w, args, i);
        if (!v.n) continue;
        const all = reachFrom(w, bare(w, v));
        const types = s.values >= 0 && s.o ? [inputType(w, s, i)] : signature?.kind === TypeKind.FUNCTION ? signature.parts : [NONE];
        slot = opaqueParam(w, all, types);
        first = union(w, first, all);
        if (i < 0) continue;
        const type = signature?.kind === TypeKind.FUNCTION ? signature.components?.[i]?.type ?? NONE :
            s.o?.kind === Op.CALL && s.o.part === Target.DECLARED ? w.p.contracts[s.o.ref].inputs?.[i] ?? NONE : NONE;
        for (let j = 0; j < v.n; j++) {
            const obj = objOf(w.refs.at[v.at + j]);
            expected.set(obj, w.p.types[type]?.kind === TypeKind.FUNCTION && (expected.get(obj) ?? type) === type ? type : NONE);
        }
    }
    while (!slot && first.n) {
        const grow = w.grow, seen = new Set<number>();
        let todo = first;
        while (todo.n && !slot) {
            const next = { values: EMPTY };
            for (let i = 0; i < todo.n && !slot; i++) {
                const obj = objOf(w.refs.at[todo.at + i]), flags = w.oflags[obj];
                if (w.okind[obj] !== K_MADE || !((flags & F_CORO) || ((flags & F_FN) && w.ofn[obj] >= 0)) || seen.has(obj)) continue;
                seen.add(obj);
                const held = reachFrom(w, one(w, mk(obj, 0)), false);
                let source = 0;
                for (let k = 0; !source && k < held.n; k++) source = fromParam(w, objOf(w.refs.at[held.at + k]));
                if (source) slot = ++count > 4096 ? source : givenBy(w, obj, expected.get(obj) ?? NONE, next);
            }
            todo = next.values;
        }
        if (w.grow === grow) break;
    }
    if (slot) sayGiven(w, s.o!, slot, viaOf(w, s, ROLE_OTHER, -1));
}

function resumeAccess(w: Walk, s: Site, args: number, nargs: number, mask: bigint): void {
    const mark = w.tmp.n;
    if (w.in === IN_PARENT && w.someParam) {
        // A flowing writable view from a prior resume may still be in use.
        for (const [obj, mode] of w.stash) {
            if (!(mode & 4)) continue;
            const slot = writesParam(w, reachFrom(w, one(w, mk(obj, 0))), NONE);
            if (slot) { sayGiven(w, s.o!, slot, viaOf(w, s, ROLE_OTHER, -1)); break; }
        }
    }
    for (const obj of w.stash.keys()) w.tmp.push(mk(obj, 0));
    handed(w, s, EMPTY, args, nargs, seal(w, mark));
    if (w.in === IN_PARENT && w.someParam) {
        for (const [obj, mode] of w.stash) if (mode & 2) w.tmp.push(mk(obj, 0));
        const all = reachFrom(w, seal(w, mark));
        for (let i = 0; i < all.n; i++) {
            const r = w.refs.at[all.at + i], obj = objOf(r);
            if ((r & CONST) || ((w.stash.get(obj) ?? 0) & 2)) continue;
            const slot = fromParam(w, obj);
            if (slot) { sayGiven(w, s.o!, slot, viaOf(w, s, ROLE_OTHER, -1)); break; }
        }
    }
    for (let i = 0; i < nargs; i++) {
        const v = arg(w, args, i), mode = isMut(mask, i) ? 3 : 1;
        const flows = flowSource(w, s, i) && !constParameter(w, s, i);
        for (let j = 0; j < v.n; j++) {
            const obj = objOf(w.refs.at[v.at + j]), old = w.stash.get(obj) ?? 0;
            const access = old | mode | (flows && !(w.refs.at[v.at + j] & CONST) ? 4 : 0);
            if (old === access) continue;
            w.stash.set(obj, access);
            w.grow++;
        }
    }
}

function hands(w: Walk, s: Site, body: number): void {
    if (!(w.an.facts[body].flags & FACT_HANDS)) return;
    if (w.an.generic[w.body]) { w.flags |= FACT_HANDS; return; }
    const o = s.o;
    if (!o) return;
    const inside = (value: number) => {
        const type = typeOf(w.b, value), t = w.p.types[type];
        return t && (t.kind === TypeKind.FUNCTION ? t.parts : [type]).some(k => runsType(w.p, k, false) || runsType(w.p, k, true));
    };
    let hit = s.values < 0;
    for (let i = 0; !hit && i < w.b.pool[s.values - 1]; i++) hit = inside(poolAt(w, s, i));
    if (!hit && o.kind === Op.CALL && o.a >= 0) hit = inside(o.a);
    for (let k = 0; !hit && o.res >= 0 && k < results(o); k++) hit = inside(o.res + k);
    const t = w.p.bodies[body];
    if (hit) say(w, o.line, o.col, Rule.CONST_WRITE,
        `'${t.mname ?? t.name}' is used with a type that can hold a function value: it may hand what a parameter that is not marked 'mut' gave to code that is not known`);
}

/** A target that is not known: its `mut` arguments and writable receiver are written for the permission rules only. */
function unknownTarget(w: Walk, s: Site, recv: ASet, recvWritable: boolean, args: number, nargs: number, mask: bigint,
    res: number, nres: number, native: number, limit: boolean, isClosed = false): void {
    let all = flowReceiver(w, s) ? bare(w, recv) : EMPTY;
    let v = viaOf(w, s, ROLE_RECEIVER, -1);
    w.unsure++;
    if (recvWritable) write(w, s.o!, recv, v);
    for (let i = 0; i < nargs; i++) {
        if (limit || flowSource(w, s, i)) all = union(w, all, passedAccess(w, s, args, i));
        if (!isMut(mask, i)) continue;
        v = viaOf(w, s, ROLE_ARGUMENT, i);
        write(w, s.o!, arg(w, args, i), v);
    }
    w.unsure--;
    if (!isClosed && (limit || s.o?.kind !== Op.CALL || s.o.part !== Target.OPERATOR)) transfer(w, all);
    if (native !== 1) {
        if (w.in === IN_PARENT) {
            if (recvWritable) {
                retainedMethod(w, recv);
                w.access = union(w, w.access, recv);
            }
            for (let i = 0; i < nargs; i++) if (isMut(mask, i)) w.access = union(w, w.access, arg(w, args, i));
        }
        handed(w, s, recv, args, nargs);
    }
    if (recvWritable) givenBelow(w, s, recv, -1);
    for (let i = 0; i < nargs; i++) if (isMut(mask, i)) givenBelow(w, s, arg(w, args, i), i);
    if (native === 1) exactDropReach(w, all); else exactClear(w);
    namedReach(w, all);
    for (let i = 0; recvWritable && i < recv.n; i++) hold(w, objOf(w.refs.at[recv.at + i]), P_HELD, all, possibleStore(w, s, -1, all));
    for (let i = 0; i < nargs; i++)
        for (let k = 0; isMut(mask, i) && k < arg(w, args, i).n; k++)
            hold(w, objOf(w.refs.at[arg(w, args, i).at + k]), P_HELD, all, possibleStore(w, s, i, all));
    const from = nres ? dataGiven(w, s, recv, args, nargs) : EMPTY;
    let results = EMPTY;
    for (let k = 0; k < nres; k++) {
        const obj = opaqueResult(w, s, origin(w, s.at), k, limit);
        hold(w, obj, P_HELD, all, 0);
        paramMark(w, s, obj, from, k);
        results = union(w, results, one(w, mk(obj, 0)));
        hold(w, obj, P_ANY, mayGive(w, s, recv, args, nargs, k, limit, true), 0);
        gain(w, res, k, one(w, mk(obj, 0)));
        gain(w, res, k, mayGive(w, s, recv, args, nargs, k, limit, false));
    }
    if (native !== 1 && (limit || !freshResult(w, s))) heldResults(w, recvWritable ? recv : EMPTY, args, nargs, mask, results);
    if (native !== 1) w.flags |= FACT_UNKNOWN;
    if (native || w.in !== IN_PARENT) return;
    const r = reach(w, all);
    const mark = w.tmp.n;
    for (let i = 0; i < r.n; i++) {
        const kind = w.okind[objOf(w.refs.at[r.at + i])];
        if (kind !== K_MADE && kind !== K_GLOBAL && kind !== K_UNKNOWN) w.tmp.push((w.refs.at[r.at + i] & ~MARKS) >>> 0);
    }
    const outs = seal(w, mark);
    if (outs.n) runRecord(w, s, INT32_MIN + 6, outs, 0, 0, 0n, 0, 1);
}

/** A set of the facts (nodes) as the caller's objects. */
export function mapped(w: Walk, map: number, s: ASet): ASet {
    const an = w.an;
    const mark = w.tmp.n;
    for (let i = 0; i < s.n; i++) {
        const r = an.frefs.at[s.at + i];
        const add = r & (CONST | LOOSE), drop = r & LOOSE ? DIRECT | KEPT : 0;
        const v = w.sets.at[map + objOf(r)];
        w.tmp.room(v.n);
        for (let k = 0; k < v.n; k++) w.tmp.at[w.tmp.n++] = ((w.refs.at[v.at + k] | add) & ~drop) >>> 0;
    }
    return seal(w, mark);
}

function roleOf(t: Body, nodes: AnObj[], base: number, node: number): { role: number; arg: number } {
    let n = nodes[base + node];
    while (n.kind === K_PART || n.kind === K_REST) n = nodes[base + n.a];
    if (n.kind !== K_INPUT) return { role: ROLE_OTHER, arg: -1 };
    if (t.slots[n.a].kind === SlotKind.RECEIVER) return { role: ROLE_RECEIVER, arg: -1 };
    if (t.slots[n.a].kind === SlotKind.CAPTURE) return { role: ROLE_CAPTURE, arg: -1 };
    return { role: ROLE_ARGUMENT, arg: n.a - (t.receiver >= 0 ? 1 : 0) };
}

function inputOf(w: Walk, t: Body, slot: number, recv: ASet, args: number, nargs: number, fn: number, hasFn: boolean): ASet {
    const kind = t.slots[slot].kind;
    if (kind === SlotKind.RECEIVER) return recv;
    if (kind === SlotKind.PARAM) {
        const i = slot - (t.receiver >= 0 ? 1 : 0);
        return i < nargs ? arg(w, args, i) : EMPTY;
    }
    if (kind !== SlotKind.CAPTURE || !hasFn) return EMPTY;
    let k = 0;
    for (let i = 0; i < slot; i++) if (t.slots[i].kind === SlotKind.CAPTURE) k++;
    return read(w, one(w, fn), P_CAPTURE + k);
}

/** Two runs are two places: the objects one makes are not the objects the other makes (`an_run_salt`). */
/** The instance is one id for several instances: made at a place inside a loop, or marked. */
export function manyInstances(w: Walk, obj: number): boolean {
    return (moreOf(w, obj) & M_SEVERAL) !== 0 ||
        (w.okind[obj] === K_MADE && (w.oa[obj] < 0 || w.oa[obj] >= w.b.ops.length || (w.opf[w.oa[obj]] & OP_LOOP) !== 0));
}

export function runSalt(run: Run): number {
    return ((Math.imul(run.origin, 2654435761) ^ Math.imul(run.site, 40503)) | 1) >>> 0;
}

export function salted(orig: number, salt: number): number {
    return (0x40000000 | ((Math.imul(orig, 2246822519) ^ salt) >>> 2)) >>> 0;
}

function keptBy(w: Walk, inst: number, orig: number, idx: number): ASet {
    const e = edgeOf(w, inst, P_KEPT);
    const mark = w.tmp.n;
    const to = e >= 0 ? w.eto[e] : EMPTY;
    for (let i = 0; i < to.n; i++) {
        const o = objOf(w.refs.at[to.at + i]);
        if (w.okind[o] === K_MADE && w.ob[o] === orig && w.oidx[o] === idx) w.tmp.push(mk(o, 0));
    }
    return seal(w, mark);
}

/** All that lies below the objects of `v` in the caller, without them (a rest node of any part). */
function belowAll(w: Walk, v: ASet): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i];
        const o = objOf(r);
        if (w.oflags[o] & F_BLOB) w.tmp.push(r);
        else if (w.okind[o] !== K_MADE) w.tmp.push(mk(rest(w, root(w, o), -1, P_ANY), r & MARKS));
        for (let k = w.efirst[o]; k; k = w.enext[k - 1]) {
            const to = w.eto[k - 1];
            for (let t = 0; t < to.n; t++) w.tmp.push(mk(objOf(w.refs.at[to.at + t]), (r & MARKS) | (w.refs.at[to.at + t] & CONST)));
        }
    }
    return reach(w, seal(w, mark));
}

/** The caller's set of fact node `i` (`an_map_node`). */
export function mapNode(w: Walk, s: Site, body: number, f: Facts, map: number, i: number, recv: ASet, args: number, nargs: number,
    fn: number, hasFn: boolean): void {
    const n = factNode(w.an, f, i);
    let out = EMPTY;
    switch (n.kind) {
        case K_UNKNOWN: out = one(w, mk(0, 0)); break;
        case K_INPUT: out = inputOf(w, w.p.bodies[body], n.a, recv, args, nargs, fn, hasFn); break;
        case K_PART: out = readValue(w, w.sets.at[map + n.a], n.b); break;
        case K_REST:
            if (n.b === P_ANY) { out = belowAll(w, w.sets.at[map + n.a]); break; }
            if (w.farMap !== w.maps || w.farRoot !== map + n.a || w.farFirst !== n.fn) {
                w.far = farOf(w, w.sets.at[map + n.a], n.fn);
                w.farMap = w.maps; w.farRoot = map + n.a; w.farFirst = n.fn;
            }
            out = beyond(w, w.far, n.fn, n.b);
            break;
        case K_GLOBAL: out = one(w, mk(anObject(w, K_GLOBAL, n.a, 0, 0), CONST)); break;
        case K_GIVEN: out = w.sets.at[map + i]; break;
        case K_MADE: {
            if (n.a < 0 && (n.flags & F_FN) && n.fn === body && hasFn) { out = one(w, fn); break; }
            const kept = (n.flags & F_HELD) !== 0;
            const held = kept || s.keyall ? s.held : 0;
            const merged = !kept && !held && w.an.group[body] === w.an.group[w.body] && !(n.flags & (F_FN | F_CORO | F_NONE | F_HANDLE));
            const orig = merged ? ORIGIN_GROUP : s.salt && !kept && !held ? salted(n.b, s.salt) | 0 : n.b;
            const obj = made(w, held ? held : s.at, orig, merged ? 0 : n.idx, n.flags & (F_BLOB | F_FN | F_CORO | F_COPY | F_NONE | F_HELD | F_HANDLE));
            w.ofn[obj] = n.fn;
            if (!merged) madeBy(w, obj, i);
            if ((n.flags & F_MANY) || n.b === ORIGIN_GROUP || (s.several && s.salt && !held) || (s.instances && held) || (s.salt && held)) moreSet(w, obj, M_SEVERAL);
            out = one(w, mk(obj, 0));
            if (kept && held) out = union(w, out, keptBy(w, heldInst(held), n.b, n.idx));
            break;
        }
    }
    w.sets.at[map + i] = out;
}

export function givenRooted(w: Walk, f: Facts, i: number): boolean {
    let n = factNode(w.an, f, i);
    while (n.kind === K_PART || n.kind === K_REST) n = factNode(w.an, f, n.a);
    return n.kind === K_GIVEN;
}

export function heldRun(w: Walk, f: Facts, run: Run): boolean {
    for (let i = 0; i < f.nnodes; i++) {
        const n = factNode(w.an, f, i);
        if (n.kind === K_GIVEN && n.a === run.site && n.b === run.origin && (n.flags & F_HELD)) return true;
    }
    return false;
}

/** The facts run the function value of node `p`, or one it holds (`runs_node`). */
function runsNode(w: Walk, f: Facts, p: number): boolean {
    const an = w.an;
    for (let r = 0; r < f.nruns; r++) {
        const fns = an.fruns[f.runs + r].fn;
        for (let i = 0; i < fns.n; i++)
            for (let n = objOf(an.frefs.at[fns.at + i]); ; n = factNode(an, f, n).a) {
                if (n === p) return true;
                const k = factNode(an, f, n).kind;
                if (k !== K_PART && k !== K_REST) break;
            }
    }
    return false;
}

/**
 * A node of a callee's facts whose object the caller cannot name (`vague_node`): the result of a
 * call made in the callee, or what a collection holds.
 */
function vagueNode(w: Walk, f: Facts, i: number): boolean {
    for (;;) {
        const n = factNode(w.an, f, i);
        if (n.kind === K_GIVEN || n.kind === K_REST) return true;
        if (n.kind !== K_PART) return false;
        if (n.b === P_ELEMENT || n.b === P_ANY) return true;
        i = n.a;
    }
}

/** A sequence of calls through the same parameter field can use the actual callback
 * stores instead of the conservative storage of its signature (forwarding_field). */
function forwardingField(w: Walk, body: number, f: Facts): ASet {
    const t = w.p.bodies[body], an = w.an;
    if (w.in !== IN_PARENT || f.nruns < 2 || !f.nedges ||
        (t.flags & (BodyFlag.GENERIC | BodyFlag.INSTANCE | BodyFlag.CORO))) return EMPTY;
    for (let i = 0; i < f.nedges; i++) if (an.fedges[f.edges + i].part !== P_HELD) return EMPTY;
    const first = an.fruns[f.runs].fn;
    if (first.n !== 1) return EMPTY;
    const field = factNode(an, f, objOf(an.frefs.at[first.at]));
    if (field.kind !== K_PART) return EMPTY;
    const input = factNode(an, f, field.a);
    if (input.kind !== K_INPUT || t.slots[input.a].kind !== SlotKind.PARAM) return EMPTY;
    let runs = 0, read = NONE;
    for (let i = 0; i < t.ops.length; i++) {
        const o = t.ops[i];
        if (o.kind === Op.GET || o.kind === Op.RETURN || (o.kind === Op.SET && o.a !== input.a)) continue;
        if (o.kind === Op.READ && i && o.part === Part.FIELD) {
            const get = t.ops[i - 1];
            if (get.kind !== Op.GET || get.res !== o.a || get.a !== input.a ||
                w.p.types[typeOf(t, o.a)]?.kind !== TypeKind.STRUCT ||
                P_FIELD + an.partids[body][o.ref] !== field.b) return EMPTY;
            read = o.res;
        } else if (o.kind === Op.RUN && read >= 0 && o.a === read && runs < f.nruns && an.fruns[f.runs + runs].site === i) {
            read = NONE;
            runs++;
        } else return EMPTY;
    }
    return runs === f.nruns ? first : EMPTY;
}

function resolvedField(w: Walk, map: number, field: ASet): boolean {
    if (!field.n) return false;
    const fns = w.sets.at[map + objOf(w.an.frefs.at[field.at])];
    if (fns.n !== 1) return false;
    const obj = objOf(w.refs.at[fns.at]);
    return w.okind[obj] === K_MADE && !!(w.oflags[obj] & F_FN) && w.ofn[obj] >= 0;
}

function applyRuns(w: Walk, s: Site, body: number, f: Facts, map: number, field: ASet): boolean {
    const an = w.an;
    let grew = false, seen = w.grow;
    for (let r = 0; r < f.nruns; r++) {
        const run = an.fruns[f.runs + r];
        const args = room(w, run.nargs), res = room(w, run.nres);
        for (let i = 0; i < run.nargs; i++) w.sets.at[args + i] = mapped(w, map, an.fsets[run.args + i]);
        const fns = mapped(w, map, resolvedField(w, map, field) ? field : run.fn);
        const inner: Site = {
            o: s.o, at: s.at, values: -1, name: 'this function', mut: run.mask, constrained: false, type: run.type, resume: run.resume,
            salt: runSalt(run), held: s.held, keyall: s.keyall || (s.held !== 0 && heldRun(w, f, run)),
            several: s.several || run.several !== 0 || s.salt !== 0
        };
        const was = w.in, wasAt = w.inAt;
        if (run.stores) {
            let resolve = !!run.mask;
            for (let k = 0; !resolve && k < fns.n; k++) {
                const obj = objOf(w.refs.at[fns.at + k]);
                resolve = w.okind[obj] === K_MADE && !!((w.oflags[obj] & F_CORO) || ((w.oflags[obj] & F_FN) && w.ofn[obj] >= 0));
            }
            for (const e of run.stores.values()) {
                const holders = w.sets.at[map + e.obj], to = mapped(w, map, e.to);
                for (let k = 0; to.n && k < holders.n; k++) {
                    const obj = objOf(w.refs.at[holders.at + k]);
                    if (!resolve) {
                        if (writableInput(w, obj)) (inner.pending ??= []).push({ ...e, obj, to });
                    } else if (w.in !== IN_CHILD || w.okind[obj] === K_MADE) hold(w, obj, e.part, to, e.flags);
                }
            }
        }
        if (run.owner) { w.in = IN_OWNER; w.inAt = was === IN_OWNER ? wasAt : s.o; }
        let vague = 0;
        for (let i = 0; i < run.nargs && !vague; i++) {
            const got = an.fsets[run.args + i];
            for (let k = 0; k < got.n && !vague; k++) vague = vagueNode(w, f, objOf(an.frefs.at[got.at + k])) ? 1 : 0;
        }
        w.maybe++; w.unsure += run.unseen; w.vague += vague;
        runSet(w, inner, run.origin, fns, args, run.nargs, run.mask, res, run.nres);
        w.maybe--; w.unsure -= run.unseen; w.vague -= vague;
        w.in = was; w.inAt = wasAt;
        const filled = fillGiven(w, f, map, run, res);
        w.sets.n = args;
        if (filled || seen !== w.grow) { grew = remap(w, s, body, f, map) || filled || grew; seen = w.grow; }
    }
    return grew;
}

export function fillGiven(w: Walk, f: Facts, map: number, run: Run, res: number): boolean {
    let grew = false;
    for (let i = 0; i < f.nnodes; i++) {
        const n = factNode(w.an, f, i);
        if (n.kind !== K_GIVEN || n.a !== run.site || n.b !== run.origin || n.idx >= run.nres) continue;
        const all = union(w, w.sets.at[map + i], w.sets.at[res + n.idx]);
        if (all.n !== w.sets.at[map + i].n) grew = true;
        w.sets.at[map + i] = all;
    }
    return grew;
}

export function remap(w: Walk, s: Site, body: number, f: Facts, map: number): boolean {
    let grew = false;
    w.maps++;
    for (let i = 0; i < f.nnodes; i++) {
        const kind = factNode(w.an, f, i).kind;
        if (kind !== K_PART && kind !== K_REST) continue;
        const old = w.sets.at[map + i];
        mapNode(w, s, body, f, map, i, EMPTY, 0, 0, 0, false);
        const all = union(w, old, w.sets.at[map + i]);
        if (all.n !== old.n) grew = true;
        w.sets.at[map + i] = all;
    }
    return grew;
}

export function remapUnknown(w: Walk, f: Facts, map: number): void {
    for (let i = 0; i < f.nnodes; i++) {
        const kind = factNode(w.an, f, i).kind;
        if (kind !== K_GIVEN && kind !== K_PART && kind !== K_REST) continue;
        w.sets.at[map + i] = union(w, w.sets.at[map + i], one(w, mk(0, 0)));
    }
}

/** The edges of the facts, added in the caller: of the made nodes (`made`) or of the outside ones; what they put into an owner. */
export function mapEdges(w: Walk, s: Site, t: Body, f: Facts, map: number, madeNodes: boolean, check: boolean): ASet {
    const an = w.an;
    const memo = new Map<number, ASet>();
    let kept = EMPTY;
    const sure = (w.in === IN_PARENT || madeNodes) && !w.maybe && !w.unsure && w.nested === 1 && !!s.o && s.at >= 0 && s.at < w.b.ops.length &&
        (w.opf[s.at] & OP_SURE) !== 0;
    const checked = new Uint8Array(f.nnodes + 1), stored = new Uint8Array(f.nnodes + 1);
    for (let i = 0; i < f.nnodes; i++) stored[i] = factNode(an, f, i).kind !== K_MADE ? 1 : 0;
    for (let grew = true; grew;) {
        grew = false;
        for (let i = 0; i < f.nedges; i++) {
            const e = an.fedges[f.edges + i];
            for (let k = 0; stored[e.obj] && (e.flags & E_OPEN) && k < e.to.n; k++) {
                const t2 = objOf(an.frefs.at[e.to.at + k]);
                if (!stored[t2]) { stored[t2] = 1; grew = true; }
            }
        }
    }
    for (let i = 0; i < f.nedges; i++) {
        const e = an.fedges[f.edges + i];
        if ((factNode(an, f, e.obj).kind === K_MADE) !== madeNodes) continue;
        if (e.flags & E_NONE) {                      // the callee gave this field no object
            const hs = w.sets.at[map + e.obj];
            for (let k = 0; k < hs.n; k++) { exactDrop(w, objOf(w.refs.at[hs.at + k]), e.part); none(w, objOf(w.refs.at[hs.at + k]), e.part); }
            continue;
        }
        const key = e.to.at * 0x100000 + e.to.n;
        let to = memo.get(key);
        if (!to) { to = mapped(w, map, e.to); if (e.to.n) memo.set(key, to); }
        const holders = w.sets.at[map + e.obj];
        let outside = stored[e.obj] !== 0;
        if (w.in !== IN_PARENT) outside = false;
        for (let k = 0; check && outside && (e.flags & E_OPEN) && k < e.to.n; k++) {
            const r = an.frefs.at[e.to.at + k];
            const { role, arg: a } = roleOf(t, an.fnodes, f.nodes, objOf(r));
            if ((r & CONST) || checked[objOf(r)]) continue;
            checked[objOf(r)] = 1;
            const v = viaOf(w, s, role, a);
            escape(w, w.sets.at[map + objOf(r)], v, v.arg ? v.arg : s.o!);
        }
        if (outside && (e.flags & E_OPEN)) to = without(w, to, CONST);
        let isOne = sure && (e.flags & E_SURE) !== 0 && sureOf(w, holders).n > 0;
        for (let k = 0; isOne && k < e.to.n; k++) isOne = sureOf(w, w.sets.at[map + objOf(an.frefs.at[e.to.at + k])]).n > 0;
        for (let k = 0; k < holders.n; k++) {
            const h = objOf(w.refs.at[holders.at + k]);
            if (w.in !== IN_CHILD || w.okind[h] === K_MADE) hold(w, h, e.part, to, isOne ? e.flags : e.flags & ~E_SURE);
        }
        if (!madeNodes && w.in === IN_OWNER) kept = union(w, kept, mapSure(w, map, e.to, 2));
    }
    return kept;
}

function addSet(w: Walk, k: Key, s: ASet): Key {
    k.add(s.n);
    for (let i = 0; i < s.n; i++) k.add(w.refs.at[s.at + i]);
    return k;
}

function appliedKey(w: Walk, s: Site, body: number, recv: ASet, args: number, nargs: number, fn: number, hasFn: boolean): number {
    const k = new Key().add(body).add(s.at).add(s.constrained ? 1 : 0).add(hasFn ? 1 : 0).big(s.mut)
        .add(w.an.facts[body].flags & FACT_MAKES ? s.salt : 0).add(fn);
    addSet(w, k, recv);
    for (let i = 0; i < nargs; i++) addSet(w, k, arg(w, args, i));
    k.add(w.in).add(w.rec).add(s.held).add(s.keyall ? 1 : 0);
    return addSet(w, k, records(w)).value();
}

export function memoClear(w: Walk): void {
    w.memo.length = 0;
    w.mindex.clear();
}

/** Whether a level being applied (or asked) already covers this body with these values (`an_covered`). */
export function covered(w: Walk, body: number, fn: number, recv: ASet, args: number, nargs: number, query: boolean): boolean {
    for (let i = 0; i < w.nested; i++) {
        const l = w.applying[i];
        if (l.body !== body || l.query !== query || (fn !== -1 && l.fn !== fn) || nargs > l.nargs || !subset(w, recv, l.recv)) continue;
        let k = 0;
        while (k < nargs && subset(w, arg(w, args, k), arg(w, l.args, k))) k++;
        if (k === nargs) return true;
    }
    return false;
}

export function enter(w: Walk, body: number, fn: number, recv: ASet, args: number, nargs: number, query: boolean): void {
    w.applying[w.nested++] = { body, nargs, query, fn, args, recv };
}

function breaksContract(w: Walk, body: number): boolean {
    const r = ready(w, body);
    if (r <= 0) return r < 0;
    const f = w.an.facts[body];
    return (f.flags & (FACT_STRICT | FACT_UNKNOWN | FACT_GIVES | FACT_BREAKS)) !== 0 || f.writes.n > 0 || f.swrites.n > 0 || f.owrites.n > 0 ||
        f.okeeps.n > 0 || f.nruns > 0 || f.nlefts > 0 || f.gives.n > 0;
}

function chosenBreaks(w: Walk, s: Site, body: number): boolean {
    const an = w.an;
    const o = s.o!;
    const names = opNames(an, body);
    if (!names.length) return false;
    const nargs = w.b.pool[s.values - 1], nres = o.res >= 0 ? (o.b > 1 ? o.b : 1) : 0;
    const types: number[] = [];
    if (o.kind === Op.CALL && o.a >= 0) types.push(typeOf(w.b, o.a));
    for (let i = 0; i < nargs; i++) if (poolAt(w, s, i) >= 0) types.push(typeOf(w.b, poolAt(w, s, i)));
    for (let k = 0; k < nres; k++) if (typeOf(w.b, o.res + k) >= 0) types.push(typeOf(w.b, o.res + k));
    const owners = typeOwners(an, types, 32);
    for (const id of names) {
        for (const m of an.methodsNamed(id)) {
            const t = w.p.bodies[m];
            let fits = owners.open || (owners.proto && t.kind === BodyKind.PROTOTYPE);
            for (let d = 0; d < owners.decls.length && !fits; d++) fits = owners.decls[d] === t.owner;
            if (fits && breaksContract(w, m)) return true;
        }
    }
    return false;
}

/** The operator contract (decision 10): refused at the call that chooses a type whose operator breaks it. */
function contract(w: Walk, s: Site, body: number): void {
    const an = w.an;
    if (s.values < 0 || !s.o || w.nested) return;
    if (!(an.facts[body].flags & FACT_BREAKS) && !(an.generic[body] && !an.generic[w.body] && chosenBreaks(w, s, body))) return;
    if (w.b.flags & BodyFlag.INSTANCE) { w.flags |= FACT_BREAKS; return; }
    const t = w.p.bodies[body];
    say(w, s.o.line, s.o.col, Rule.CONST_WRITE,
        `'${t.mname ?? t.name}' is used with a type whose operator writes its receiver or its operand, runs a function value or gives data to a process: an operator constraint allows none of these`);
}

/**
 * The facts of `body` applied at the site (`apply`): 1 when applied, 0 when the body's facts are
 * not there yet in its group, -1 when covered by a level, -2 at a limit.
 */
/**
 * The parts the callee certainly replaced (`exacts`), when this call certainly ran here, once, with
 * nothing beside it: one holder and one value on this side too. A body of the same group is still being solved.
 */
/**
 * The callee stores into an object it did not make, or runs a function value: its facts tell which
 * parts, not in which order, and they were found with every parameter another object. An entry of
 * the caller is true before the call only (`an_stores_outside`).
 */
export function storesOutside(an: Walk['an'], f: Facts): boolean {
    if (f.nruns || (f.flags & FACT_UNKNOWN)) return true;
    for (let i = 0; i < f.nedges; i++) if (factNode(an, f, an.fedges[f.edges + i].obj).kind !== K_MADE) return true;
    return false;
}

/** Another edge of the callee stores into the same part of the same object on this side (`exact_crossed`). */
function exactCrossed(w: Walk, f: Facts, map: number, node: number, p: number, holder: number): boolean {
    const an = w.an;
    for (let i = 0; i < f.nedges; i++) {
        const e = an.fedges[f.edges + i];
        if (e.obj === node || (e.part !== p && e.part !== P_ANY && e.part !== P_HELD && e.part !== P_FIELDS)) continue;
        const hs = w.sets.at[map + e.obj];
        for (let k = 0; k < hs.n; k++) if (objOf(w.refs.at[hs.at + k]) === holder) return true;
    }
    return false;
}

function exacts(w: Walk, s: Site, body: number, f: Facts, map: number): void {
    const an = w.an;
    if (w.in !== IN_PARENT || w.maybe || w.unsure || w.nested !== 1 || an.group[body] === an.group[w.body]) return;
    if (s.o && s.o.kind === Op.CALL && s.o.part === Target.DECLARED) return;   // through an interface: which class answers is not known
    for (let i = 0; i < f.nexacts; i++) {
        const at = f.exacts + 3 * i;
        const holders = w.sets.at[map + an.fexacts[at]];
        if (holders.n !== 1 || exactCrossed(w, f, map, an.fexacts[at], an.fexacts[at + 1], objOf(w.refs.at[holders.at]))) continue;
        if (an.fexacts[at + 2] === EMPTY_REF) { exactPut(w, w.refs.at[holders.at], an.fexacts[at + 1], EMPTY_REF); continue; }
        const to = w.sets.at[map + objOf(an.fexacts[at + 2])];
        if (to.n !== 1) continue;
        exactPut(w, w.refs.at[holders.at], an.fexacts[at + 1], (w.refs.at[to.at] | (an.fexacts[at + 2] & CONST)) >>> 0);
    }
}

export function apply(w: Walk, s: Site, body: number, recv: ASet, args: number, nargs: number, fn: number, hasFn: boolean, res: number, nres: number): number {
    const an = w.an;
    let f = an.facts[body];
    const t = w.p.bodies[body];
    contract(w, s, body);
    hands(w, s, body);
    const r = ready(w, body);
    if (r <= 0) return r ? -2 : 0;
    if (f.flags & FACT_STRICT) return -2;
    if (covered(w, body, hasFn ? objOf(fn) : -1, recv, args, nargs, false)) { an.stats.nested++; return -1; }
    if (w.nested >= MAX_NESTED) { an.stats.nested++; return -2; }
    const key = appliedKey(w, s, body, recv, args, nargs, fn, hasFn);
    const at = w.mindex.get(key);
    const m = at !== undefined && at < w.memo.length && w.memo[at].key === key ? w.memo[at] : undefined;
    if (m && m.body === body && m.grow === stamp(w) && m.nres >= nres) {
        for (let k = 0; k < nres; k++) gain(w, res, k, w.kept[m.res + k]);
        return 1;
    }
    const specialized = replay(w, s, body, f, recv, args, nargs, fn, hasFn);
    if (specialized?.limited) return -2;
    if (specialized) f = specialized.facts;
    const map = room(w, f.nnodes), first = w.kept.length;
    w.maps++;
    for (let k = 0; k < nres; k++) w.kept.push(EMPTY);
    enter(w, body, hasFn ? objOf(fn) : -1, recv, args, nargs, false);
    an.stats.applied++;
    w.apps++;
    if (storesOutside(an, f)) exactClear(w);
    // a resume and a run happen at a time this place does not know: what they read is not what the map holds here
    const blind = s.held !== 0 || s.salt !== 0 ? 1 : 0;
    w.blind += blind;
    for (let i = 0; i < f.nnodes; i++) mapNode(w, s, body, f, map, i, recv, args, nargs, fn, hasFn);
    if (w.in === IN_PARENT && f.access.n) {
        const access = mapped(w, map, f.access);
        retainedMethod(w, access);
        givenBelow(w, s, access, -1, true);
        handed(w, s, EMPTY, 0, 0, access);
        w.access = union(w, w.access, access);
    }
    mapEdges(w, s, t, f, map, true, true);
    const field = forwardingField(w, body, f);
    for (let round = 0; f.nruns && applyRuns(w, s, body, f, map, field); round++) {
        if (round < 2) continue;
        remapUnknown(w, f, map);
        an.stats.nested++;
        break;
    }
    if (f.nruns) mapEdges(w, s, t, f, map, true, true);
    for (let i = 0; w.in === IN_PARENT && i < f.nneeds; i++) {
        const need = an.fneeds[f.needs + i];
        if (need.kind <= NEED_CALLED || need.kind >= NEED_SHARED_WRITE) continue;
        w.ran = runsNode(w, f, need.p);
        needCheck(w, viaOf(w, s, ROLE_OTHER, -1), need, w.sets.at[map + need.p], w.sets.at[map + need.w], 0);
        w.ran = false;
    }
    for (let i = 0; i < f.writes.n; i++) {
        const r2 = an.frefs.at[f.writes.at + i];
        const { role, arg: a } = roleOf(t, an.fnodes, f.nodes, objOf(r2));
        let stored = role === ROLE_CAPTURE || (r2 & LOOSE) !== 0 || givenRooted(w, f, objOf(r2));
        if (role === ROLE_RECEIVER || (role === ROLE_ARGUMENT && isMut(s.mut, a))) stored = false;
        if (s.constrained && (role === ROLE_RECEIVER || role === ROLE_ARGUMENT)) { w.flags |= FACT_BREAKS; continue; }
        const v = viaOf(w, s, role, a);
        if (role === ROLE_CAPTURE && !(r2 & LOOSE)) {
            let n = factNode(an, f, objOf(r2));
            let inside = body;
            while (n.kind === K_PART || n.kind === K_REST) n = factNode(an, f, n.a);
            while (inside >= 0 && inside !== w.body) inside = w.p.bodies[inside].parent;
            const wat = 2 * (an.opbase[body] + t.ops.length + n.a);
            if (inside >= 0 && an.wrote[wat]) { v.line = an.wrote[wat]; v.col = an.wrote[wat + 1]; }
            stored = false;
        }
        const unsure = !(r2 & SURE) ? 1 : 0;
        w.unsure += unsure;
        write(w, s.o!, marked(w, w.sets.at[map + objOf(r2)], r2 & LOOSE, stored ? DIRECT | KEPT : 0), v);
        w.unsure -= unsure;
    }
    for (let i = 0; i < f.swrites.n; i++) {
        const r2 = an.frefs.at[f.swrites.at + i];
        const unsure = !(r2 & SURE) ? 1 : 0;
        w.unsure += unsure;
        swrite(w, s.o!, w.sets.at[map + objOf(r2)], viaOf(w, s, ROLE_OTHER, -1));
        w.unsure -= unsure;
    }
    for (let i = 0; i < f.owrites.n; i++) {
        const r2 = an.frefs.at[f.owrites.at + i];
        const was = w.in, wasAt = w.inAt;
        const v = viaOf(w, s, ROLE_OTHER, -1);
        w.in = IN_OWNER; w.inAt = was === IN_OWNER ? wasAt : s.o;
        const unsure = !(r2 & SURE) ? 1 : 0;
        w.unsure += unsure;
        shareWrite(w, s.o!, w.sets.at[map + objOf(r2)], v);
        w.unsure -= unsure;
        w.in = was; w.inAt = wasAt;
    }
    const kept = resolvedField(w, map, field) ? EMPTY : mapEdges(w, s, t, f, map, false, true);
    for (let i = 0; i < f.nneeds; i++) {
        const need = an.fneeds[f.needs + i];
        if (need.kind === NEED_CALLED || need.kind === NEED_RETAINED) {
            if (w.in !== IN_PARENT) continue;
        } else if (need.kind < NEED_SHARED_WRITE) continue;
        const v = viaOf(w, s, ROLE_OTHER, -1);
        const nargs2 = room(w, need.nargs);
        for (let k = 0; k < need.nargs; k++) w.sets.at[nargs2 + k] = mapped(w, map, an.fsets[need.args + k]);
        needCheck(w, v, need, w.sets.at[map + need.p], w.sets.at[map + need.w], nargs2);
        w.sets.n = nargs2;
    }
    for (let i = 0; i < 2 * f.nlefts; i++) {
        const l = an.flefts[f.lefts + (i % f.nlefts)];
        if (!(l.flags & SH_FROZEN) !== i >= f.nlefts) continue;
        const maybe = !(l.flags & SH_SURE) ? 1 : 0;
        w.maybe += maybe;
        const rec = shareStart(w, s.at, l.origin, mapSure(w, map, l.roots, 1), s.o!.line, s.o!.col, l.flags & SH_FROZEN);
        w.maybe -= maybe;
        shareHolder(w, rec, l.handle !== NOPE ? w.sets.at[map + l.handle] : EMPTY);
    }
    if (kept.n) shareInbound(w, kept);
    if (f.okeeps.n) {
        const was = w.in, wasAt = w.inAt;
        w.in = IN_OWNER; w.inAt = was === IN_OWNER ? wasAt : s.o;
        shareInbound(w, mapSure(w, map, f.okeeps, 1));
        w.in = was; w.inAt = wasAt;
    }
    if (f.transfers.n) transfer(w, mapped(w, map, f.transfers));
    if (f.gives.n) shareGave(w, mapSure(w, map, f.gives, 1));
    shareGives(w, f.flags);
    for (let k = 0; k < nres && k < f.nresults; k++) {
        const got = mapped(w, map, an.fsets[f.results + k]);
        gain(w, res, k, got);
        if (w.report && s.o && got.n && (resultType(t, k) < 0 || (w.p.types[resultType(t, k)].flags & TypeFlag.FN))) {
            const held = reachStored(w, got);
            for (let i = 0; i < held.n; i++) closureCheck(w, s.o, objOf(w.refs.at[held.at + i]));
        }
        w.kept[first + k] = got;
    }
    w.blind -= blind;
    exacts(w, s, body, f, map);
    w.memo.push({ key, grow: stamp(w), res: first, nres, body });
    w.mindex.set(key, w.memo.length - 1);
    if (f.flags & FACT_UNKNOWN) w.flags |= FACT_UNKNOWN;
    w.nested--;
    w.sets.n = map;
    specialized?.release();
    return 1;
}

function bodyMask(t: Body): bigint {
    let mask = 0n;
    for (let i = 0, param = 0; i < t.slots.length; i++)
        if (t.slots[i].kind === SlotKind.PARAM) { if (t.slots[i].flags & SlotFlag.MUT) mask |= mutBit(param); param++; }
    return mask;
}

/**
 * The arguments for `mut` parameters, judged at the argument: a read-only pointer handle is
 * refused (spec 3.1.15.1), and a value of a const type fails a checked copy (`copyFails`), as the
 * compiler's checker refuses it (mutability.const-argument).
 */
function handles(w: Walk, s: Site, args: number, nargs: number, mask: bigint): void {
    for (let i = 0; s.values >= 0 && i < nargs; i++) {
        if (!isMut(mask, i) || poolAt(w, s, i) < 0) continue;
        if ((w.b.ops[w.def[poolAt(w, s, i)]].flags & (OpFlag.CONST | OpFlag.ATTR)) === OpFlag.CONST) copyFails(w);
        const t = typeOf(w.b, poolAt(w, s, i));
        if (t < 0 || w.p.types[t].kind !== TypeKind.HANDLE) continue;
        const v = arg(w, args, i);
        for (let k = 0; k < v.n; k++) {
            if (!(w.refs.at[v.at + k] & CONST)) continue;
            const at = w.b.ops[w.def[poolAt(w, s, i)]];
            say(w, at.line, at.col, Rule.CONST_WRITE, `this handle is read-only, through a 'let const' binding or const data, and '${s.name}' takes it as 'mut'`);
            break;
        }
    }
}

function callBody(w: Walk, from: Site, body: number, recv: ASet, args: number, nargs: number, fn: number, hasFn: boolean, res: number, nres: number): void {
    const t = w.p.bodies[body];
    const s: Site = { ...from, mut: bodyMask(t) };
    handles(w, s, args, nargs, s.mut);
    if (apply(w, s, body, recv, args, nargs, fn, hasFn, res, nres) < 0)
        unknownTarget(w, s, recv, t.receiver >= 0 && !(t.flags & BodyFlag.PURE), args, nargs, s.mut, res, nres, 0, true, closed(w.p, t));
}

export function covering(c: Contract, k: number): number { return k < c.fits.length ? c.fits[k] : NONE; }

function declared(w: Walk, from: Site, c: Contract, recv: ASet, args: number, nargs: number, res: number, nres: number): void {
    const writable = (c.flags & ContractFlag.RECEIVER) !== 0 && !(c.flags & ContractFlag.PURE);
    let done = 0;
    const s: Site = { ...from, name: c.name, mut: c.mut };
    handles(w, s, args, nargs, s.mut);
    if (c.kind !== ContractKind.INTERFACE) {
        unknownTarget(w, s, recv, writable, args, nargs, c.mut, res, nres, c.kind === ContractKind.EXTERN ? 1 : 0, false);
        return;
    }
    let v = viaOf(w, s, ROLE_RECEIVER, -1);
    w.unsure++;
    if (writable) write(w, s.o!, recv, v);
    for (let i = 0; i < nargs; i++) {
        if (!isMut(c.mut, i)) continue;
        v = viaOf(w, s, ROLE_ARGUMENT, i);
        write(w, s.o!, arg(w, args, i), v);
    }
    w.unsure--;
    let limit = false;
    const several = c.fits.length > 1 ? 1 : 0;
    w.maybe += several;
    for (let k = 0, body; (body = covering(c, k)) >= 0; k++) {
        if (apply(w, s, body, recv, args, nargs, 0, false, res, nres) >= 0) done++; else limit = true;
    }
    w.maybe -= several;
    if (!done || limit) unknownTarget(w, s, recv, writable, args, nargs, c.mut, res, nres, c.fits.length ? 0 : 2, limit);
}

/** A call in a checked copy at the place of an operator the generic body calls under a constraint. */
function constrained(w: Walk, o: Operation): boolean {
    const from = w.b.origin >= 0 ? w.p.bodies[w.b.origin] : undefined, t = w.p.bodies[o.ref];
    if (!from || !w.an.constrained[w.b.origin] || !t.mname) return false;
    for (const g of from.ops) {
        if (g.kind !== Op.CALL || g.part !== Target.OPERATOR || g.line !== o.line || g.col !== o.col) continue;
        if (from.names[g.ref] === t.mname) return true;
    }
    return false;
}

function results(o: Operation): number { return o.b > 1 ? o.b : o.res >= 0 ? 1 : 0; }

function take(w: Walk, o: Operation, res: number, nres: number): void {
    for (let k = 0; o.res >= 0 && k < nres; k++)
        w.val[o.res + k] = o.flags & OpFlag.CONST ? marked(w, arg(w, res, k), CONST, 0) : arg(w, res, k);
}

function site(o: Operation, at: number, values: number, name: string | undefined, mut: bigint, type: number): Site {
    return { o, at, values, name, mut, constrained: false, type, salt: 0, held: 0, keyall: false, several: false };
}

export function call(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const nres = results(o);
    const a = argsOf(w, o), res = room(w, nres);
    const recv = value(w, o.a);
    const s = site(o, at, o.args + 1, undefined, 0n, NONE);
    shareGiven(w, recv);
    switch (o.part) {
        case Target.BODY: {
            const t = w.p.bodies[o.ref];
            s.name = t.mname ?? t.name;
            s.constrained = constrained(w, o);
            if (s.constrained && breaksContract(w, o.ref)) w.flags |= FACT_BREAKS;
            callBody(w, s, o.ref, recv, a.at, a.n, 0, false, res, nres);
            break;
        }
        case Target.DECLARED: declared(w, s, w.p.contracts[o.ref], recv, a.at, a.n, res, nres); break;
        default:
            s.name = w.b.names[o.ref];
            unknownTarget(w, s, recv, o.part === Target.UNKNOWN, a.at, a.n, 0n, res, nres, o.part === Target.OPERATOR ? 1 : 0, false);
            break;
    }
    take(w, o, res, nres);
}

/** A callback can read a stored getter or a value from a previous callback.
 * Carry its obligation to the caller, which knows the actual function body. */
function protectOutput(w: Walk, output: ASet, fns: ASet): void {
    if (!w.someParam) return;
    let exposed = reachAll(w, output);
    for (let previous = -1; previous !== exposed.n;) {
        const current = exposed;
        previous = current.n;
        for (let i = 0; i < current.n; i++) {
            const source = w.resultSources.get(root(w, objOf(w.refs.at[current.at + i])));
            if (source) exposed = union(w, exposed, reachAll(w, source));
        }
    }
    for (let i = 0; i < exposed.n; i++) {
        const obj = objOf(w.refs.at[exposed.at + i]);
        if (w.okind[root(w, obj)] !== K_INPUT || !fromParam(w, obj)) continue;
        for (let j = 0; j < fns.n; j++) needAdd(w, NEED_CALLED, obj, objOf(w.refs.at[fns.at + j]), 0, 0, 0n);
    }
}

function runRecord(w: Walk, s: Site, orig: number, fns: ASet, args: number, nargs: number, mask: bigint, nres: number, unseen: number): void {
    let run: Run | undefined;
    const at = madeSite(s);
    const owner = w.in === IN_OWNER ? 1 : 0, several = w.loops > 0 || s.several ? 1 : 0;
    for (let i = 0; i < w.runs.length && !run; i++) {
        const r = w.runs[i];
        if (r.site === at && r.origin === orig && r.nargs === nargs && r.owner === owner) run = r;
    }
    if (!run) {
        run = { site: at, origin: orig, fn: EMPTY, args: w.runargs.length, nargs, nres, type: s.type, mask, owner, several, unseen, path: s.salt, resume: s.resume };
        for (let i = 0; i < nargs; i++) w.runargs.push(EMPTY);
        w.runs.push(run);
        w.grow++;
    }
    for (const i of w.writableEdges) {
        const flags = w.eflags[i] & (E_OPEN | E_STORED), part = w.epart[i], to = w.eto[i];
        if (part !== P_HELD) runStore(w, run, { obj: w.eobj[i], part, to, flags });
        else if (flags & E_STORED) protectOutput(w, to, fns);
    }
    for (const edge of s.pending ?? []) runStore(w, run, edge);
    for (const e of run.stores?.values() ?? []) protectOutput(w, e.to, fns);
    // two runs of a callee arrive at this one place
    if ((run.path !== s.salt || several) && !run.several) { run.several = 1; w.grow++; }
    if (run.unseen && !unseen) { run.unseen = 0; w.grow++; }
    let all = union(w, run.fn, fns);
    if (all.n !== run.fn.n) w.grow++;
    run.fn = all; run.mask |= mask;
    for (let i = 0; i < nargs; i++) {
        all = union(w, w.runargs[run.args + i], arg(w, args, i));
        if (all.n !== w.runargs[run.args + i].n) w.grow++;
        w.runargs[run.args + i] = all;
    }
}

/** A run of function values whose body is not known here: recorded for the caller when they came from outside. */
function unknownRun(w: Walk, s: Site, orig: number, fns: ASet, args: number, nargs: number, mask: bigint, res: number, nres: number, limit: boolean): void {
    let here = false, held = false, said = false;
    const parent = w.in === IN_PARENT, pure = parent && (w.b.flags & BodyFlag.PURE) !== 0 && w.b.receiver >= 0;
    let all = EMPTY;
    const mark = w.tmp.n;
    exactClear(w);
    for (let i = 0; i < fns.n; i++) {
        const r = w.refs.at[fns.at + i];
        const kind = w.okind[root(w, objOf(r))], known = kind === K_INPUT || kind === K_GIVEN;
        const kept = (r & (CONST | DIRECT)) !== 0 || ofGlobal(w, objOf(r));
        if (known) w.tmp.push(r); else here = true;
        if (!kept && !known) held = true;
        if (pure && known) needAdd(w, NEED_CALLED, objOf(w.refs.at[w.init[w.b.receiver].at]), objOf(r), 0, 0, 0n);
        // a resume is no write of the instance for the `mut` rule (rules 2.11): only a call counts as its own run
        if (known && parent) indirectNeeds(w, NEED_INDIRECT_RUN, objOf(r), s.o?.kind !== Op.RESUME);
        else if (pure && !kept && writers(w.an, s.type))
            say(w, s.o!.line, s.o!.col, Rule.CONST_WRITE, `'${s.name}' may reach what parameter 'this' reaches: no proof that they are separate`);
        if (parent && (r & CONST) && !known && kind !== K_GLOBAL && !said && writers(w.an, s.type)) {
            say(w, s.o!.line, s.o!.col, Rule.CONST_WRITE, 'this function is read through const data, and a function value of its type writes what it captures');
            said = true;
        }
    }
    let later = seal(w, mark);
    const child = w.in === IN_CHILD;
    if (parent) retainedStores(w, later);
    if (pure) receiverHandoff(w, s.type, args, nargs, mask);
    shareRun(w, later, args, nargs, mask);
    w.quiet = !here && parent;
    w.unsure++;
    for (let i = 0; i < nargs; i++) {
        if (limit || flowSource(w, s, i)) all = union(w, all, passedAccess(w, s, args, i));
        if (!isMut(mask, i)) continue;
        write(w, s.o!, arg(w, args, i), viaOf(w, s, ROLE_ARGUMENT, i));
    }
    w.unsure--;
    w.quiet = false;
    if (s.resume) resumeAccess(w, s, args, nargs, mask);
    else handed(w, s, EMPTY, args, nargs);
    for (let i = 0; i < nargs; i++) if (isMut(mask, i)) givenBelow(w, s, arg(w, args, i), i);
    const from = union(w, dataGiven(w, s, EMPTY, args, nargs), fnsGiven(w, fns));
    const kept = union(w, all, bare(w, fns));
    namedReach(w, kept);
    for (let i = 0; i < nargs; i++)
        for (let k = 0; isMut(mask, i) && k < arg(w, args, i).n; k++) {
            const obj = objOf(w.refs.at[arg(w, args, i).at + k]);
            hold(w, obj, P_HELD, !here && !child && hasOutside(w, one(w, mk(obj, 0))) ? all : kept, possibleStore(w, s, i, all));
        }
    if (held) w.flags |= FACT_UNKNOWN;
    if (child && later.n) { here = true; later = EMPTY; }
    if (here || limit) transfer(w, all);
    else w.localFlow = union(w, w.localFlow, all);
    if (later.n) runRecord(w, s, orig, later, args, nargs, mask, nres, w.unsure > 0 ? 1 : 0);
    let results = EMPTY;
    for (let k = 0; k < nres; k++) {
        if (later.n) {
            const given = anObject(w, K_GIVEN, madeSite(s), orig, k);
            if (all.n) w.resultSources.set(given, union(w, w.resultSources.get(given) ?? EMPTY, all));
            if (limit) {
                hold(w, given, P_ANY, mayGive(w, s, EMPTY, args, nargs, k, limit, true), 0);
                gain(w, res, k, mayGive(w, s, EMPTY, args, nargs, k, limit, false));
            }
            gain(w, res, k, one(w, mk(given, 0)));
            paramMark(w, s, given, from, k);
            results = union(w, results, one(w, mk(given, 0)));
        }
        if (!here) continue;
        const obj = opaqueResult(w, s, orig, k, limit);
        hold(w, obj, P_HELD, kept, 0);
        paramMark(w, s, obj, from, k);
        results = union(w, results, one(w, mk(obj, 0)));
        hold(w, obj, P_ANY, mayGive(w, s, EMPTY, args, nargs, k, limit, true), 0);
        gain(w, res, k, mayGive(w, s, EMPTY, args, nargs, k, limit, false));
        gain(w, res, k, one(w, mk(obj, 0)));
    }
    if (limit || !freshResult(w, s)) heldResults(w, EMPTY, args, nargs, mask, results);
}

/** A resume of a made coroutine instance: it holds the arguments of every resume, and keeps what its body keeps across a `yield`. */
function resumeMade(w: Walk, s: Site, orig: number, r: number, args: number, nargs: number, mask: bigint, res: number, nres: number): void {
    const obj = objOf(r), all = room(w, nargs);
    swrite(w, s.o!, one(w, r), undefined);
    for (let k = 0; k < nargs; k++) {
        hold(w, obj, P_ARG + k, arg(w, args, k), 0);
        const e = edgeOf(w, obj, P_ARG + k);
        if (e >= 0) gain(w, all, k, w.eto[e]);
    }
    for (let k = 0; w.in === IN_OWNER && k < nargs; k++) shareInbound(w, sureOf(w, arg(w, args, k)));
    const fns = read(w, one(w, r), P_COROFN);
    // an instance made in a loop is another instance each round: what it keeps is not one object
    const kept: Site = { ...s, held: heldKey(obj), keyall: false, salt: 0, instances: s.instances || manyInstances(w, obj) };
    if (fns.n) runSet(w, kept, orig, fns, all, nargs, mask, res, nres);
    const mark = w.tmp.n;
    for (let i = 0; i < w.nobjs; i++) if (w.okind[i] === K_MADE && w.oa[i] === kept.held) w.tmp.push(mk(i, 0));
    hold(w, obj, P_KEPT, seal(w, mark), 0);
    w.sets.n = all;
}

/** A call of a value (`run_set`): each function value, coroutine instance or contract it may be. */
export function runSet(w: Walk, s: Site, orig: number, fns: ASet, args: number, nargs: number, mask: bigint, res: number, nres: number): void {
    const mark = w.tmp.n;
    let limit = false;
    const several = fns.n > 1 ? 1 : 0;
    w.maybe += several;
    for (let i = 0; i < fns.n; i++) {
        const r = w.refs.at[fns.at + i];
        const o = objOf(r), kind = w.okind[o], flags = w.oflags[o], fnBody = w.ofn[o];
        if (kind === K_MADE && (flags & F_CORO) && w.nested >= MAX_NESTED) {
            w.an.stats.nested++;
            w.tmp.push(r); limit = true;
            continue;
        }
        if (kind === K_MADE && (flags & F_CORO)) {
            const at = w.tmp.n - mark;
            resumeMade(w, s, orig, r, args, nargs, mask, res, nres);
            w.tmp.n = mark + at;
            continue;
        }
        if ((flags & F_NONE) || (kind === K_MADE && !(flags & (F_FN | F_BLOB)))) continue;
        if (kind !== K_MADE || !(flags & F_FN)) { w.tmp.push(r); continue; }
        if (fnBody >= 0) {
            if (apply(w, s, fnBody, EMPTY, args, nargs, r, true, res, nres) < 0) { w.tmp.push(r); limit = true; }
        } else declared(w, s, w.p.contracts[-2 - fnBody], EMPTY, args, nargs, res, nres);
    }
    const left = seal(w, mark);
    w.unsure += limit ? 1 : 0;
    if (left.n) unknownRun(w, s, orig, left, args, nargs, mask, res, nres, limit);
    w.unsure -= limit ? 1 : 0;
    w.maybe -= several;
}

export function runOp(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const nres = results(o);
    const a = argsOf(w, o), res = room(w, nres);
    const s = site(o, at, o.args + 1, 'this function', mask(w.b, o.ref), typeOf(w.b, o.a));
    handles(w, s, a.at, a.n, s.mut);
    runSet(w, s, origin(w, at), value(w, o.a), a.at, a.n, s.mut, res, nres);
    take(w, o, res, nres);
}

export function makeCoro(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const obj = made(w, at, origin(w, at), 0, F_CORO);
    hold(w, obj, P_COROFN, value(w, o.a), 0);
    if (o.res >= 0) w.val[o.res] = one(w, mk(obj, 0));
}

export function resume(w: Walk, at: number): void {
    const o = w.b.ops[at];
    const nres = results(o);
    const a = argsOf(w, o), res = room(w, nres), mark = w.tmp.n;
    const inst = value(w, o.a);
    const s = site(o, at, o.args + 1, 'this coroutine', mask(w.b, o.ref), typeOf(w.b, o.a));
    s.resume = true;
    handles(w, s, a.at, a.n, s.mut);
    for (let i = 0; i < inst.n; i++) {
        const r = w.refs.at[inst.at + i];
        const obj = objOf(r), at2 = w.tmp.n - mark;
        if (w.okind[obj] !== K_MADE || !(w.oflags[obj] & F_CORO)) { swrite(w, o, one(w, r), undefined); w.tmp.push(r); continue; }
        resumeMade(w, s, origin(w, at), r, a.at, a.n, s.mut, res, nres);
        w.tmp.n = mark + at2;
    }
    const left = seal(w, mark);
    if (left.n) unknownRun(w, s, origin(w, at), left, a.at, a.n, s.mut, res, nres, false);
    take(w, o, res, nres);
}

/** The mask of `mut` parameters a RUN or RESUME names. */
export function mask(b: Body, ref: number): bigint { return ref < b.masks.length ? b.masks[ref] : 0n; }

/**
 * A set of the facts as the caller's objects, each certain (`SURE`) when its node maps to one
 * object: where the node was certain (mode 1) or always (mode 2); mode 0 does not ask for one object.
 */
export function mapSure(w: Walk, map: number, s: ASet, mode: number): ASet {
    const an = w.an;
    const mark = w.tmp.n;
    for (let i = 0; i < s.n; i++) {
        const r = an.frefs.at[s.at + i];
        const v = w.sets.at[map + objOf(r)];
        let isOne = v.n > 0 && (mode === 2 || (r & SURE) !== 0);
        for (let k = 1; isOne && k < v.n; k++) isOne = objOf(w.refs.at[v.at + k]) === objOf(w.refs.at[v.at]);
        if (isOne && mode && !oneObject(w, objOf(w.refs.at[v.at]))) isOne = false;
        w.tmp.room(v.n);
        for (let k = 0; k < v.n; k++) w.tmp.at[w.tmp.n++] = mk(objOf(w.refs.at[v.at + k]), isOne ? SURE : 0);
    }
    return seal(w, mark);
}
