/** Permissions on the settled graph of a body (tc_star.h and tc_fresh.c). */
import * as ast from '../../generated/ast.js';
import { isFunctionType, isCoroutineType, permissionHeader } from '../../typing/type-c-types.js';
import { BodyFlag, BodyKind, New, Op, OpFlag, SlotKind, Target, typeOf, type Body, type Lowered, type Operation } from '../form.js';
import { E_STORED, F_BLOB, FACT_STRICT, K_GIVEN, K_GLOBAL, K_INPUT, K_MADE, K_PART, K_REST,
    P_ANY, P_HELD, Rule, SITE_HANDED, objOf, type ASet, type Facts } from './data.js';
import type { Analysis } from './run.js';
import type { Walk } from './state.js';

export function signature(p: Lowered, type: number) {
    const t = p.types[type]?.type;
    return t && (isFunctionType(t) || isCoroutineType(t)) ? t : undefined;
}

export function freshCall(p: Lowered, b: Body, op: Operation | undefined): boolean {
    if (op?.kind === Op.RUN) {
        const fn = signature(p, typeOf(b, op.a));
        return !!fn && isFunctionType(fn) && !!fn.returnsNew;
    }
    if (op?.kind !== Op.CALL) return false;
    const target = op.part === Target.BODY ? p.bodies[op.ref] : op.part === Target.DECLARED ? p.contracts[op.ref] : undefined;
    return !!permissionHeader(target?.node)?.returnsNew;
}

/** A factory promises the root only. Nested allocations often have the same call site. */
export function freshRoot(w: Walk, obj: number): boolean {
    if (w.okind[obj] !== K_MADE && w.okind[obj] !== K_GIVEN) return false;
    const op = w.b.ops[w.oa[obj]];
    if (!op || op.res < 0 || !freshCall(w.p, w.b, op)) return false;
    const roots = w.val[op.res];
    for (let i = 0; i < roots.n; i++) if (objOf(w.refs.at[roots.at + i]) === obj) return true;
    return false;
}

/** Ordinary callees can only make private storage in a closed group of known bodies. */
export function closed(p: Lowered, b: Body): boolean {
    const seen = new Set([b]);
    for (const body of seen) {
        if (body.ncaptures || body.flags & BodyFlag.CORO) return false;
        for (const o of body.ops) {
            switch (o.kind) {
                case Op.NEW:
                    if ((o.flags & OpFlag.PUBLISH) || o.part === New.COPY) return false;
                    break;
                case Op.CALL:
                    if (o.part !== Target.BODY || seen.add(p.bodies[o.ref]).size > 64) return false;
                    break;
                case Op.MAKEFN: case Op.RUN: case Op.SPAWN: case Op.AWAIT: case Op.AWAITALL: case Op.MAKECORO:
                case Op.RESUME: case Op.PUBLISH: case Op.SEND: case Op.OWNER: case Op.ASK: case Op.POST:
                case Op.GLOBAL: case Op.YIELD: return false;
            }
        }
    }
    return true;
}

function check(an: Analysis, b: Body, f: Facts): void {
    const node = (i: number) => an.fnodes[f.nodes + i];
    const ref = (set: ASet, i: number) => objOf(an.frefs.at[set.at + i]);
    const edge = (i: number) => an.fedges[f.edges + i];
    function report(rule: Rule, msg: string): void {
        an.diags.push({ path: b.src, line: b.line, col: b.col, rule, msg });
    }
    const root = new Uint32Array(f.nnodes);
    const fresh = new Uint8Array(f.nnodes);
    const published = new Uint8Array(f.nnodes);
    for (let i = 0; i < f.fresh.n; i++) fresh[ref(f.fresh, i)] = 1;
    for (let i = 0; i < f.nnodes; i++) {
        const n = node(i);
        root[i] = n.kind === K_PART || n.kind === K_REST ? root[n.a] : i;
        if (n.kind !== K_MADE) continue;
        const op = b.ops[n.a];
        if (op?.kind !== Op.NEW) continue;
        if (op.flags & OpFlag.PUBLISH) published[i] = 1;
        else if (op.part !== New.COPY) fresh[i] = 1;
    }

    /** Publication spreads from holders to their contents, never in the opposite direction. */
    function freshResult(): boolean {
        if (f.flags & FACT_STRICT) return false;
        if (!f.nresults) return true;
        const shared = new Uint8Array(f.nnodes);
        for (let i = 0; i < f.nnodes; i++) {
            const n = node(i);
            if (!fresh[i] && (n.kind !== K_MADE || (n.flags & F_BLOB) || published[i])) shared[i] = 1;
        }
        let changed = true;
        function publish(set: ASet): void {
            for (let i = 0; i < set.n; i++) {
                const obj = ref(set, i);
                if (!shared[obj]) { shared[obj] = 1; changed = true; }
            }
        }
        publish(f.transfers);
        publish(f.localFlow);
        while (changed) {
            changed = false;
            for (let i = 0; i < f.nedges; i++) if (shared[edge(i).obj]) publish(edge(i).to);
        }
        for (let i = 0; i < f.nresults; i++) {
            const set = an.fsets[f.results + i];
            if (!set.n) return false;
            for (let j = 0; j < set.n; j++) if (!fresh[ref(set, j)] || shared[ref(set, j)]) return false;
        }
        return true;
    }
    if (permissionHeader(b.node)?.returnsNew && !freshResult()) {
        report(Rule.FRESH, "'-> new' requires a newly allocated result that has not been published");
    }
    if (!f.nnodes || (!f.nedges && !f.nresults && !f.transfers.n && !f.localFlow.n)) return;

    // Bit zero is the receiver. Each parameter gets its own bit even on wide signatures.
    const offset = b.receiver >= 0 ? 1 : 0;
    function input(slot: number): bigint {
        const kind = b.slots[slot].kind;
        return kind === SlotKind.RECEIVER ? 1n : kind === SlotKind.PARAM ? 2n << BigInt(slot - offset) : 0n;
    }
    const src = Array<bigint>(f.nnodes).fill(0n);
    function sources(set: ASet): bigint {
        let bits = 0n;
        for (let i = 0; i < set.n; i++) bits |= src[ref(set, i)];
        return bits;
    }
    for (let i = 0; i < f.nnodes; i++) {
        const n = node(root[i]);
        if (n.kind === K_INPUT) src[i] = input(n.a);
    }
    let changed = true;
    function add(i: number, bits: bigint): void {
        if (bits & ~src[i]) { src[i] |= bits; changed = true; }
    }
    while (changed) {
        changed = false;
        for (let i = 0; i < f.nedges; i++) {
            const e = edge(i);
            if (e.part !== P_HELD) add(e.obj, sources(e.to));
        }
        for (let i = 0; i < f.nnodes; i++) {
            if (root[i] !== i) add(node(i).a, src[i]);
            const n = node(root[i]);
            if (n.kind !== K_GIVEN) continue;
            for (let j = 0; j < f.nruns; j++) {
                const run = an.fruns[f.runs + j];
                if (n.a !== run.site || n.b !== run.origin) continue;
                const fn = signature(an.p, run.type);
                for (let k = 0; k < run.nargs; k++) {
                    if (!fn || fn.parameters[k]?.flows) add(i, sources(an.fsets[run.args + k]));
                }
            }
        }
    }

    let hidden = 0n, out = sources(f.transfers) | sources(f.localFlow);
    let known: boolean | undefined;
    for (let i = 0; i < f.nresults; i++) out |= sources(an.fsets[f.results + i]);
    for (let i = 0; i < f.nedges; i++) {
        const e = edge(i), r = root[e.obj], n = node(r);
        const stored = e.flags & E_STORED;
        // A hypothetical callback argument is examined by the handoff check itself.
        if (n.kind === K_MADE && n.a === SITE_HANDED) continue;
        if (e.part === P_HELD && (!stored || n.kind === K_INPUT)) continue;
        const bits = sources(e.to);
        if (!bits) continue;
        if (n.kind === K_INPUT) {
            if (b.slots[n.a].kind === SlotKind.CAPTURE) hidden |= bits;
            else out |= bits & ~input(n.a);
        } else if (n.kind === K_GLOBAL) hidden |= bits;
        else if (!fresh[e.obj] && ((n.kind === K_GIVEN && (e.part !== P_ANY || stored)) ||
            (n.kind === K_MADE && (stored || published[r])))) {
            if (n.kind === K_MADE && !published[r] && (known ??= closed(an.p, b))) continue;
            hidden |= bits;
        }
    }

    function error(bits: bigint, why: string): void {
        let index = 0;
        while (!(bits & 1n)) { bits >>= 1n; index++; }
        report(Rule.FLOW, why + (index ? ' (parameter ' + index + ')' : ' (receiver)'));
    }
    const method = ast.isClassMethod(b.node) || ast.isImplementationMethodDecl(b.node) ? b.node.method : b.node;
    if (ast.isMethodHeader(method) && method.flowsSelf) out &= ~1n;
    b.params.forEach(({ node }, i) => {
        if (ast.isFunctionParameter(node) && node.flows) out &= ~(2n << BigInt(i));
    });
    if (hidden) error(hidden, 'input reaches hidden or potentially shared storage');
    if (out && !(b.flags & BodyFlag.WHEN)) error(out, 'add * to the input that may flow out of the call');
}

export function checkPermissions(an: Analysis): void {
    an.p.bodies.forEach((body, i) => {
        if (an.judged[i] && body.kind <= BodyKind.NESTED) check(an, body, an.facts[i]);
    });
}
