/** Determine the writable paths whose aliasing can change a call's effects (tc_an_calls.c). */
import { isInterfaceType, isTypeDeclaration } from '../../generated/ast.js';
import { BodyFlag, SlotFlag, SlotKind, TypeKind, NONE, Op, typeOf } from '../form.js';
import {
    EMPTY, F_FN, FACT_ALIAS, FACT_READY, FACT_STRICT, mk, K_INPUT, K_MADE, K_PART, K_REST, KEPT, NEED_RETAINED, LOOSE, P_ANY, P_ARG, P_ELEMENT, P_FIELD,
    P_FIELDS, P_PAYLOAD, Rule, objOf, type ASet, type Facts, type Site
} from './data.js';
import { one, oneObject, reach, reachFrom, root, sureOf, type Walk } from './state.js';
import { factNode } from './facts.js';
import { mapNode } from './calls.js';
import { say } from './report.js';
import { typeMayBe, typeOwners } from './run.js';
import { pair, search, type Choices } from './alias-search.js';

/** A handed-off callback may be called with arbitrary aliasing. Include factories,
 * functions stored in outputs and methods of the concrete types exposed at this site. */
export function aliasHandoff(w: Walk, s: Site, recv: ASet, args: number, nargs: number, more: ASet): void {
    if (!w.report && !w.replay) return;
    const an = w.an, todo = new Set<number>(), seen = new Set<number>();
    const methods = (type: number) => {
        if (type < 0 || seen.has(type)) return;
        seen.add(type);
        const { decls } = typeOwners(an, [type], 32);
        if (!decls.length) return;
        for (const [id, b] of w.p.bodies.entries()) {
            if (!b.owner || !b.mname || todo.has(id)) continue;
            const name = b.mname;
            if (decls.length === 32 || decls.some(d => d === b.owner || (isTypeDeclaration(d) && isInterfaceType(d.definition) &&
                (d.definition.superTypes.length || d.definition.methods.some(m => m.names.includes(name)))))) todo.add(id);
        }
    };
    const collect = (v: ASet) => {
        const all = reachFrom(w, v);
        for (let i = 0; i < all.n; i++) {
            const obj = objOf(w.refs.at[all.at + i]);
            if ((w.oflags[obj] & F_FN) && w.ofn[obj] >= 0) todo.add(w.ofn[obj]);
        }
    };
    collect(recv); collect(more);
    for (let i = 0; i < nargs; i++) {
        collect(w.sets.at[args + i]);
        if (s.values >= 0) methods(typeOf(w.b, w.b.pool[s.values + i]));
    }
    for (const body of todo) {
        const f = an.facts[body], b = w.p.bodies[body];
        if (an.live && !an.live[an.group[body]]) { an.restart = true; break; }
        if (!(f.flags & FACT_READY)) continue;
        for (const o of b.ops) if (o.kind === Op.RETURN) {
            if (!o.args) methods(typeOf(b, o.a));
            else for (let i = 0; i < b.pool[o.args]; i++) methods(typeOf(b, b.pool[o.args + i + 1]));
        }
        // Unknown callers can supply a holder whose writable field is the destination.
        // Interface state alone supplies no such evidence.
        for (let i = 0; i < f.nneeds; i++) {
            const need = an.fneeds[f.needs + i];
            if (need.kind !== NEED_RETAINED || !need.mask) continue;
            const h = factNode(an, f, need.p), d = factNode(an, f, need.w);
            if (h.kind !== K_INPUT || d.kind !== K_INPUT) continue;
            const site = { ...s, values: NONE };
            const target = inputType(w, site, body, d.a), from = inputType(w, site, body, h.a);
            const types = new Set([from]);
            for (const id of types) {
                const t = w.p.types[id];
                if (!t || t.kind === TypeKind.FUNCTION || t.kind === TypeKind.INTERFACE) continue;
                if (typeMayBe(an, id, target)) {
                    const name = "'" + s.name + "'";
                    say(w, s.o!.line, s.o!.col, Rule.CONST_WRITE, id === from ?
                        name + ' may write data of an unmarked parameter when these arguments alias' :
                        'cannot establish separation in ' + name + ' between retained access and stored parameter data');
                    break;
                }
                for (const p of t.components ?? []) if (p.type >= 0 && !p.readonly) types.add(p.type);
            }
        }
        if (f.flags & FACT_ALIAS || (f.writes.n && f.nedges)) {
            const given = w.sets.room(b.params.length), unknown = one(w, mk(0, 0));
            for (let i = 0; i < b.params.length; i++) w.sets.at[given + i] = unknown;
            const r = replay(w, { ...s, values: NONE }, body, f, b.receiver >= 0 ? unknown : EMPTY, given, b.params.length, 0, false, 'handoff');
            if (r && !r.limited) r.release();
            w.sets.n = given;
        }
        const out = new Set<number>();
        const add = (v: ASet) => {
            for (let i = 0; i < v.n; i++) out.add(objOf(an.frefs.at[v.at + i]));
        };
        for (let i = 0; i < f.nresults; i++) add(an.fsets[f.results + i]);
        for (let i = 0; i < f.nnodes; i++) if (factNode(an, f, i).kind !== K_MADE) out.add(i);
        for (let before = -1; before !== out.size;) {
            before = out.size;
            for (let i = 0; i < f.nedges; i++) {
                const edge = an.fedges[f.edges + i];
                if (out.has(edge.obj)) add(edge.to);
            }
        }
        for (const i of out) {
            const n = factNode(an, f, i);
            if ((n.flags & F_FN) && n.fn >= 0) todo.add(n.fn);
        }
    }
}

// A type with no object parts is different from a type that could not be resolved.
const PLAIN = -2;

function inputType(w: Walk, s: Site, body: number, index: number): number {
    const b = w.p.bodies[body], slot = b.slots[index], arg = index - Number(b.receiver >= 0);
    if (s.o && s.values >= 0 && (slot.kind === SlotKind.RECEIVER || (arg >= 0 && arg < w.b.pool[s.values - 1]))) {
        const value = slot.kind === SlotKind.RECEIVER ? s.o.a : w.b.pool[s.values + arg];
        if (value < 0 && slot.kind !== SlotKind.RECEIVER) return PLAIN;
        const actual = typeOf(w.b, value);
        if (actual >= 0) return actual;
    }
    if (slot.type >= 0 && slot.kind !== SlotKind.RECEIVER && !(b.flags & BodyFlag.INSTANCE)) return slot.type;
    let found = NONE;
    for (const o of b.ops) if (o.kind === Op.GET && o.a === index) {
        const type = typeOf(b, o.res);
        if (found >= 0 && found !== type) return slot.type;
        found = type;
    }
    return found >= 0 ? found : slot.type >= 0 ? slot.type : PLAIN;
}

function apart(w: Walk, x: ASet, y: ASet): boolean {
    for (let i = 0; i < x.n; i++) for (let j = 0; j < y.n; j++) {
        const a = w.refs.at[x.at + i], b = w.refs.at[y.at + j], ai = objOf(a), bi = objOf(b);
        if (ai === bi || ((a | b) & (LOOSE | KEPT))) return false;
        if (w.replay?.separate.has(pair(ai, bi))) continue;
        if (w.okind[ai] !== K_MADE || w.okind[bi] !== K_MADE || !oneObject(w, ai) || !oneObject(w, bi)) return false;
    }
    return true;
}

function inputs(w: Walk, v: ASet): boolean {
    for (let i = 0; i < v.n; i++) if (w.okind[root(w, objOf(w.refs.at[v.at + i]))] !== K_INPUT) return false;
    return true;
}

export function replay(w: Walk, s: Site, body: number, f: Facts, recv: ASet, args: number, nargs: number,
    fn: number, hasFn: boolean, mode?: 'query' | 'handoff') {
    const b = w.p.bodies[body], an = w.an;
    if (!(f.flags & FACT_ALIAS) && (!f.writes.n || !f.nedges)) return;
    const name = "'" + (s.name ?? 'this call') + "'";
    const fail = (message: string) => {
        if (mode === 'query') return { limited: true as const };
        say(w, s.o?.line ?? w.b.line, s.o?.col ?? w.b.col, Rule.CONST_WRITE, message);
        return undefined;
    };
    if (f.nnodes > 512) return fail('cannot establish separation for ' + name + ': alias analysis limit reached');
    const writable = new Set<number>(), protectedData = new Set<number>(), types: number[] = [];
    const node = (i: number) => factNode(an, f, i);
    const refs = (v: ASet, i: number) => objOf(an.frefs.at[v.at + i]);
    const edges = an.fedges.slice(f.edges, f.edges + f.nedges);
    const coro = !!(b.flags & BodyFlag.CORO);
    for (let i = 0; i < f.nnodes; i++) {
        const n = node(i);
        types[i] = NONE;
        if (n.kind === K_INPUT) {
            const slot = b.slots[n.a];
            types[i] = inputType(w, s, body, n.a);
            if (types[i] === PLAIN) continue;
            if (slot.kind !== SlotKind.RECEIVER && slot.kind !== SlotKind.PARAM) continue;
            if (slot.kind === SlotKind.PARAM ? slot.flags & SlotFlag.MUT : !(b.flags & BodyFlag.PURE)) writable.add(i);
            else if (w.p.types[types[i]]?.kind !== TypeKind.FUNCTION) protectedData.add(i);
        } else if (n.kind === K_PART || n.kind === K_REST) {
            if (protectedData.has(n.a)) protectedData.add(i);
            if (!writable.has(n.a)) continue;
            if (n.kind === K_REST || n.b === P_ELEMENT || n.b >= P_FIELD || (n.b >= P_PAYLOAD && n.b < P_ARG)) writable.add(i);
            const t = w.p.types[types[n.a]];
            const index = n.b === P_ELEMENT ? 0 : t?.fields?.indexOf(an.nameList[n.b - P_FIELD]) ?? -1;
            const part = t?.components?.[index];
            types[i] = part && part.type < 0 ? PLAIN : part?.type ?? NONE;
            if (types[i] === PLAIN) writable.delete(i);
        }
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const e of edges) {
            if (protectedData.has(e.obj)) continue;
            for (let i = 0; i < e.to.n; i++) if (protectedData.has(refs(e.to, i))) {
                protectedData.add(e.obj); changed = true; break;
            }
        }
    }
    const choices: Choices = { groups: types.map((_, i) => i), needed: new Set(), separate: [], pairs: [] };
    const { groups, needed, separate, pairs } = choices;
    const coarse: [number, number][] = [], candidates: [number, number][] = [];
    let obligation = !!(f.flags & FACT_ALIAS);
    for (const e of edges) {
        if (!writable.has(e.obj)) continue;
        const matches = (p: number) => e.part === p || e.part === P_ANY || e.part === P_FIELDS;
        for (const i of writable) {
            const n = node(i);
            if (n.kind === K_PART && n.a !== e.obj && matches(n.b)) candidates.push([e.obj, n.a]);
        }
        let gives = false;
        for (let i = 0; i < e.to.n; i++) gives ||= protectedData.has(refs(e.to, i));
        if (!gives) continue;
        obligation = true;
        for (let i = 0; i < f.writes.n; i++) {
            let r = refs(f.writes, i), collapsed = node(e.obj).kind === K_REST, reads = false;
            while (node(r).kind === K_PART || node(r).kind === K_REST) {
                collapsed ||= node(r).kind === K_REST;
                reads ||= matches(node(r).b) || node(r).b === P_ANY;
                r = node(r).a;
            }
            if ((collapsed || (coro && reads)) && writable.has(r)) coarse.push([e.obj, r]);
        }
    }
    if (!coarse.length && !candidates.length) {
        if (!(f.flags & FACT_ALIAS)) return;
        let defer = !mode && !w.replay;
        for (let i = 0; i < nargs; i++) defer &&= inputs(w, w.sets.at[args + i]);
        if (defer) { w.flags |= FACT_ALIAS; return; }
        return fail('cannot establish the separation required by ' + name);
    }
    for (const [a, b] of [...coarse, ...candidates]) { needed.add(a); needed.add(b); }
    for (const i of needed) if (node(i).kind !== K_INPUT) needed.add(node(i).a);
    const map = w.sets.room(f.nnodes), value = (i: number) => w.sets.at[map + i];
    w.maps++;
    for (let i = 0; i < f.nnodes; i++) if (needed.has(i)) mapNode(w, s, body, f, map, i, recv, args, nargs, fn, hasFn);
    try {
        for (const [holder, writer] of coarse) {
            const x = value(holder), y = value(writer);
            if (apart(w, x, reach(w, y))) continue;
            if (!mode && !w.replay && (an.generic[w.body] || (inputs(w, x) && inputs(w, y) &&
                root(w, objOf(w.refs.at[x.at])) !== root(w, objOf(w.refs.at[y.at]))))) {
                w.flags |= FACT_ALIAS;
                return;
            }
            return fail('cannot establish separation in ' + name + (coro ? ' across coroutine resumes' : ' beyond the field analysis depth'));
        }
        if (coro) return;
        const disjoint = new Set<string>();
        for (const i of needed) for (const j of needed) {
            if (j >= i) continue;
            if (!typeMayBe(an, types[i], types[j]) || apart(w, value(i), value(j))) {
                separate.push([i, j]); disjoint.add(pair(i, j));
            }
        }
        const tried = new Set<string>();
        for (const [a, b] of candidates) {
            const id = pair(a, b);
            if (disjoint.has(id) || tried.has(id)) continue;
            tried.add(id);
            pairs.push([a, b]);
        }
        if (!pairs.length) return;
        const first = new Map<number, number>();
        for (let i = 0; i < f.nnodes; i++) if (needed.has(i)) {
            const certain = sureOf(w, value(i));
            if (!certain.n) continue;
            const obj = objOf(w.refs.at[certain.at]);
            groups[i] = first.get(obj) ?? i;
            first.set(obj, groups[i]);
        }
        const uncertain = pairs.filter(([a, b]) => groups[a] !== groups[b]);
        const defer = !mode && !w.replay && uncertain.length > 0;
        if (defer && an.generic[w.body]) { w.flags |= FACT_ALIAS; return; }
        // Match the compiler's eight-entry limit cache. A nested search has a different
        // remaining budget and active recursion stack, so it cannot reuse these answers.
        const key = !w.replay && f.nnodes <= 64 && pairs.length <= 128 ?
            [body, f.nodes, groups.join(','), separate.join(';'), pairs.join(';')].join('|') : undefined;
        const slot = body % 8;
        if (key && w.deferred.get(slot) === key && !obligation) return;
        const result = search(w, body, f, choices);
        if (result.limited && key) w.deferred.set(slot, key);
        if (result.error || result.limited || !result.facts) {
            result.release();
            if (result.error && defer && uncertain.every(([a, b]) => inputs(w, value(a)) && inputs(w, value(b)))) {
                w.flags |= FACT_ALIAS;
                return;
            }
            if (result.limited && w.replay) w.flags |= FACT_STRICT;
            if (result.limited && !obligation) return;
            return fail(result.limited ? 'cannot establish nonmutation in ' + name + ' with possibly aliased arguments: analysis limit reached' :
                name + ' may write data of an unmarked parameter when these arguments alias');
        }
        return { facts: result.facts, release: result.release, limited: false as const };
    } finally { w.sets.n = map; }
}
