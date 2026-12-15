/**
 * The checks of WRITE, STORE, the needs of a pure method and PUBLISH, port of the compiler's
 * `tc_an_checks.c`.
 */

import { mutBit, BodyFlag, ContractKind, Op, OpFlag, Part, SlotFlag, SlotKind, Target, type Body, type Operation } from '../form.js';
import { posOf } from '../lower.js';
import {
    CONST, DIRECT, E_ADD, E_CHANGED, E_OPEN, E_SURE, EMPTY, F_BLOB, F_COPY, F_CORO, F_FN, F_NONE, FACT_STRICT, FACT_UNKNOWN, IN_OWNER, IN_PARENT,
    K_GIVEN, K_GLOBAL, K_INPUT, K_MADE, K_PART, K_REST, K_UNKNOWN, KEPT, LOOSE, MARKS, OP_LOOP, MAX_NESTED, NEED_RETAINED, NEED_INDIRECT, NEED_INDIRECT_RUN, NEED_SHARED_WRITE,
    OP_SURE, P_ANY, P_CAPTURE, P_ELEMENT, P_FIELD, ROLE_ARGUMENT, ROLE_OTHER, ROLE_RECEIVER, Rule, SURE, mk, objOf,
    type ASet, type Need, type Via, P_PAYLOAD, P_ARG, F_HANDLE, FACT_READY, P_RESULT, P_OWNED, SITE_CAPTURE
} from './data.js';
import {
    EMPTY_REF, edgeOf, fromParam, hold, marked, ofGlobal, one, oneObject, placed, reach, reachSure, reachSureData, root, seal, slotProtected, sureOf, union, without, type Walk, exactSet, none, made, reachStored, reachFrom
} from './state.js';
import { effectsOf } from './effects.js';
import { factHolds, factNode } from './facts.js';
import { ready } from './run.js';
import { copyFails, say } from './report.js';
import { shareNeed, shareWrite } from './share.js';
import { value } from './walk.js';

function place(via: Via | undefined, o: Operation): Operation { return via && via.at ? via.at : o; }

function sayPure(w: Walk, m: Body): void {
    if (m.flags & BodyFlag.ANSWERS) {
        const at = m.owner ? posOf(m.owner) : { line: m.line, col: m.col };
        say(w, at.line, at.col, Rule.TYPE_MISMATCH, `method '${m.mname}' has a read-only receiver in the interface, but the implementation writes its receiver`);
    } else say(w, m.line, m.col, Rule.CONST_WRITE, `'${m.mname}' writes its receiver and needs 'mut fn'`);
}

export function sayGiven(w: Walk, o: Operation, slot: number, via: Via | undefined): void {
    const at = via?.line ? via : place(via, o);
    if (slot < 0) {
        say(w, at.line, at.col, Rule.CONST_WRITE, "this write may change what a parameter that is not marked 'mut' gave: the analysis does not know where the written value comes from");
        return;
    }
    const pure = { body: -1 };
    slotProtected(w.p, w.body, slot - 1, pure);
    if (pure.body >= 0) { sayPure(w, w.p.bodies[pure.body]); return; }
    const name = w.b.slots[slot - 1].name;
    const action = via ? `'${via.name}' may write` : 'this write may change';
    say(w, at.line, at.col, Rule.CONST_WRITE, `${action} what parameter '${name}' gave: '${name}' is not marked 'mut'`);
}

function sayDirect(w: Walk, o: Operation, obj: number, kept: boolean, via: Via | undefined): void {
    const top = root(w, obj);
    const s = w.okind[top] === K_INPUT ? w.b.slots[w.oa[top]] : undefined;
    const pure = { body: -1 };
    if (s) slotProtected(w.p, w.body, w.oa[top], pure);
    const at = place(via, o);
    if (pure.body >= 0) sayPure(w, w.p.bodies[pure.body]);
    else if (!s) say(w, at.line, at.col, Rule.CONST_WRITE, 'this write changes what a parameter that is not marked \'mut\' gave to this body');
    else if (via && via.line) say(w, via.line, via.col, Rule.CONST_WRITE, `cannot write through parameter '${s.name}': it is not marked 'mut'`);
    else if (kept)
        say(w, at.line, at.col, Rule.CONST_WRITE,
            `this write lands on what parameter '${s.name}' gave, held by an object that holds nothing else: '${s.name}' is not marked 'mut'`);
    else if (via) say(w, at.line, at.col, Rule.CONST_WRITE, `'${via.name}' may write what parameter '${s.name}' reaches: it is not marked 'mut'`);
    else say(w, o.line, o.col, Rule.CONST_WRITE, `cannot write through parameter '${s.name}': it is not marked 'mut'`);
}

function sayConst(w: Walk, o: Operation, via: Via | undefined): void {
    let at = place(via, o);
    if (via && via.typed) return;
    if (!via) {
        copyFails(w);
        say(w, o.line, o.col, Rule.CONST_WRITE, 'cannot write through a const reference');
    }
    else if (via.role === ROLE_RECEIVER) say(w, at.line, at.col, Rule.CONST_WRITE, `'${via.name}' writes its receiver, and it may be const`);
    else if (via.role === ROLE_ARGUMENT) {
        if (via.arg) at = via.arg;
        say(w, at.line, at.col, Rule.CONST_WRITE, `'${via.name}' writes this argument, and it may be const`);
    } else say(w, at.line, at.col, Rule.CONST_WRITE, 'this function, read through const data, writes what it captures');
}

export function needAdd(w: Walk, kind: number, p: number, wr: number, args: number, nargs: number, mask: bigint): void {
    let at = -1;
    for (let i = 0; i < w.needs.length && at < 0; i++) {
        const n = w.needs[i];
        if (n.kind === kind && n.p === p && n.w === wr && n.nargs === nargs) at = i;
    }
    if (at < 0) {
        const n: Need = { kind, p, w: wr, args: w.needargs.length, nargs, mask };
        for (let i = 0; i < nargs; i++) w.needargs.push(EMPTY);
        w.needs.push(n);
        at = w.needs.length - 1;
        w.grow++;
    }
    const need = w.needs[at];
    if ((need.mask | mask) !== need.mask) { need.mask |= mask; w.grow++; }
    for (let i = 0; i < nargs; i++) {
        const k = need.args + i;
        const all = union(w, w.needargs[k], marked(w, w.sets.at[args + i], 0, MARKS));
        if (all.n !== w.needargs[k].n) w.grow++;
        w.needargs[k] = all;
    }
}

/**
 * Spec 3.7, indirect writes: the body writes the outside object `obj`, or runs the function value
 * `obj` it was given, while it promises not to write through each parameter without `mut`
 * (`an_indirect_needs`). A caller that binds such a parameter to what the write reaches gets the
 * warning (`indirectCheck`).
 */
export function indirectNeeds(w: Walk, kind: number, obj: number, own: boolean): void {
    const b = w.b, top = root(w, obj);
    if (w.in !== IN_PARENT || w.okind[top] === K_GLOBAL || w.okind[obj] === K_MADE || w.okind[obj] === K_UNKNOWN) return;
    // an element of a collection: which one is written is not established (spec 3.7)
    for (let x = obj; w.okind[x] === K_PART || w.okind[x] === K_REST; x = w.oa[x])
        if (w.okind[x] === K_REST || w.ob[x] === P_ELEMENT || w.ob[x] === P_ANY) return;
    for (let s = 0; s < b.slots.length; s++) {
        if ((b.slots[s].kind !== SlotKind.PARAM && b.slots[s].kind !== SlotKind.CAPTURE && b.slots[s].kind !== SlotKind.RECEIVER) || !w.init[s].n || !slotProtected(w.p, w.body, s)) continue;
        const p = objOf(w.refs.at[w.init[s].at]);
        // `own`: a run of the protected function value itself, whose body may write what it captured
        if ((p !== top || own) && w.okind[p] === K_INPUT)
            needAdd(w, kind, p, obj, 0, 0, kind === NEED_INDIRECT && w.okind[top] === K_GIVEN ? 1n : 0n);
    }
}

/**
 * A certain write, not through the parameter's own name, that lands on what a parameter without
 * `mut` gave: storage the body filled holds it (spec 3.7, established overlap). A value read back
 * from storage that holds nothing else (`KEPT`) is not counted: the mark does not tell a field's
 * one value from an element of a collection.
 */
function indirectHere(w: Walk, o: Operation, r: number, via: Via | undefined): void {
    const top = root(w, objOf(r));
    if ((r & (DIRECT | CONST | KEPT | LOOSE)) || w.okind[top] !== K_INPUT) return;
    const s = w.b.slots[w.oa[top]];
    if (s.kind !== SlotKind.PARAM || !slotProtected(w.p, w.body, w.oa[top])) return;
    const at = place(via, o);
    say(w, at.line, at.col, Rule.INDIRECT_WRITE,
        `this write changes what parameter '${s.name}' gave, through storage this body filled: '${s.name}' is not marked 'mut'`);
}

/** A call of an interface method: what it does is not known (spec 3.7), even where one class answers it. */
function throughInterface(w: Walk, via: Via | undefined): boolean {
    const o = via?.at;
    return !!o && o.kind === Op.CALL && o.part === Target.DECLARED && w.p.contracts[o.ref].kind === ContractKind.INTERFACE;
}

/** The value `v` was read out of a collection, through copies and `!`. */
function elementValue(w: Walk, v: number): boolean {
    const ops = w.b.ops;
    while (v >= 0 && w.def[v] >= 0 && (ops[w.def[v]].kind === Op.COPY || (ops[w.def[v]].kind === Op.READ && ops[w.def[v]].part === Part.UNWRAPPED))) v = ops[w.def[v]].a;
    return v >= 0 && w.def[v] >= 0 && ops[w.def[v]].kind === Op.READ && ops[w.def[v]].part === Part.ELEMENT;
}

/** A run of a function value read out of a collection: which function runs is not established. */
function runOfElement(w: Walk, via: Via | undefined): boolean {
    const o = via?.at;
    return !!o && o.kind === Op.RUN && w.b.ops.includes(o) && elementValue(w, o.a);
}

/** `obj` came out of a collection at this call: an argument read as an element holds it. */
function fromElement(w: Walk, call: Operation | undefined, obj: number): boolean {
    if (!call || (call.kind !== Op.CALL && call.kind !== Op.RUN) || !w.b.ops.includes(call)) return false;
    const pool = w.b.pool;
    for (let i = -1; i < pool[call.args]; i++) {
        const v = i < 0 ? call.a : pool[call.args + 1 + i];
        if (!elementValue(w, v)) continue;
        const got = value(w, v);
        for (let k = 0; k < got.n; k++) if (objOf(w.refs.at[got.at + k]) === obj) return true;
    }
    return false;
}

function pureWrite(w: Walk, o: Operation, obj: number, via: Via | undefined): boolean {
    const b = w.b;
    const kind = w.okind[obj], flags = w.oflags[obj];
    const receiver = objOf(w.refs.at[w.init[b.receiver].at]), top = root(w, obj);
    const at = place(via, o);
    let open = kind === K_UNKNOWN || kind === K_GIVEN, reaches = top === receiver;
    if ((flags & F_BLOB) && kind === K_MADE) {
        const all = reach(w, one(w, mk(obj, 0)));
        for (let i = 0; i < all.n && !reaches; i++) reaches = open = root(w, objOf(w.refs.at[all.at + i])) === receiver;
    }
    if (reaches) sayPure(w, b);
    if (open) say(w, at.line, at.col, Rule.CONST_WRITE, 'this write may reach what parameter \'this\' reaches: no proof that they are separate');
    return reaches || open;
}

function constElsewhere(w: Walk, v: ASet): void {
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i];
        if (!(r & CONST) && !ofGlobal(w, objOf(r))) continue;
        say(w, w.inAt!.line, w.inAt!.col, Rule.CONST_WRITE,
            w.in === IN_OWNER ? 'this \'when\' body runs in the owner and writes a const value: a global, or a value the owner got as const'
                : 'this spawned function writes a const value: a global, or a value it got as const');
        return;
    }
}

/** The written value without the made function values: a write never changes a function value in place. */
export function written(w: Walk, v: ASet): ASet {
    const mark = w.tmp.n;
    for (let i = 0; i < v.n; i++) {
        const o = objOf(w.refs.at[v.at + i]);
        if (w.okind[o] !== K_MADE || !(w.oflags[o] & F_FN)) w.tmp.push(w.refs.at[v.at + i]);
    }
    if (w.tmp.n - mark === v.n) { w.tmp.n = mark; return v; }
    return seal(w, mark);
}

function changed(w: Walk, v: ASet): void {
    for (let i = 0; i < v.n; i++) {
        const obj = objOf(w.refs.at[v.at + i]);
        const e = edgeOf(w, obj, P_ELEMENT);
        if (e >= 0 && !(w.eflags[e] & E_CHANGED)) { w.eflags[e] = (w.eflags[e] & ~E_SURE) | E_CHANGED; w.grow++; }
        else if (e < 0 && w.okind[obj] !== K_MADE && !(w.oflags[obj] & F_BLOB)) hold(w, obj, P_ELEMENT, EMPTY, E_CHANGED);
    }
}

const REFUSED = mk(0, MARKS);

/** Follow exposed data, stopping at const fields and querying getters instead of treating
 * the whole capture environment as writable. A retained getter may read a later store. */
function exposesReceiver(w: Walk, values: ASet | undefined, type: number, writable: boolean, seen: Set<string>, depth = 0): boolean {
    if (!values?.n) return false;
    const t = w.p.types[type];
    const receiver = objOf(w.refs.at[w.init[w.b.receiver].at]);
    if (depth >= MAX_NESTED) {
        const all = reach(w, values);
        for (let i = 0; i < all.n; i++) {
            const r = w.refs.at[all.at + i];
            if (!(r & CONST) && root(w, objOf(r)) === receiver) return true;
        }
        return false;
    }
    for (let i = 0; i < values.n; i++) {
        const r = w.refs.at[values.at + i], obj = objOf(r);
        if (r & CONST) continue;
        if (writable && root(w, obj) === receiver) return true;
        const key = `${obj}:${type}:${writable}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if ((w.oflags[obj] & F_FN) && w.ofn[obj] >= 0) {
            const q = w.qruns.length, a = w.qargs.length, result: ASet[] = [];
            const effects = effectsOf(w, r, 0, 0, 0n, result);
            const output = t?.components?.[t.nparams];
            let hit = !(w.p.bodies[w.ofn[obj]].rconst & 1) && !output?.readonly &&
                exposesReceiver(w, result[0], output?.type ?? -1, true, seen, depth + 1);
            for (let j = q; !hit && j < q + effects.qn; j++) {
                const run = w.qruns[j];
                for (let k = 0; !hit && k < run.nargs; k++) {
                    const arg = w.p.types[run.type]?.components?.[k];
                    hit = !arg?.readonly && exposesReceiver(w, w.qargs[run.args + k], arg?.type ?? -1, true, seen, depth + 1);
                }
            }
            w.qruns.length = q;
            w.qargs.length = a;
            if (hit) return true;
            continue;
        }
        for (let k = w.efirst[obj]; k; k = w.enext[k - 1]) {
            const part = w.epart[k - 1];
            if (part !== P_ELEMENT && part < P_FIELD && !(part >= P_PAYLOAD && part < P_ARG)) continue;
            const index = part >= P_FIELD ? t?.fields?.indexOf(w.an.nameList[part - P_FIELD]) : 0;
            const field = t?.components?.[index ?? -1];
            if (!field?.readonly && exposesReceiver(w, w.eto[k - 1], field?.type ?? -1, writable, seen, depth + 1)) return true;
        }
    }
    return false;
}

// The first bit records direct access to a protected receiver, the second marks
// an opaque method boundary, and the third records protected data stored before it.
const RECEIVER_GRANT = 1n, METHOD_GRANT = 2n, PROTECTED_STORE = 4n;

/** Opaque methods can reach prior writable grants through their receiver. Capture
 * the state before this call, so stores made later cannot become visible here. */
export function retainedMethod(w: Walk, receivers: ASet): void {
    if (!receivers.n || !w.someParam || !w.writableEdges.length) return;
    let budget = 8192;
    for (const i of w.writableEdges) {
        const d = w.eobj[i], part = w.epart[i], data = w.eto[i];
        if (!(w.eflags[i] & E_OPEN) || !data.n || (part < P_FIELD && part !== P_ELEMENT)) continue;
        const exposed = reachFrom(w, data);
        let protectedStore = false;
        for (let j = 0; j < exposed.n; j++) {
            const r = w.refs.at[exposed.at + j];
            if (!(r & CONST) && fromParam(w, objOf(r))) { protectedStore = true; break; }
        }
        if (!protectedStore) continue;
        for (let j = 0; j < receivers.n; j++) {
            const h = objOf(w.refs.at[receivers.at + j]);
            if (h === d || w.okind[h] !== K_INPUT) continue;
            const objects = reachFrom(w, one(w, mk(h, 0)));
            for (let k = 0; k < objects.n; k++) {
                if (!budget--) { w.flags |= FACT_STRICT; return; }
                const r = w.refs.at[objects.at + k], holder = objOf(r);
                if (r & CONST || w.okind[holder] !== K_INPUT || holder === d) continue;
                const args = w.sets.room(2);
                w.sets.at[args] = data;
                w.sets.at[args + 1] = one(w, mk(h, 0));
                needAdd(w, NEED_RETAINED, holder, d, args, 2, METHOD_GRANT | PROTECTED_STORE);
                w.sets.n = args;
            }
        }
    }
}

/** A wrapper given to unknown code may also be the destination of a store. Snapshot
 * stores at the next unknown call, before later stores can affect this obligation. */
export function retainedStores(w: Walk, guard: ASet): void {
    if (w.nested || !w.runs.length || !w.nedges || !guard.n) return;
    const stores = new Map<number, ASet>();
    for (let k = 0; k < w.nedges; k++) {
        const dest = w.eobj[k];
        if (w.okind[dest] !== K_INPUT || !(w.eflags[k] & E_OPEN) || w.epart[k] < P_FIELD || !w.eto[k].n) continue;
        stores.set(dest, union(w, stores.get(dest) ?? EMPTY, w.eto[k]));
    }
    if (!stores.size) return;
    const seen = new Set<number>();
    let budget = 8192; // alias_search budget in tc_an_calls.c
    for (const run of w.runs) {
        for (let i = 0; i < run.nargs; i++) {
            if (w.p.types[run.type]?.components?.[i]?.readonly) continue;
            const holders = w.runargs[run.args + i];
            for (let j = 0; j < holders.n; j++) {
                const r = w.refs.at[holders.at + j], holder = objOf(r);
                if ((r & CONST) || w.okind[holder] !== K_INPUT || seen.has(holder)) continue;
                seen.add(holder);
                for (const [dest, contents] of stores) {
                    if (!budget--) {
                        say(w, w.b.line, w.b.col, Rule.CONST_WRITE, `cannot establish separation for '${w.b.name}': alias analysis limit reached`);
                        return;
                    }
                    const args = w.sets.room(2);
                    w.sets.at[args] = contents;
                    w.sets.at[args + 1] = guard;
                    const pure = w.b.receiver >= 0 && (w.b.flags & BodyFlag.PURE);
                    const receiver = pure && exposesReceiver(w, contents, -1, true, new Set());
                    needAdd(w, NEED_RETAINED, holder, dest, args, 2, receiver ? RECEIVER_GRANT : 0n);
                    w.sets.n = args;
                }
            }
        }
    }
}

/** At a call the stored value can become a protected receiver field, or the two
 * wrappers can become one object. Keep the condition while both are caller inputs. */
function retainedCheck(w: Walk, via: Via, need: Need, holders: ASet, destinations: ASet, args: number): void {
    const data = w.sets.at[args], later = w.sets.at[args + 1];
    let opaque = false;
    for (let i = 0; i < later.n; i++) {
        const obj = objOf(w.refs.at[later.at + i]);
        if (w.okind[obj] !== K_MADE || w.ofn[obj] < 0) opaque = true;
    }
    if (!opaque) return;
    const receiver = w.b.receiver >= 0 && (w.b.flags & BodyFlag.PURE) && exposesReceiver(w, data, -1, true, new Set());
    for (let i = 0; i < holders.n; i++) {
        const h = objOf(w.refs.at[holders.at + i]);
        for (let j = 0; j < destinations.n; j++) {
            const d = objOf(w.refs.at[destinations.at + j]);
            const direct = h === d && (receiver || need.mask);
            const indirect = (need.mask & METHOD_GRANT) && within(w, reachFrom(w, one(w, mk(h, 0))), d);
            if (direct || indirect) {
                say(w, via.at!.line, via.at!.col, Rule.CONST_WRITE, direct && need.mask
                    ? `'${via.name}' may write data of an unmarked parameter when these arguments alias`
                    : `cannot establish separation in '${via.name}' between retained access and stored parameter data`);
                return;
            }
            if (w.okind[h] === K_INPUT && w.okind[d] === K_INPUT)
                needAdd(w, NEED_RETAINED, h, d, args, 2, receiver ? RECEIVER_GRANT : need.mask);
        }
    }
}

/** An opaque callback can use mutable data now and previously handed-off data on a later run. */
export function receiverHandoff(w: Walk, type: number, args: number, count: number, mask: bigint): void {
    if (!w.report || w.b.receiver < 0 || !(w.b.flags & BodyFlag.PURE)) return;
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
        const part = w.p.types[type]?.components?.[i];
        if (!part?.readonly && exposesReceiver(w, w.sets.at[args + i], part?.type ?? -1, !!(mask & mutBit(i)), seen)) {
            sayPure(w, w.b);
            return;
        }
    }
    for (const run of w.runs) {
        for (let i = 0; i < run.nargs; i++) {
            const part = w.p.types[run.type]?.components?.[i];
            if (part?.flows && !part.readonly && exposesReceiver(w, w.runargs[run.args + i], part?.type ?? -1, true, seen)) {
                sayPure(w, w.b);
                return;
            }
        }
    }
}

/** A writable callback result is independent unless the actual callback returns captured data. */
function captured(w: Walk, obj: number, held?: Set<number>): boolean {
    for (;;) {
        const kind = w.okind[obj];
        if (held?.has(obj)) return true;
        if (!held && kind === K_INPUT) return w.b.slots[w.oa[obj]].kind === SlotKind.CAPTURE;
        if (kind !== K_PART && kind !== K_REST) return false;
        if (kind === K_PART && (w.ob[obj] === P_OWNED || w.ob[obj] === P_RESULT)) return false;
        obj = w.oa[obj];
    }
}

export function closureCheck(w: Walk, o: Operation, obj: number): void {
    const body = w.ofn[obj];
    if (!w.report || !(w.oflags[obj] & F_FN) || body < 0) return;
    const b = w.p.bodies[body], f = w.an.facts[body];
    if ((b.flags & BodyFlag.BUILDER) || !f.nruns || !(f.flags & FACT_READY)) return;
    const reach = reachStored(w, one(w, mk(obj, 0))), held = new Set<number>();
    for (let i = 0; i < reach.n; i++) {
        const id = objOf(w.refs.at[reach.at + i]);
        if (!(w.oflags[id] & (F_FN | F_CORO))) held.add(id);
    }
    if (!held.size) return;
    const args = w.sets.room(b.params.length), qmark = w.qruns.length, amark = w.qargs.length;
    let mask = 0n, n = 0;
    for (const slot of b.slots) {
        if (slot.kind !== SlotKind.PARAM) continue;
        const own = made(w, SITE_CAPTURE, obj, n, F_BLOB);
        w.sets.at[args + n] = one(w, mk(own, 0));
        if (slot.flags & SlotFlag.MUT) mask |= mutBit(n);
        n++;
    }
    const e = effectsOf(w, mk(obj, 0), args, n, mask, undefined, false, 0, 'captures');
    for (let i = 0; !e.limited && i < e.writes.n; i++) {
        const written = objOf(w.refs.at[e.writes.at + i]);
        if (w.okind[written] === K_UNKNOWN || (w.oflags[written] & (F_FN | F_CORO))) continue;
        if (captured(w, written, held)) {
            say(w, o.line, o.col, Rule.CONST_WRITE, 'this closure writes an object reached through a captured callback');
            break;
        }
    }
    w.qruns.length = qmark; w.qargs.length = amark; w.sets.n = args;
}

/** WRITE (rule 2.4): the shared checks, then the direct, the const and the pure check. */
export function write(w: Walk, o: Operation, v: ASet, via: Via | undefined): void {
    v = written(w, v);
    shareWrite(w, o, v, via);
    if (!w.pushing) changed(w, v);
    if (w.in !== IN_PARENT) { constElsewhere(w, v); return; }
    const mark = w.tmp.n;
    let direct = 0, given = 0, fixed = false, capture = false, said = false, kept = true;
    const sure = !w.unsure && v.n === 1 ? SURE : 0;
    const pure = (w.b.flags & BodyFlag.PURE) !== 0 && w.b.receiver >= 0, coro = (w.b.flags & BodyFlag.CORO) !== 0;
    for (let i = 0; i < v.n; i++) {
        const r = w.refs.at[v.at + i];
        const obj = objOf(r), top = root(w, obj);
        capture ||= captured(w, obj);
        if ((r & DIRECT) && (!direct || (kept && !(r & KEPT)))) { direct = obj + 1; kept = (r & KEPT) !== 0; }
        else if (!direct && !given) given = fromParam(w, obj);
        if (r & CONST) fixed = true;
        if (w.okind[obj] === K_UNKNOWN) w.flags |= FACT_UNKNOWN;
        const stored = (r & LOOSE) || (r & (KEPT | DIRECT)) === KEPT ? LOOSE : 0;
        const global = w.okind[top] === K_GLOBAL;
        if (!via && w.okind[top] === K_INPUT && w.b.slots[w.oa[top]].kind === SlotKind.CAPTURE) {
            const at = 2 * (w.an.opbase[w.body] + w.b.ops.length + w.oa[top]);
            if (!w.an.wrote[at]) { w.an.wrote[at] = o.line; w.an.wrote[at + 1] = o.col; }
        }
        if ((w.okind[obj] !== K_MADE || (coro && !(w.oflags[obj] & F_NONE))) && !global && !(r & (CONST | DIRECT)))
            w.tmp.push(mk(obj, stored | sure));
        else if (pure && (w.oflags[obj] & F_BLOB) && !(r & (CONST | DIRECT))) w.tmp.push(mk(obj, 0));
    }
    if (direct) { sayDirect(w, o, direct - 1, kept, via); said = true; }
    else if (given) { sayGiven(w, o, given, via); said = true; }
    else if (fixed) { sayConst(w, o, via); said = true; }
    else if (sure && !w.vague && !throughInterface(w, via) && !runOfElement(w, via)) indirectHere(w, o, w.refs.at[v.at], via);
    for (let i = mark; pure && !said && i < w.tmp.n; i++)
        if (pureWrite(w, o, objOf(w.tmp.at[i]), via)) w.tmp.at[i] = REFUSED;
    if (capture && !said) {
        const at = place(via, o);
        say(w, at.line, at.col, Rule.CONST_WRITE, 'a closure cannot write an object it captured');
    }
    if (said) w.tmp.n = mark;
    let k = mark;
    for (let i = mark; i < w.tmp.n; i++)
        if (w.tmp.at[i] !== REFUSED && (coro || w.okind[objOf(w.tmp.at[i])] !== K_MADE)) w.tmp.at[k++] = w.tmp.at[i];
    w.tmp.n = k;
    const got = seal(w, mark);
    if (w.quiet) return;
    for (let i = 0; i < got.n && !w.vague && !throughInterface(w, via) && !runOfElement(w, via); i++)
        if ((w.refs.at[got.at + i] & SURE) && !(w.refs.at[got.at + i] & LOOSE)) indirectNeeds(w, NEED_INDIRECT, objOf(w.refs.at[got.at + i]), false);
    const all = union(w, w.writes, got);
    if (all.n !== w.writes.n) w.grow++;
    w.writes = all;
}

/** A const value that goes into a place that allows writes (`TCE30004`). */
export function escape(w: Walk, v: ASet, via: Via | undefined, at: Operation): void {
    if (via && via.typed) return;
    for (let i = 0; i < v.n; i++) {
        if (!(w.refs.at[v.at + i] & CONST)) continue;
        if (via && via.role === ROLE_OTHER) say(w, at.line, at.col, Rule.CONST_ESCAPE, `'${via.name}' keeps a const value in a slot that is not const`);
        else if (via) say(w, at.line, at.col, Rule.CONST_ESCAPE, `'${via.name}' keeps this argument in a slot that is not const, and the argument is const`);
        else {
            copyFails(w);
            say(w, at.line, at.col, Rule.CONST_ESCAPE, 'this value may be const: it cannot go into a place that allows writes');
        }
        return;
    }
}

/** STORE (rule 2.5): a write of the target, the escape check, the new edge. */
export function store(w: Walk, at: number, target: ASet, p: number, v: ASet): void {
    const o = w.b.ops[at];
    const open = !(o.flags & OpFlag.CONST);
    let sure = (w.opf[at] & OP_SURE) && sureOf(w, target).n && sureOf(w, v).n ? E_SURE : 0;
    w.pushing = (o.flags & OpFlag.PUSH) !== 0;
    write(w, o, target, undefined);
    w.pushing = false;
    if (o.flags & OpFlag.PUSH) sure |= E_ADD;
    if (open && o.b >= 0) escape(w, v, undefined, w.b.ops[w.def[o.b]]);
    if (open) v = without(w, v, CONST);
    for (let i = 0; i < target.n; i++) {
        const obj = objOf(w.refs.at[target.at + i]);
        hold(w, obj, p, w.oflags[obj] & F_COPY ? placed(w, v) : v, (open ? E_OPEN : 0) | sure);
        if (!v.n && (o.flags & OpFlag.OBJECT) && (p >= P_FIELD || (p >= P_PAYLOAD && p < P_ARG))) none(w, obj, p);
    }
    exactStore(w, o, target, p, v);
}

/**
 * A store of one object into one field of one object (`exact_store`): from here on, on this path,
 * the field holds exactly that object. An object of a loop stands for every round, and a copy the
 * language made, a handle, a function value and an object of unknown content have parts that are
 * not told apart.
 */
function exactStore(w: Walk, o: Operation, target: ASet, p: number, v: ASet): void {
    if ((o.flags & OpFlag.PUSH) || target.n !== 1 || v.n > 1 || (!v.n && !(o.flags & OpFlag.OBJECT))) return;
    exactPut(w, w.refs.at[target.at], p, v.n ? w.refs.at[v.at] : EMPTY_REF);
}

/** What one call at one place gave back is one value, as an object made at one place is one object (`one_value`). */
function oneValue(w: Walk, obj: number): boolean {
    const a = w.oa[obj];
    if (w.okind[obj] === K_GIVEN) return a >= 0 && a < w.b.ops.length && !(w.opf[a] & OP_LOOP);
    return oneObject(w, obj) && !madeInLoop(w, obj);
}

/** One reference into one part of one object: the entry of the exact map, where it may have one (`an_exact_put`). */
export function exactPut(w: Walk, t: number, p: number, x: number): void {
    const holder = objOf(t);
    if (!(p >= P_FIELD || (p >= P_PAYLOAD && p < P_ARG)) || w.cur[w.b.slots.length].n) return;
    if ((t & (DIRECT | KEPT | LOOSE)) || (x !== EMPTY_REF && (x & (KEPT | LOOSE)))) return;
    // a part of an outside object (`a.g`) names what the part held on entry, and a store through
    // another name of `a` changes what `a.g` is: it is no holder and no value of an entry
    if ((w.okind[holder] !== K_MADE && w.okind[holder] !== K_INPUT) || !oneObject(w, holder) || madeInLoop(w, holder) ||
        (w.oflags[holder] & (F_COPY | F_HANDLE | F_FN | F_CORO))) return;
    if (x !== EMPTY_REF && (w.okind[objOf(x)] === K_PART || !oneValue(w, objOf(x)))) return;
    exactSet(w, holder, p, x === EMPTY_REF ? x : (x & ~DIRECT) >>> 0);
}

function within(w: Walk, all: ASet, obj: number): boolean {
    for (;;) {
        for (let k = 0; k < all.n; k++) {
            const r = objOf(w.refs.at[all.at + k]);
            if (r === obj || (w.okind[obj] === K_REST && w.okind[r] === K_REST && w.oa[r] === w.oa[obj] && w.ob[r] === P_ANY)) return true;
        }
        if (w.okind[obj] !== K_PART && w.okind[obj] !== K_REST) return false;
        obj = w.oa[obj];
    }
}

function needOn(w: Walk, kind: number, all: ASet, obj: number): void {
    for (let k = 0; k < all.n; k++) {
        const q = objOf(w.refs.at[all.at + k]);
        const qk = w.okind[q];
        if (qk === K_INPUT || qk === K_PART || (qk === K_REST && !(w.oflags[q] & F_BLOB))) needAdd(w, kind, q, obj, 0, 0, 0n);
    }
}

/**
 * An object made at a place inside a loop, or by a callee whose place is not this body's
 * (`made_in_loop`): the object of this round and the one of an earlier round have one id, so two
 * values that name it are not established to be one object (`head = new Node(i, head)`).
 */
function madeInLoop(w: Walk, obj: number): boolean {
    const a = w.oa[obj];
    return w.okind[obj] === K_MADE && (a < 0 || a >= w.b.ops.length || (w.opf[a] & OP_LOOP) !== 0);
}

/** An outside object of this body, as a need names one. */
function outside(w: Walk, obj: number): boolean {
    const k = w.okind[obj];
    return (k === K_INPUT || k === K_PART || k === K_REST) && w.okind[root(w, obj)] === K_INPUT;
}

/**
 * The indirect needs at a call (`indirect_check`): a warning only where the overlap is established
 * (one object on each side, the written one certainly in what the protected one reaches); between
 * two outside objects of this body the need is this body's; nothing otherwise.
 */
function indirectCheck(w: Walk, via: Via, kind: number, p: ASet, wr: ASet, given: bigint): void {
    // a run found inside a callee's facts with an argument that came from a call made there, or out
    // of a collection, establishes nothing: which object it is was not kept
    if (w.vague || throughInterface(w, via) || runOfElement(w, via)) return;
    const ps = sureOf(w, p);
    if (!ps.n) return;
    const pobj = objOf(w.refs.at[ps.at]);
    // through the captures of a function value only when the callee runs it: storing one runs nothing
    const all = w.ran && !given ? reachSure(w, ps) : reachSureData(w, ps);
    if (kind === NEED_INDIRECT) {
        const ws = sureOf(w, wr);
        if (!ws.n) return;
        const obj = objOf(w.refs.at[ws.at]);
        // an object of a loop reached through storage may be the one of an earlier round; the written
        // and the protected value themselves are of this round (`roundBegin`)
        // an object a coroutine keeps, or one whose place is not this body's, has one id for every time it is made
        const placed = w.okind[obj] === K_MADE && w.oa[obj] >= 0 && w.oa[obj] < w.b.ops.length;
        if (fromElement(w, via.at, obj) || (madeInLoop(w, obj) && !(obj === pobj && placed))) return;
        if (within(w, all, obj))
            say(w, via.at!.line, via.at!.col, Rule.INDIRECT_WRITE,
                `'${via.name}' writes, through one argument, what another argument reaches, and that parameter is not marked 'mut'`);
        else if (outside(w, pobj) && outside(w, obj)) needAdd(w, kind, pobj, obj, 0, 0, given);
        return;
    }
    for (let i = 0; i < wr.n; i++) {
        const r = w.refs.at[wr.at + i];
        const qmark = w.qruns.length, amark = w.qargs.length;
        const e = effectsOf(w, r, 0, 0, 0n);
        let hit = false;
        for (let k = 0; k < e.writes.n && !hit; k++) {
            const x = w.refs.at[e.writes.at + k];
            hit = (x & SURE) !== 0 && !(x & LOOSE) && oneObject(w, objOf(x)) && !madeInLoop(w, objOf(x)) && within(w, all, objOf(x));
        }
        for (let k = 0; k < e.qn; k++) {
            const q = w.qruns[e.qfirst + k].obj;
            if (outside(w, pobj) && outside(w, q)) needAdd(w, kind, pobj, q, 0, 0, 0n);
        }
        w.qruns.length = qmark; w.qargs.length = amark;
        if (hit) {
            say(w, via.at!.line, via.at!.col, Rule.INDIRECT_WRITE,
                `'${via.name}' calls a function value that writes what an argument reaches, and that parameter is not marked 'mut'`);
            return;
        }
        if (outside(w, objOf(r)) && outside(w, pobj)) needAdd(w, kind, pobj, objOf(r), 0, 0, 0n);
    }
}

/** A need of a pure method at a call: the written object, or the function value run, against what the receiver reaches. */
export function needCheck(w: Walk, via: Via, need: Need, p: ASet, wr: ASet, args: number): void {
    const kind = need.kind;
    if (kind === NEED_RETAINED) { retainedCheck(w, via, need, p, wr, args); return; }
    if (kind >= NEED_SHARED_WRITE) { shareNeed(w, via, need, p, wr, args); return; }
    if (kind === NEED_INDIRECT || kind === NEED_INDIRECT_RUN) { indirectCheck(w, via, kind, p, wr, need.mask); return; }
    if (!p.n || !wr.n) return;
    const all = reach(w, p);
    for (let i = 0; i < wr.n; i++) {
        const r = w.refs.at[wr.at + i];
        const qmark = w.qruns.length, amark = w.qargs.length;
        const e = effectsOf(w, r, 0, 0, 0n);
        let hit = false;
        for (let k = 0; k < e.writes.n && !hit; k++) hit = within(w, all, objOf(w.refs.at[e.writes.at + k]));
        for (let k = 0; k < e.qn && !hit; k++) {
            const q = w.qruns[e.qfirst + k].obj;
            const qk = w.okind[q];
            if (qk === K_UNKNOWN || qk === K_MADE) {
                const held = reach(w, one(w, mk(q, 0)));
                for (let j = 0; j < held.n && !hit; j++) hit = within(w, all, objOf(w.refs.at[held.at + j]));
            } else needOn(w, kind, all, q);
        }
        w.qruns.length = qmark; w.qargs.length = amark;
        if (hit) {
            say(w, via.at!.line, via.at!.col, Rule.CONST_WRITE,
                `'${via.name}' may invoke a callback that writes a protected input`);
            return;
        }
    }
}

function holdsSomething(w: Walk, fn: number): boolean {
    for (let k = w.efirst[fn]; k; k = w.enext[k - 1])
        if (w.epart[k - 1] >= P_CAPTURE && w.epart[k - 1] < P_FIELD && w.eto[k - 1].n) return true;
    return false;
}

function publishedFn(w: Walk, o: Operation, fn: number, what: string): boolean {
    const an = w.an;
    const body = w.ofn[fn];
    if (body < 0 || !holdsSomething(w, fn)) return false;
    const f = an.facts[body];
    let writes = false, gives = false;
    if (ready(w, body) <= 0) return false;
    for (let i = 0; i < f.writes.n; i++) writes = factHolds(an, f, body, objOf(an.frefs.at[f.writes.at + i])) || writes;
    for (let r = 0; r < f.nruns; r++) {
        const fns = an.fruns[f.runs + r].fn;
        for (let i = 0; i < fns.n; i++) writes = factHolds(an, f, body, objOf(an.frefs.at[fns.at + i])) || writes;
    }
    const seen = new Uint8Array(f.nnodes + 1);
    for (let k = 0; k < f.nresults; k++) {
        const res = an.fsets[f.results + k];
        if (k < 32 && ((an.p.bodies[body].rconst >>> k) & 1)) continue;
        for (let i = 0; i < res.n; i++) {
            const r = an.frefs.at[res.at + i];
            if (!(r & CONST)) seen[objOf(r)] = 1;
        }
    }
    for (let i = 0; i < f.nedges; i++) {
        const e = an.fedges[f.edges + i];
        if (factNode(an, f, e.obj).kind === K_MADE || factHolds(an, f, body, e.obj)) continue;
        for (let k = 0; k < e.to.n; k++)
            if (!(an.frefs.at[e.to.at + k] & CONST)) seen[objOf(an.frefs.at[e.to.at + k])] = 1;
    }
    for (let grew = true; grew;) {
        grew = false;
        for (let i = 0; i < f.nedges; i++) {
            const e = an.fedges[f.edges + i];
            if (!seen[e.obj] || factNode(an, f, e.obj).kind !== K_MADE) continue;
            for (let k = 0; k < e.to.n; k++) {
                const r = an.frefs.at[e.to.at + k];
                if (!(r & CONST) && !seen[objOf(r)]) { seen[objOf(r)] = 1; grew = true; }
            }
        }
    }
    for (let i = 0; i < f.nnodes; i++) gives = (seen[i] !== 0 && factHolds(an, f, body, i)) || gives;
    if (writes) say(w, o.line, o.col, Rule.SHARED_WRITE, `this ${what} would hold a function value that writes what it captures: a ${what} is frozen`);
    else if (gives) say(w, o.line, o.col, Rule.SHARED_WRITE, `this ${what} would hold a function value that gives back what it captures: a ${what} is frozen`);
    return writes || gives;
}

/** PUBLISH (rule 2.12): a global would hold a coroutine instance, or a function value that writes or gives back what it captures. */
export function publish(w: Walk, o: Operation): void {
    const what = w.p.globals[o.ref].owner ? 'static attribute' : 'global';
    const all = reach(w, value(w, o.a));
    for (let i = 0; i < all.n; i++) {
        const obj = objOf(w.refs.at[all.at + i]);
        if (w.okind[obj] !== K_MADE) continue;
        if (w.oflags[obj] & F_CORO) {
            say(w, o.line, o.col, Rule.SHARED_WRITE, `this ${what} would hold a coroutine instance: a ${what} is frozen`);
            return;
        }
        if ((w.oflags[obj] & F_FN) && publishedFn(w, o, obj, what)) return;
    }
}

