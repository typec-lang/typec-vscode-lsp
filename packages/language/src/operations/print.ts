/**
 * The text form of the operations, port of the compiler's `tc_ops_print.c`: the same text as
 * `typec-dev ops`, so the shared tests compare both with one `.ops` file.
 */

import {
    BodyFlag, BodyKind, New, NONE, Op, OpFlag, Part, SlotFlag, SlotKind, Target, TypeFlag, TypeKind, typeOf,
    type Body, type Lowered, type Operation
} from './form.js';
import { baseName } from './lower.js';
import { ContractKind } from './form.js';

const OP_NAMES: Record<Op, string> = {
    [Op.NEW]: 'NEW', [Op.COPY]: 'COPY', [Op.READ]: 'READ', [Op.WRITE]: 'WRITE', [Op.STORE]: 'STORE', [Op.CALL]: 'CALL',
    [Op.MAKEFN]: 'MAKEFN', [Op.RUN]: 'RUN', [Op.SPAWN]: 'SPAWN', [Op.AWAIT]: 'AWAIT', [Op.AWAITALL]: 'AWAITALL',
    [Op.MAKECORO]: 'MAKECORO', [Op.RESUME]: 'RESUME', [Op.PUBLISH]: 'PUBLISH', [Op.SEND]: 'SEND', [Op.OWNER]: 'OWNER',
    [Op.ASK]: 'ASK', [Op.POST]: 'POST', [Op.GET]: 'GET', [Op.SET]: 'SET', [Op.GLOBAL]: 'GLOBAL', [Op.YIELD]: 'YIELD',
    [Op.BRANCH]: 'branch {', [Op.ELSE]: '} else {', [Op.LOOP]: 'loop {', [Op.STEP]: '} step {', [Op.DO]: 'do {', [Op.END]: '}',
    [Op.BREAK]: 'break', [Op.BREAKIF]: 'break-if', [Op.CONTINUE]: 'continue', [Op.LEAVE]: 'leave', [Op.RETURN]: 'RETURN', [Op.FAIL]: 'FAIL'
};

const BODY_KINDS = ['fn', 'method', 'prototype', 'lambda', 'nested', 'global', 'attribute', 'static-attribute', 'static-block', 'default'];
const NEW_KINDS = ['struct', 'class', 'array', 'variant', 'handle', 'copy'];
const SLOT_KINDS = ['local', 'param', 'receiver', 'capture', 'self', 'temp'];
const TYPE_KINDS = ['other', 'class', 'struct', 'array', 'variant', 'function', 'handle', 'interface', 'open'];

function value(v: number): string { return v < 0 ? '_' : `v${v}`; }

function slot(b: Body, s: number): string {
    const x = b.slots[s];
    if (!x.name) return `%${s}`;
    const twice = b.slots.some((y, i) => i !== s && y.name === x.name);
    return twice ? `${x.name}#${s}` : x.name;
}

function name(b: Body, ref: number): string { return ref >= 0 && ref < b.names.length ? b.names[ref] : ''; }

function list(b: Body, at: number): string {
    const n = b.pool[at] ?? 0, items: string[] = [];
    for (let i = 0; i < n; i++) items.push(value(b.pool[at + 1 + i]));
    return `(${items.join(', ')})`;
}

function fields(b: Body, at: number): string {
    const n = b.pool[at] ?? 0, items: string[] = [];
    for (let i = 0; i + 1 < n; i += 2) {
        const ref = b.pool[at + 2 + i];
        items.push(`${ref < 0 ? '...' : `${name(b, ref)}: `}${value(b.pool[at + 1 + i])}`);
    }
    return `(${items.join(', ')})`;
}

function part(b: Body, o: Operation): string {
    switch (o.part) {
        case Part.FIELD: return `.${name(b, o.ref)}`;
        case Part.ELEMENT: return '[]';
        case Part.UNWRAPPED: return '!';
        case Part.PAYLOAD: return `#${o.ref}`;
        case Part.FIELDS: return '.*';
        default: return '?';
    }
}

function target(p: Lowered, b: Body, o: Operation): string {
    switch (o.part) {
        case Target.BODY: return p.bodies[o.ref].name;
        case Target.DECLARED: return p.contracts[o.ref].label;
        case Target.OPERATOR: return `operator ${name(b, o.ref)}`;
        case Target.UNKNOWN: return `unknown ${name(b, o.ref)}`;
        case Target.VALUE: return `value ${value(o.a)}`;
        default: return '?';
    }
}

function results(o: Operation): string {
    if (o.res < 0) return '';
    const many = o.b > 1 && [Op.CALL, Op.RUN, Op.AWAIT, Op.AWAITALL, Op.RESUME, Op.YIELD].includes(o.kind);
    if (!many) return `v${o.res} = `;
    const vs: string[] = [];
    for (let i = 0; i < o.b; i++) vs.push(`v${o.res + i}`);
    return `(${vs.join(', ')}) = `;
}

function op(p: Lowered, b: Body, o: Operation): string {
    let s = results(o) + OP_NAMES[o.kind];
    switch (o.kind) {
        case Op.NEW:
            s += ` ${NEW_KINDS[o.part]}`;
            if (o.ref !== NONE) s += ` ${name(b, o.ref)}`;
            if (o.part === New.STRUCT) s += ` ${fields(b, o.args)}`;
            else if (o.part === New.ARRAY || o.part === New.VARIANT) s += ` ${list(b, o.args)}`;
            break;
        case Op.COPY: case Op.WRITE: case Op.MAKECORO: case Op.AWAIT: case Op.AWAITALL: case Op.FAIL:
            s += ` ${value(o.a)}`;
            break;
        case Op.READ: s += ` ${value(o.a)} ${part(b, o)}`; break;
        case Op.STORE: s += ` ${value(o.a)} ${part(b, o)} ${value(o.b)}`; break;
        case Op.CALL: case Op.SPAWN: case Op.OWNER:
            s += ` ${target(p, b, o)}`;
            if (o.part !== Target.VALUE && o.a >= 0) s += ` recv=${value(o.a)}`;
            s += ` args=${list(b, o.args)}`;
            break;
        case Op.MAKEFN:
            s += ` ${target(p, b, o)}`;
            if (b.pool[o.args]) s += ` captures=${list(b, o.args)}`;
            break;
        case Op.RUN: case Op.RESUME: {
            const mask = o.ref < b.masks.length ? b.masks[o.ref] : 0n;
            s += ` ${value(o.a)} args=${list(b, o.args)}`;
            const muts: number[] = [];
            for (let i = 0; i < 64; i++) if ((mask >> BigInt(i)) & 1n) muts.push(i);
            if (muts.length) s += ` mut=${muts.join(',')}`;
            break;
        }
        case Op.PUBLISH: s += ` ${p.globals[o.ref].name} ${value(o.a)}`; break;
        case Op.SEND: case Op.ASK: case Op.POST: s += ` ${value(o.a)} ${value(o.b)}`; break;
        case Op.GET: s += ` ${slot(b, o.a)}`; break;
        case Op.SET: s += ` ${slot(b, o.a)} ${value(o.b)}`; break;
        case Op.GLOBAL: s += ` ${p.globals[o.ref].name}`; break;
        case Op.YIELD: case Op.RETURN: s += ` ${o.args ? list(b, o.args) : value(o.a)}`; break;
        default: break;
    }
    if (o.flags & OpFlag.CONST) s += o.flags & OpFlag.ATTR ? ' const attribute' : ' const';
    if (o.flags & OpFlag.TRY) s += ' try';
    if (o.flags & OpFlag.OWNER) s += ' owner';
    if (o.flags & OpFlag.DETACHED) s += ' detached';
    if (o.flags & OpFlag.GENERIC) s += ' generic-body';
    if (o.flags & OpFlag.COPIED) s += ' copied';
    if (o.flags & OpFlag.PUSH) s += ' push';
    if (o.flags & OpFlag.ITEM) s += ` item of ${value(o.b)}`;
    return s;
}

export function printBody(p: Lowered, id: number): string {
    const b = p.bodies[id];
    let head = `${BODY_KINDS[b.kind]} ${b.name}`;
    if (b.flags & BodyFlag.CORO) head += ' coroutine';
    if (b.receiver >= 0 && !(b.flags & BodyFlag.PURE)) head += ' mut';
    if (b.flags & BodyFlag.STATIC) head += ' static';
    if (b.flags & BodyFlag.GENERIC) head += ' generic';
    if (b.flags & BodyFlag.INSTANCE) head += ' instance';
    if (b.flags & BodyFlag.WHEN) head += ' when';
    if (b.flags & BodyFlag.BUILDER) head += ' builder';
    if (b.kind === BodyKind.GLOBAL || b.kind === BodyKind.STATIC_ATTR) head += ` order=${b.rank}`;
    const out = [`${head} (${baseName(b.path)}:${b.line})`];
    b.slots.forEach((s, i) => {
        if (s.kind === SlotKind.TEMP || (s.kind === SlotKind.LOCAL && !(s.flags & ~SlotFlag.PLAIN))) return;
        let line = `  ${SLOT_KINDS[s.kind]} ${s.name ? slot(b, i) : '_'}`;
        if (s.flags & SlotFlag.MUT) line += ' mut';
        if (s.flags & SlotFlag.CONST) line += ' const';
        if (s.flags & SlotFlag.CONST_TYPE) line += ' const-type';
        out.push(line);
    });
    let depth = 1;
    for (const o of b.ops) {
        if (o.kind === Op.ELSE || o.kind === Op.STEP || o.kind === Op.END) depth--;
        out.push('  '.repeat(depth) + op(p, b, o));
        if (o.kind === Op.BRANCH || o.kind === Op.ELSE || o.kind === Op.LOOP || o.kind === Op.STEP || o.kind === Op.DO) depth++;
    }
    return out.join('\n') + '\n';
}

/** The bodies whose file is `path`, or every body. */
function shown(p: Lowered, id: number, path: string | undefined): boolean {
    return !path || p.bodies[id].path === path;
}

export function printLowered(p: Lowered, path?: string): string {
    let s = '';
    p.bodies.forEach((_, i) => { if (shown(p, i, path)) s += printBody(p, i); });
    return s;
}

function typeLine(p: Lowered, t: number): string {
    const ty = p.types[t];
    let s = `  ${ty.text}: ${TYPE_KINDS[ty.kind]}`;
    if (ty.kind === TypeKind.FUNCTION) s += ` of ${ty.nparams} parameter${ty.nparams === 1 ? '' : 's'}`;
    ty.parts.forEach((k, i) => { s += `${i ? ', ' : ', parts '}${p.types[k].text}`; });
    if (ty.flags & TypeFlag.FN) s += ', can hold a function value';
    ty.fits.forEach((k, i) => { s += `${i ? ', ' : ', fit by '}${p.types[k].text}`; });
    return s;
}

/** The type data, after the bodies (`tc_ops_print_types`). */
export function printTypes(p: Lowered, path?: string): string {
    const used = new Set<number>(), called = new Set<number>();
    const out = ['values'];
    p.bodies.forEach((b, i) => {
        if (!shown(p, i, path)) return;
        const vs: string[] = [];
        for (let v = 0; v < b.nvalues; v++) {
            const t = typeOf(b, v);
            if (t < 0) continue;
            vs.push(`v${v} ${p.types[t].text}`);
            used.add(t);
        }
        if (vs.length) out.push(`  ${b.name}: ${vs.join(', ')}`);
        for (const o of b.ops) if (o.kind === Op.CALL && o.part === Target.DECLARED) called.add(o.ref);
    });
    out.push('types');
    p.types.forEach((_, t) => { if (used.has(t)) out.push(typeLine(p, t)); });
    out.push('interface calls');
    p.contracts.forEach((k, c) => {
        if (!called.has(c) || k.kind !== ContractKind.INTERFACE) return;
        const through = k.through ?? '?';
        out.push(`  ${k.name} through ${through}:${k.fits.map(i => ` ${p.bodies[i].name}`).join(',')}`);
    });
    out.push('globals holding a function');
    p.globals.forEach(g => {
        if (!g.nfns || (g.body >= 0 && !shown(p, g.body, path))) return;
        const fns = p.gfns.slice(g.fns, g.fns + g.nfns).map(f => `${f.field ? `.${f.field} ` : ''}${p.bodies[f.body].name}`);
        out.push(`  ${g.name}: ${fns.join(', ')}${g.open ? ', and values that are not known' : ''}`);
    });
    return out.join('\n') + '\n';
}

