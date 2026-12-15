/**
 * The data of the analysis over operations, port of the compiler's `tc_an.h` and `tc_an_in.h`:
 * the limits, the marks of a reference, the kinds and flags of an object, the parts, and the
 * records the files of this folder share. See `../LOWERING.md`, *The analysis*.
 */

import type { Operation } from '../form.js';

export const DEPTH = 3;
export const MAX_OBJECTS = 32768;
export const MAX_NESTED = 12;
export const MAX_ROUNDS = 48;
export const DIRECT_THROUGH_STORAGE = false;
export const INT32_MIN = -2147483648;
export const ORIGIN_GROUP = -3;
export const SITE_QUERY = INT32_MIN + 64;
export const SITE_START = INT32_MIN + 65;
export const SITE_HANDED = INT32_MIN + 66;
export const SITE_CAPTURE = INT32_MIN + 67;
export const SITE_CONST = INT32_MIN + 68;
/** The compiler's `UINT32_MAX`: "none" or "several" for a handle, a record, an index. */
export const NOPE = 0xFFFFFFFF;

/** The marks of a reference: an object id and four marks in one number (`obj << 4 | marks`). */
export const CONST = 1, DIRECT = 2, KEPT = 4, LOOSE = 8, MARKS = 15, SURE = DIRECT;

export function objOf(r: number): number { return r >>> 4; }
export function mk(obj: number, marks: number): number { return ((obj << 4) | marks) >>> 0; }

/** A set of references: a sorted slice of one pool (the walk's `refs`, or the facts' `frefs`). Never changed in place. */
export interface ASet { readonly at: number; readonly n: number }
export const EMPTY: ASet = Object.freeze({ at: 0, n: 0 });
export function aset(at: number, n: number): ASet { return n ? { at, n } : EMPTY; }
export function same(a: ASet, b: ASet): boolean { return a.at === b.at && a.n === b.n; }

export const K_UNKNOWN = 0, K_INPUT = 1, K_PART = 2, K_REST = 3, K_GIVEN = 4, K_GLOBAL = 5, K_MADE = 6;

export const F_HANDLE = 1 << 0, F_BLOB = 1 << 1, F_FN = 1 << 2, F_CORO = 1 << 3, F_KEEP = 1 << 4, F_COPY = 1 << 5, F_NONE = 1 << 6, F_HELD = 1 << 7;

/** A node of the facts: INPUT a=slot | PART a=holder b=part | REST a=root b=last part fn=first part | GIVEN a=site b=origin idx=result | GLOBAL a=global | MADE a=site b=origin idx=result fn=body, or -2 - contract. */
export interface AnObj { kind: number; flags: number; depth: number; idx: number; a: number; b: number; fn: number }

export const P_ELEMENT = 0, P_ANY = 1, P_HELD = 2, P_COROFN = 3, P_SELF = 4, P_FIELDS = 5, P_RESULT = 6, P_OWNED = 7, P_KEPT = 8,
    P_PAYLOAD = 16, P_ARG = 0x2000, P_CAPTURE = 0x4000, P_FIELD = 0x10000;

export const E_OPEN = 1, E_SURE = 2, E_CHANGED = 4, E_ADD = 8;
/** A store of no object into a field of an object the body did not make (`AN_E_NONE`). */
export const E_NONE = 16, E_STORED = 32;
/** In a node of the facts, where KEEP has no meaning: the node stands for several objects (`AN_F_MANY`). */
export const F_MANY = 1 << 4;

export const BUT_REST = 1, BUT_WHOLE = 2;

export interface FactEdge { obj: number; part: number; to: ASet; flags: number }

export interface Far { held: ASet; near: ASet; roots: ASet; coarse: ASet }

export interface Memo { key: number; grow: number; res: number; nres: number; body: number }

export interface State { at: number; dead: boolean }

export interface Frame { op: number; brk: State; cont: State }

export interface Run {
    site: number; origin: number; fn: ASet; args: number; nargs: number; nres: number; type: number; mask: bigint;
    owner: number; several: number; unseen: number; path: number;
    resume?: boolean;
    stores?: Map<string, FactEdge>;
}

/** RETAINED pairs a handed-off holder and a destination, with the stored data and subsequent callback as arguments. */
export const NEED_RETAINED = 0, NEED_CALLED = 1, NEED_INDIRECT = 2, NEED_INDIRECT_RUN = 3, NEED_SHARED_WRITE = 4, NEED_SHARED_RUN = 5;

export interface Need { kind: number; p: number; w: number; args: number; nargs: number; mask: bigint }

export interface QRun { type: number; obj: number; args: number; nargs: number; mask: bigint }

export const FACT_READY = 1 << 0;
/** It writes an object of unknown origin, or runs code that is not known. */
export const FACT_UNKNOWN = 1 << 1;
/** A limit was reached: callers judge it as an unknown target. */
export const FACT_STRICT = 1 << 2;
/** A checked copy whose operator writes its receiver or its operand. */
export const FACT_BREAKS = 1 << 3;
/** It gives an outside object to a process, ended or not. */
export const FACT_GIVES = 1 << 4;
/** A node of its facts is a made object. */
export const FACT_MAKES = 1 << 5;
/** An open type may contain a callable handed to unknown code. */
export const FACT_HANDS = 1 << 6;
/** A caller must supply evidence of separation. */
export const FACT_ALIAS = 1 << 7;

export const SH_MAYBE = 1;
export const SH_LOCAL = 1 << 0, SH_FROZEN = 1 << 1, SH_SURE = 1 << 2, SH_OWNER = 1 << 3;

export interface Share {
    site: number; origin: number; roots: ASet; reach: ASet;
    line: number; col: number; flags: number; grow: number; handle: number; exits: number; sure: number;
}

export interface Left { roots: ASet; flags: number; line: number; site: number; origin: number; handle: number }

export interface Start { body: number; global: number; rec: number; path: number; npath: number; line: number }

export interface Facts {
    nodes: number; nnodes: number;
    edges: number; nedges: number;
    results: number; nresults: number;
    runs: number; nruns: number;
    needs: number; nneeds: number;
    lefts: number; nlefts: number;
    /** Triples (holder node, part, value reference): parts of outside objects the body certainly replaced. */
    exacts: number; nexacts: number;
    writes: ASet; swrites: ASet; owrites: ASet; okeeps: ASet; gives: ASet;
    transfers: ASet; localFlow: ASet; fresh: ASet;
    /** Inputs exposed for writing to opaque methods by this body or its callees. */
    access: ASet;
    flags: number;
}

export function noFacts(): Facts {
    return {
        nodes: 0, nnodes: 0, edges: 0, nedges: 0, results: 0, nresults: 0, runs: 0, nruns: 0, needs: 0, nneeds: 0, lefts: 0, nlefts: 0,
        exacts: 0, nexacts: 0, writes: EMPTY, swrites: EMPTY, owrites: EMPTY, okeeps: EMPTY, gives: EMPTY,
        transfers: EMPTY, localFlow: EMPTY, access: EMPTY, fresh: EMPTY, flags: 0
    };
}

export const ROLE_RECEIVER = 0, ROLE_ARGUMENT = 1, ROLE_CAPTURE = 2, ROLE_OTHER = 3;

/** Who a diagnostic of a call names, and where it is placed. */
export interface Via {
    name: string | undefined;
    at: Operation | undefined;
    arg: Operation | undefined;
    role: number;
    typed: boolean;
    line: number;
    col: number;
}

/**
 * The place facts are applied at: the operation, the values of its list (`values`: the index of the
 * first value in the walked body's pool, -1 for none), the target's name, its `mut` parameters,
 * and the keys of the objects it makes.
 */
export interface Site {
    o: Operation | undefined;
    at: number;
    values: number;
    name: string | undefined;
    mut: bigint;
    constrained: boolean;
    type: number;
    salt: number;
    held: number;
    keyall: boolean;
    several: boolean;
    /** The resumed instance is one id for several instances. */
    instances?: boolean;
    pending?: FactEdge[];
    resume?: boolean;
}

export function heldKey(inst: number): number { return (INT32_MIN / 2) - inst; }
export function heldInst(key: number): number { return (INT32_MIN / 2) - key; }

export interface Effects { writes: ASet; qfirst: number; qn: number; need: boolean; stores: boolean; captures: boolean; qualified: boolean; limited: boolean }

export interface QMemo { key: number; grow: number; body: number; scope: number; writes: ASet; need: boolean; qfrom: number; qto: number; res: number; nres: number; limited: boolean }

export const IN_PARENT = 0, IN_CHILD = 1, IN_OWNER = 2;

export const OP_LOOP = 1, OP_SURE = 2;

export interface Level { body: number; nargs: number; query: boolean; fn: number; args: number; recv: ASet }

/** The rules of the analysis, in the order of the compiler's table (`tc_diag_table.h`), which sorts its diagnostics. */
export enum Rule { TYPE_MISMATCH, CONST_WRITE, CONST_ESCAPE, INDIRECT_WRITE, FLOW, FRESH, SHARED_WRITE, PAYLOAD_ESCAPE }

/** Each rule: its name, the compiler's code, the language server's code for the same rule, and whether it is a warning. */
export const RULES: Record<Rule, { name: string; compiler: string; server: string; warning?: boolean }> = {
    [Rule.TYPE_MISMATCH]: { name: 'type.mismatch', compiler: 'TCE30001', server: 'TCE007' },
    [Rule.CONST_WRITE]: { name: 'mutability.const-write', compiler: 'TCE30002', server: 'TCE481' },
    [Rule.CONST_ESCAPE]: { name: 'mutability.const-escape', compiler: 'TCE30004', server: 'TCE195' },
    [Rule.INDIRECT_WRITE]: { name: 'mutability.indirect-write', compiler: 'TCW30802', server: 'TCW30802', warning: true },
    [Rule.FLOW]: { name: 'mutability.outward-flow', compiler: 'TCE30019', server: 'TCE30019' },
    [Rule.FRESH]: { name: 'mutability.freshness', compiler: 'TCE30020', server: 'TCE30020' },
    [Rule.SHARED_WRITE]: { name: 'sharing.shared-write', compiler: 'TCE34009', server: 'TCE541' },
    [Rule.PAYLOAD_ESCAPE]: { name: 'shared.payload-escape', compiler: 'TCE34015', server: 'TCE509' }
};

export interface Diag { path: string; line: number; col: number; rule: Rule; msg: string }

export interface Stats {
    bodies: number; walks: number; rounds: number; applied: number;
    objects: number; edges: number; factNodes: number; factEdges: number;
    /** Bodies that reached the object limit: their new objects are one object. */
    folded: number;
    /** Reads past the depth limit of a parameter: answered with all it reaches. */
    deep: number;
    /** Function values run past the nesting limit: judged as an unknown target. */
    nested: number;
    /** Groups of recursive bodies stopped at the round limit: judged as unknown targets. */
    unsettled: number;
    /** Uses of a body whose facts are not there, outside its group: judged as unknown targets. */
    unready: number;
    /** Walks of the whole program repeated because the answer about every function value changed. */
    retried: number;
}

/** A growable list of 32-bit numbers with a length of its own, as the compiler's `AN_VEC(uint32_t)`. */
export class Vec {
    at = new Uint32Array(64);
    n = 0;

    room(k: number): void {
        if (this.n + k <= this.at.length) return;
        let c = this.at.length;
        while (c < this.n + k) c *= 2;
        const next = new Uint32Array(c);
        next.set(this.at.subarray(0, this.n));
        this.at = next;
    }

    push(x: number): void {
        if (this.n === this.at.length) this.room(1);
        this.at[this.n++] = x;
    }
}

/** A list of sets with a length of its own, used as a stack of frames (`sets`, `states`). */
export class Sets {
    at: ASet[] = [];
    n = 0;

    /** `n` empty sets at the end; the index of the first. */
    room(n: number): number {
        const at = this.n;
        for (let i = 0; i < n; i++) this.at[at + i] = EMPTY;
        this.n += n;
        return at;
    }

    push(s: ASet): void { this.at[this.n++] = s; }
}

/** 32-bit hash of three numbers, for the open tables of objects and edges. */
export function mix(a: number, b: number, c: number): number {
    let h = Math.imul(a ^ 0x9E3779B9, 0x85EBCA6B) ^ Math.imul(b ^ 0xC2B2AE35, 0x27D4EB2F) ^ Math.imul(c ^ 0x165667B1, 0x9E3779B1);
    h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12;
    return h >>> 0;
}

/** A key of 53 bits built from numbers, for the tables of applications and queries. */
export class Key {
    private h1 = 0x811C9DC5;
    private h2 = 0x01000193;

    add(x: number): this {
        this.h1 = Math.imul(this.h1 ^ (x | 0), 0x01000193);
        this.h2 = Math.imul(this.h2 ^ ((x / 0x100000000) | 0) ^ (x | 0), 0x5BD1E995) ^ (this.h2 >>> 13);
        return this;
    }

    big(x: bigint): this { return this.add(Number(x & 0xFFFFFFFFn)).add(Number(x >> 32n)); }

    value(): number { return (this.h1 >>> 0) * 0x200000 + ((this.h2 >>> 0) & 0x1FFFFF); }
}
