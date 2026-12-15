/** Enumerate distinct alias partitions, respecting pairs the caller knows to be separate. */
import { EMPTY, FACT_STRICT, K_INPUT, MARKS, MAX_NESTED, mk, objOf, type Facts } from './data.js';
import { factsJoin, factsTake, factNode } from './facts.js';
import { Walk, one, part, walkBegin } from './state.js';
import { walkBody } from './walk.js';

export function pair(x: number, y: number): string { return x < y ? x + ':' + y : y + ':' + x; }

export interface Choices {
    needed: Set<number>;
    separate: [number, number][];
    pairs: [number, number][];
    groups: number[];
}

function bind(child: Walk, f: Facts, choices: Choices): void {
    const local = new Uint32Array(f.nnodes);
    for (let i = 0; i < f.nnodes; i++) {
        if (!choices.needed.has(i)) continue;
        const n = factNode(child.an, f, i);
        local[i] = n.kind === K_INPUT ? objOf(child.refs.at[child.init[n.a].at]) : part(child, local[n.a], n.b);
        const previous = choices.groups[i];
        if (previous === i) continue;
        const to = local[previous];
        if (local[i] !== to) child.replay!.aliases.set(local[i], to);
        local[i] = to;
        if (n.kind === K_INPUT) {
            const marks = child.refs.at[child.init[n.a].at] & MARKS;
            child.cur[n.a] = child.init[n.a] = one(child, mk(to, marks));
        }
    }
    for (const [a, b] of choices.separate) child.replay!.separate.add(pair(local[a], local[b]));
}

/** Each specialization may append to the fact pools. Roll them back together after the caller maps it. */
function checkpoint(an: Walk['an']) {
    const nodes = an.fnodes.length, edges = an.fedges.length, refs = an.frefs.n, sets = an.fsets.length;
    const runs = an.fruns.length, needs = an.fneeds.length, lefts = an.flefts.length, exacts = an.fexacts.length;
    return () => {
        an.fnodes.length = nodes; an.fedges.length = edges; an.frefs.n = refs; an.fsets.length = sets;
        an.fruns.length = runs; an.fneeds.length = needs; an.flefts.length = lefts; an.fexacts.length = exacts;
    };
}

export function search(w: Walk, body: number, f: Facts, choices: Choices) {
    const active = w.replay?.active ?? new Set<string>(), budget = w.replay?.budget ?? { left: 8192 };
    const release = checkpoint(w.an), cost = w.p.bodies[body].ops.length;
    const { separate, pairs } = choices;
    const pending = [choices.groups], seen = new Set<string>();
    const child = new Walk();
    let facts: Facts | undefined, error = false, limited = false;
    while (pending.length) {
        const groups = pending.pop()!, id = groups.join(',');
        if (seen.has(id)) continue;
        const key = body + ':' + id + ':' + separate.join(';');
        if (seen.size >= 64 || active.has(key) || active.size >= MAX_NESTED || budget.left < cost) {
            limited = true;
            break;
        }
        seen.add(id);
        budget.left -= cost;
        active.add(key);
        walkBegin(child, w.an, body, false);
        child.replay = { active, budget, aliases: new Map(), separate: new Set(), error: false };
        bind(child, f, { ...choices, groups });
        walkBody(child);
        active.delete(key);
        if (child.replay.error) { error = true; break; }
        if (child.flags & FACT_STRICT) { limited = true; break; }
        if (facts) { child.xout = EMPTY; factsJoin(child, facts); }
        release();
        facts = factsTake(child);

        // Only merge groups that can interact. Reaching the same partition in a different
        // order cannot add information and must not consume the variant budget twice.
        const tried = new Set<string>();
        for (const [a, b] of pairs) {
            const x = Math.min(groups[a], groups[b]), y = Math.max(groups[a], groups[b]);
            if (x === y || tried.has(pair(x, y))) continue;
            tried.add(pair(x, y));
            if (separate.some(([i, j]) => (groups[i] === x && groups[j] === y) || (groups[i] === y && groups[j] === x))) continue;
            pending.push(groups.map(i => i === y ? x : i));
            if (pending.length > 64) { limited = true; break; }
        }
        if (limited) break;
    }
    return { facts, error, limited, release };
}
