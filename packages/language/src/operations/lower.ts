/**
 * The lowering step, port of the compiler's `tc_ops.c`: the body table, slots, names, lists
 * and the driver. Every body of a program becomes one flat list of operations; the rows of
 * `analysis-rules.md` section 3 are in `expressions.ts`, `calls.ts` and `statements.ts`.
 */

import { CstUtils, GrammarUtils, isLeafCstNode, type AstNode, type LangiumDocument } from 'langium';
import type { Position } from 'vscode-languageserver-types';
import { isParenthesized } from '../typing/parentheses.js';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import { isFunctionType, type TypeDescription } from '../typing/type-c-types.js';
import {
    BodyFlag, BodyKind, ContractFlag, ContractKind, mutBit, NONE, Op, SlotFlag, SlotKind, Target, TypeKind,
    type Bindings, type Contract, type Global, type Lowered, type Operation, type Param, type Slot
} from './form.js';
import { Facts, type Method } from './facts.js';
import { Sems } from './sem.js';
import { fieldRead, lowerExpr, readPart, restArray, restStruct } from './expressions.js';
import { lowerStmt } from './statements.js';
import { publish, typeEntry, typesFinish } from './types.js';
import { registerInstances } from './instances.js';
import { OpFlag, Part } from './form.js';

interface Bind { name: string | undefined; slot: number; key: AstNode | undefined }

/**
 * Checked copies of generic code whose own check fails, by the key of their generic code (the
 * function, or the method's header) and their type arguments (`instanceKey`).
 */
export type FailedCopies = ReadonlyMap<AstNode, ReadonlySet<string>>;

/** The join of a value that comes out of a branch: one temporary slot per part that holds an object. */
export interface Join { first: number; n: number; parts: readonly TypeDescription[] | undefined }

/** The state of one body being lowered; a function value is lowered on top of the body around it. */
export interface Ctx {
    up: Ctx | undefined;
    body: number;
    ops: Operation[];
    pool: number[];
    names: string[];
    nameAt: Map<string, number>;
    slots: Slot[];
    types: number[];
    masks: bigint[];
    bind0: number;
    nvalues: number;
    loop: number;
    block: number;
    result: Join | undefined;
    selfOuter: number;
    node: AstNode | undefined;
    method: Method | undefined;
    owner: ast.TypeDeclaration | undefined;
    impl: ast.TypeDeclaration | undefined;
    binding: ast.ClassImplementationMethodDecl | undefined;
    bindings: Bindings | undefined;
}

const OPS_THIS = 'this';

export class Lowerer {
    readonly sems: Sems;
    readonly facts: Facts;
    readonly p: Lowered;
    tmp: number[] = [];
    binds: Bind[] = [];
    cur!: Ctx;
    private readonly map = new Map<unknown, Map<unknown, number>>();
    /** The key of each checked copy registered, by body: its generic code and its type arguments. */
    private readonly copies = new Map<number, { key: AstNode; key2: string }>();
    private readonly documents = new Set<LangiumDocument>();
    /** The result type of a call whose value is not used (`ops_void`), and of `&&` and `||`. */
    readonly void: TypeDescription;
    readonly bool: TypeDescription;

    /** `failed`: the checked copies left out, as the compiler's checker drops a copy whose own check fails. */
    constructor(readonly services: TypeCServices, readonly document: LangiumDocument, private readonly failed: FailedCopies = new Map()) {
        this.sems = new Sems(services);
        this.facts = new Facts(services, this.sems);
        this.void = services.typing.TypeFactory.createVoidType();
        this.bool = services.typing.TypeFactory.createBoolType();
        this.p = { bodies: [], contracts: [], globals: [], gfns: [], types: [], nops: 0, unhandled: 0, reports: [], typeFaults: [], genericUses: Array(BodyKind.DEFAULT + 1).fill(0) };
    }

    // ---- the map: a declaration, method, parameter or attribute to its body ----

    mapGet(key: unknown, key2?: unknown): number {
        return key === undefined ? NONE : this.map.get(key)?.get(key2) ?? NONE;
    }

    mapPut(key: unknown, value: number, key2?: unknown): void {
        let m = this.map.get(key);
        if (!m) { m = new Map(); this.map.set(key, m); }
        m.set(key2, value);
    }

    /** Whether the checked copy of `key` for the type arguments `key2` is left out. */
    isFailedCopy(key: AstNode, key2: string): boolean {
        return this.failed.get(key)?.has(key2) ?? false;
    }

    /** The copies left out so far, with the checked copies `bodies` added. */
    failedCopies(bodies: Iterable<number>): FailedCopies {
        const out = new Map<AstNode, Set<string>>([...this.failed].map(([key, set]) => [key, new Set(set)]));
        for (const id of bodies) {
            const copy = this.copies.get(id);
            if (!copy) continue;
            const set = out.get(copy.key) ?? new Set<string>();
            set.add(copy.key2);
            out.set(copy.key, set);
        }
        return out;
    }

    // ---- reports ----

    unhandled(node: string, form: string, at: AstNode | undefined): void {
        this.p.unhandled++;
        const body = this.cur ? this.p.bodies[this.cur.body] : undefined;
        this.p.reports.push(`unhandled: ${node}/${form} at ${body ? baseName(body.path) : '?'}:${at ? lineOf(at) : 0}`);
    }

    // ---- operations, values, names ----

    emit(kind: Op, at: { line: number; col: number }): Operation {
        const o: Operation = { kind, part: 0, flags: 0, line: at.line, col: at.col, res: NONE, a: NONE, b: NONE, ref: 0, args: 0 };
        this.cur.ops.push(o);
        return o;
    }

    value(): number { return this.cur.nvalues++; }

    /** The result of a call, run, resume, await or yield: one value, or one per part of a tuple. */
    result(o: Operation, t: TypeDescription | undefined): number {
        const parts = t ? this.sems.tuple(t) : undefined;
        if (parts) {
            const n = parts.length, first = this.cur.nvalues, mark = this.mark();
            this.cur.nvalues += n;
            o.res = first; o.b = n;
            for (let k = 0; k < n; k++) {
                this.typed(first + k, parts[k]);
                this.push(this.sems.plain(parts[k]) ? NONE : first + k);
            }
            return this.pack(mark);
        }
        o.b = 1;
        if (this.sems.plain(t)) return NONE;
        o.res = this.value();
        this.typed(o.res, t);
        return o.res;
    }

    name(s: string): number {
        const c = this.cur;
        const at = c.nameAt.get(s);
        if (at !== undefined) return at;
        c.names.push(s);
        c.nameAt.set(s, c.names.length - 1);
        return c.names.length - 1;
    }

    // ---- lists and packs (several values of a tuple) ----

    mark(): number { return this.tmp.length; }
    push(v: number): void { this.tmp.push(v); }

    private poolTake(mark: number): number {
        const items = this.tmp.splice(mark);
        const pool = this.cur.pool, at = pool.length;
        pool.push(items.length, ...items);
        return at;
    }

    list(mark: number): number { return this.tmp.length === mark ? 0 : this.poolTake(mark); }
    pack(mark: number): number { return -(this.poolTake(mark) + 2); }
    packN(v: number): number { return this.cur.pool[-(v + 2)]; }
    packAt(v: number, k: number): number { return this.cur.pool[-(v + 2) + 1 + k]; }

    part(v: number, k: number, at?: AstNode): number {
        if (isPack(v)) return k < this.packN(v) ? this.packAt(v, k) : NONE;
        if (v !== NONE) this.unhandled('value', 'one value where several are taken apart', at);
        return NONE;
    }

    // ---- slots and names ----

    private slotIn(c: Ctx, kind: SlotKind, name: string | undefined, flags: number, line: number): number {
        c.slots.push({ name, kind, flags, type: NONE, outer: NONE, line });
        return c.slots.length - 1;
    }

    slot(kind: SlotKind, name: string | undefined, flags: number, line: number): number {
        return this.slotIn(this.cur, kind, name, flags, line);
    }

    bindName(name: string | undefined, slot: number, key: AstNode | undefined): void {
        this.binds.push({ name, slot, key });
    }

    private resolve(c: Ctx, hi: number, name: string | undefined, key: AstNode | undefined): number {
        for (let i = hi - 1; i >= c.bind0; i--) {
            const b = this.binds[i];
            if (key ? b.key === key : !b.key && b.name === name) return b.slot;
        }
        if (!c.up) return NONE;
        const outer = this.resolve(c.up, c.bind0, name, key);
        if (outer < 0) return NONE;
        for (let i = 0; i < c.slots.length; i++) {
            const s = c.slots[i];
            if ((s.kind === SlotKind.CAPTURE || s.kind === SlotKind.SELF) && s.outer === outer) return i;
        }
        const from = c.up.slots[outer];
        const slot = this.slotIn(c, outer === c.selfOuter ? SlotKind.SELF : SlotKind.CAPTURE, from.name,
            from.flags & (SlotFlag.CONST | SlotFlag.CONST_TYPE | SlotFlag.PLAIN | SlotFlag.NO_WRITE), from.line);
        c.slots[slot].type = from.type;
        c.slots[slot].outer = outer;
        return slot;
    }

    find(name: string | undefined, key?: AstNode): number {
        const s = key ? this.resolve(this.cur, this.binds.length, name, key) : NONE;
        return s >= 0 || !name ? s : this.resolve(this.cur, this.binds.length, name, undefined);
    }

    get(slot: number, at: { line: number; col: number }): number {
        if (this.cur.slots[slot].flags & SlotFlag.PLAIN) return NONE;
        const o = this.emit(Op.GET, at);
        o.a = slot;
        return o.res = this.value();
    }

    set(slot: number, v: number, at: { line: number; col: number }, node?: AstNode): void {
        if (v === NONE || slot < 0) return;
        if (isPack(v)) { this.unhandled('value', 'several values bound to one name', node); return; }
        const o = this.emit(Op.SET, at);
        o.a = slot; o.b = v;
    }

    clear(slot: number, at: { line: number; col: number }): void {
        this.emit(Op.SET, at).a = slot;
    }

    declare(name: string | undefined, flags: number, v: number, at: { line: number; col: number }, node?: AstNode): number {
        if (!name || name === '_') return NONE;
        const slot = this.slot(SlotKind.LOCAL, name, flags, at.line);
        this.bindName(name, slot, undefined);
        this.set(slot, v, at, node);
        return slot;
    }

    joinNew(t: TypeDescription | undefined): Join {
        const parts = t ? this.sems.tuple(t) : undefined;
        if (parts) {
            const j: Join = { first: NONE, n: 0, parts };
            for (const m of parts) {
                if (this.sems.plain(m)) continue;
                const s = this.slot(SlotKind.TEMP, undefined, 0, 0);
                if (!j.n++) j.first = s;
            }
            return j;
        }
        if (this.sems.plain(t)) return { first: NONE, n: 0, parts: undefined };
        return { first: this.slot(SlotKind.TEMP, undefined, 0, 0), n: 1, parts: undefined };
    }

    joinSet(j: Join, v: number, at: { line: number; col: number }, node?: AstNode): void {
        if (!j.parts) { if (j.n) this.set(j.first, v, at, node); return; }
        for (let k = 0, s = j.first; k < j.parts.length; k++)
            if (!this.sems.plain(j.parts[k])) this.set(s++, this.part(v, k, node), at, node);
    }

    joinGet(j: Join, at: { line: number; col: number }): number {
        if (!j.parts) return j.n ? this.get(j.first, at) : NONE;
        const mark = this.mark();
        for (let k = 0, s = j.first; k < j.parts.length; k++)
            this.push(this.sems.plain(j.parts[k]) ? NONE : this.get(s++, at));
        return this.pack(mark);
    }

    // ---- blocks ----

    open(kind: Op, at: { line: number; col: number }): number {
        const o = this.emit(kind, at);
        const i = this.cur.ops.length - 1;
        o.b = i;
        return i;
    }

    private linkTo(open: number, kind: Op): void {
        const ops = this.cur.ops, first = ops[open];
        this.emit(kind, first);
        const at = ops.length - 1;
        ops[first.b].a = at;
        first.b = at;
    }

    next(open: number, kind: Op): void { this.linkTo(open, kind); }
    close(open: number): void { this.linkTo(open, Op.END); }

    // ---- value types and masks ----

    typed(v: number, t: TypeDescription | undefined): void {
        if (v < 0 || !t) return;
        const types = this.cur.types;
        while (types.length <= v) types.push(NONE);
        if (types[v] < 0) types[v] = typeEntry(this, this.instance(t));
    }

    mask(mask: bigint): number {
        const masks = this.cur.masks;
        if (!mask) return 0;
        for (let i = 1; i < masks.length; i++) if (masks[i] === mask) return i;
        if (!masks.length) masks.push(0n);
        masks.push(mask);
        return masks.length - 1;
    }

    /** A type of the tree read in this body: the type parameters of a checked copy are put in. */
    instance(t: TypeDescription): TypeDescription {
        const b = this.currentBindings();
        return b && b.size ? this.services.typing.TypeUtils.substituteGenericBindings(t, b) : t;
    }

    /** The type parameters bound in the body being lowered: of a checked copy. */
    currentBindings(): Bindings | undefined {
        for (let c: Ctx | undefined = this.cur; c; c = c.up) if (c.bindings) return c.bindings;
        return undefined;
    }

    /** The type of a node in this body. */
    type(node: AstNode | undefined): TypeDescription | undefined {
        if (!node) return undefined;
        if (ast.isThisExpression(node)) { const own = this.thisType(); if (own) return own; }
        if (ast.isArrayConstructionExpression(node) && !node.values?.length) {
            const f = this.services.typing.TypeFactory;
            return f.createArrayType(f.createNeverType(node), node);
        }
        try {
            const t = this.services.typing.TypeProvider.getType(node);
            return t.kind === 'error' ? t : this.instance(t);
        } catch {
            this.p.typeFaults.push(`${baseName(this.facts.pathOf(node))}:${lineOf(node)}: ${node.$type}`);
            return this.declaredResult(node);
        }
    }

    /** `this` in a method of a generic class: the class with its type parameters (`Box<T>`), put in for a checked copy. */
    private thisType(): TypeDescription | undefined {
        let c: Ctx | undefined = this.cur;
        while (c && !c.method && c.up) c = c.up;
        const d = c?.owner;
        if (!c?.method || c.impl || !d || !d.genericParameters.length || this.sems.declKind(d) !== 'class') return undefined;
        const args = d.genericParameters.map(g => this.services.typing.TypeProvider.getType(g));
        return this.instance(this.services.typing.TypeFactory.createReferenceType(d, args, d));
    }

    /** Where the server cannot type a call of a named function: the result type its declaration writes. */
    private declaredResult(node: AstNode): TypeDescription | undefined {
        if (!ast.isFunctionCall(node) || !ast.isQualifiedReference(node.expr)) return undefined;
        const d = this.facts.ref(node.expr);
        if (!ast.isFunctionDeclaration(d)) return undefined;
        try {
            const ft = this.services.typing.TypeProvider.getType(d);
            return isFunctionType(ft) && !mentions(ft.returnType) ? this.instance(ft.returnType) : undefined;
        } catch { return undefined; }
    }

    /** Whether a node's type, as the tree types it, is a type parameter that this checked copy binds. */
    private rebound(node: AstNode | undefined): boolean {
        if (!node || !this.currentBindings()?.size) return false;
        const t = this.sems.bare(this.services.typing.TypeProvider.getType(node));
        return !!t && t.kind === 'generic';
    }

    /**
     * The operator method of a binary, compound assignment or index node. In a checked copy an
     * operand typed by a type parameter is read with its type argument, as the checker reads it.
     */
    selected(node: AstNode, operand: AstNode | undefined, op: string, arity: number): Method | undefined {
        if (!this.rebound(operand)) return this.facts.selected(node);
        const t = this.type(operand);
        const ms = t ? this.services.typing.TypeProvider.operatorMethodsOf(this.sems.bare(t) ?? t, op) : [];
        return this.facts.methodOfType(ms.find(m => m.parameters.length === arity));
    }

    /** The method a call calls; in a checked copy, a method of a type parameter's receiver is found on its type argument. */
    callMethod(call: ast.FunctionCall): { method: Method | undefined; viaCallee: boolean } {
        const found = this.facts.callMethod(call);
        if (!ast.isMemberAccess(call.expr) && this.rebound(call.expr)) {
            const t = this.type(call.expr);
            const ms = t ? this.services.typing.TypeProvider.operatorMethodsOf(this.sems.bare(t) ?? t, '()') : [];
            const m = this.facts.methodOfType(ms.find(x => x.parameters.length === call.args.length) ?? ms[0]);
            return m ? { method: m, viaCallee: false } : found;
        }
        if (!ast.isMemberAccess(call.expr) || !this.rebound(call.expr.expr)) return found;
        const t = this.type(call.expr.expr);
        const ms = t ? this.services.typing.TypeProvider.operatorMethodsOf(this.sems.bare(t) ?? t, call.expr.element.$refText) : [];
        const m = this.facts.methodOfType(ms.find(x => x.parameters.length >= call.args.length && call.args.length >= x.parameters.filter(p => !p.hasDefault).length));
        return m ? { method: m, viaCallee: true } : found;
    }

    /** Whether the outermost body has type parameters of its own (`TC_BODYF_GENERIC`). */
    inGeneric(): boolean {
        let c = this.cur;
        while (c.up) c = c.up;
        return (this.p.bodies[c.body].flags & BodyFlag.GENERIC) !== 0;
    }

    targetUsed(o: Operation): void {
        if (o.part !== Target.BODY) return;
        const t = this.p.bodies[o.ref];
        if (!(t.flags & BodyFlag.GENERIC) || this.inGeneric()) return;
        o.flags |= OpFlag.GENERIC;
        this.p.genericUses[t.kind]++;
    }

    // ---- contracts and globals ----

    contract(kind: ContractKind, owner: ast.TypeDeclaration | undefined, method: Method | undefined, fn: AstNode | undefined,
        iface: TypeDescription | undefined, label: string): number {
        const key = method ? method.header : fn;
        if (kind !== ContractKind.INTERFACE) iface = undefined;
        const ikey = iface ? this.sems.text(iface) : undefined;
        const at = this.mapGet(key, ikey);
        if (at >= 0) return at;
        const params = method ? method.params : this.facts.paramsOf(fn);
        let inputs: number[] | undefined;
        if (iface && method) {
            const methods = this.services.typing.TypeProvider.operatorMethodsOf(this.sems.bare(iface) ?? iface, method.names[0]);
            const signature = methods.find(m => this.facts.methodOfType(m)?.header === method.header);
            inputs = signature?.parameters.map(p => typeEntry(this, p.type));
        }
        const receiver = !!method && kind !== ContractKind.EXTERN && !method.isStatic;
        let mut = 0n;
        params.forEach((p, i) => { if (p.isMut && !p.constType) mut |= mutBit(i); });
        const c: Contract = {
            kind, owner, node: (method ? method.header : fn)!, name: method ? method.names[0] : fn && 'name' in fn && typeof fn.name === 'string' ? fn.name : '',
            label, nparams: params.length, mut, iface, inputs, through: iface ? this.sems.text(iface) : undefined, fits: [],
            flags: (method?.isPure ? ContractFlag.PURE : 0) | (method?.isStatic ? ContractFlag.STATIC : 0) | (receiver ? ContractFlag.RECEIVER : 0)
        };
        this.p.contracts.push(c);
        this.mapPut(key, this.p.contracts.length - 1, ikey);
        return this.p.contracts.length - 1;
    }

    private globalAdd(key: AstNode, owner: AstNode | undefined, name: string): number {
        const g: Global = { name, owner, node: key, body: NONE, fns: 0, nfns: 0, open: false };
        this.p.globals.push(g);
        this.mapPut(key, this.p.globals.length - 1);
        return this.p.globals.length - 1;
    }

    // ---- the body table ----

    private bodyAdd(kind: BodyKind, flags: number): number {
        this.p.bodies.push({
            kind, flags, parent: NONE, rank: 0, name: '', mname: undefined, path: '', src: '', line: 0, col: 0, origin: NONE, rconst: 0,
            node: undefined, owner: undefined, impl: undefined, binding: undefined, params: [], fnValue: false, targs: [], bindings: undefined,
            ops: [], pool: [], slots: [], receiver: NONE, ncaptures: 0, names: [], nvalues: 0, types: [], masks: []
        });
        return this.p.bodies.length - 1;
    }

    private pathOf(node: AstNode | undefined): string {
        return node ? this.facts.pathOf(node) : this.document.uri.fsPath;
    }

    /** The default arguments of a declaration that are no literal: one body each. */
    defaults(params: readonly Param[], owner: number): void {
        for (const p of params) {
            if (literal(p.def) || this.mapGet(p.node) >= 0) continue;
            const id = this.bodyAdd(BodyKind.DEFAULT, 0);
            const b = this.p.bodies[id], o = owner >= 0 ? this.p.bodies[owner] : undefined;
            b.parent = owner; b.node = p.def;
            b.path = o ? o.path : this.pathOf(p.node); b.src = o ? o.src : b.path;
            ({ line: b.line, col: b.col } = posOf(p.def!));
            b.owner = o?.owner;
            b.name = o ? `${o.name}.${p.name}=` : `${p.name}=`;
            this.mapPut(p.node, id);
        }
    }

    /** A function: its body, or (no body) the bodies of its defaults. */
    regFn(d: ast.FunctionDeclaration, original?: ast.FunctionDeclaration, targs: readonly TypeDescription[] = [], bindings?: Bindings): number {
        const key = original ?? d, key2 = original ? instanceKey(targs, this.sems) : undefined;
        const known = this.mapGet(key, key2);
        if (known >= 0) return known;
        const params = this.facts.paramsOf(d);
        if (!d.body && !d.expr) { this.defaults(params, NONE); return NONE; }
        const flags = (d.fnType === 'cfn' ? BodyFlag.CORO : 0) | (d.genericParameters.length && !original ? BodyFlag.GENERIC : 0) | (original ? BodyFlag.INSTANCE : 0);
        const id = this.bodyAdd(BodyKind.FN, flags);
        const b = this.p.bodies[id];
        b.node = d; b.path = b.src = this.pathOf(d); ({ line: b.line, col: b.col } = posOf(d));
        b.params = params; b.targs = targs; b.bindings = bindings;
        b.origin = original ? this.mapGet(original) : NONE;
        b.rconst = this.resultConst(d.header?.returnType, d, bindings);
        b.name = `${this.sems.declName(d)}${typeArgs(targs, this.sems)}`;
        this.mapPut(key, id, key2);
        if (original) this.copies.set(id, { key, key2: key2! });
        this.defaults(params, id);
        return id;
    }

    /** A method: its body for its class, or for the class that adopts its `impl` (`host`). */
    regMethod(owner: ast.TypeDeclaration | undefined, m: Method, original?: Method, targs: readonly TypeDescription[] = [],
        impl?: ast.TypeDeclaration, binding?: ast.ClassImplementationMethodDecl, bindings?: Bindings): number {
        const key = original ? original.header : m.header, key2 = original ? instanceKey(targs, this.sems) : impl ? owner : undefined;
        const known = this.mapGet(key, key2);
        if (known >= 0) return known;
        const kind = m.prototype ? BodyKind.PROTOTYPE : BodyKind.METHOD;
        const nc = owner ? owner.genericParameters.length : 0;
        const on = `${owner ? this.sems.declName(owner) : ''}${typeArgs(targs.slice(0, Math.min(targs.length, nc)), this.sems)}`;
        if (!m.code) { this.defaults(m.params, NONE); return NONE; }
        let flags = (m.isPure ? BodyFlag.PURE : 0) | (m.isStatic ? BodyFlag.STATIC : 0) |
            ((owner && owner.genericParameters.length) || m.generics.length || (impl && impl.genericParameters.length) ? BodyFlag.GENERIC : 0) |
            (original ? BodyFlag.INSTANCE : 0);
        if (original) flags &= ~BodyFlag.GENERIC;
        if (!m.isPure && !m.isStatic && owner && this.facts.answersPure(owner, m)) flags |= BodyFlag.PURE | BodyFlag.ANSWERS;
        const id = this.bodyAdd(kind, flags);
        const b = this.p.bodies[id];
        b.node = m.node; b.owner = owner; b.impl = impl; b.binding = binding; b.bindings = bindings;
        b.path = this.pathOf(impl ? owner : m.node); b.src = impl ? this.pathOf(impl) : b.path;
        ({ line: b.line, col: b.col } = methodPos(m));
        b.params = m.params; b.targs = targs; b.mname = m.names[0];
        b.origin = original ? this.mapGet(original.header) : NONE;
        b.rconst = this.resultConst(m.header.header?.returnType, m.header, bindings);
        b.name = `${on}.${m.names[0]}${typeArgs(targs.slice(Math.min(targs.length, nc)), this.sems)}`;
        this.mapPut(key, id, key2);
        if (original) this.copies.set(id, { key, key2: key2 as string });
        this.defaults(m.params, id);
        return id;
    }

    private resultConst(ret: ast.DataType | undefined, node: AstNode, bindings: Bindings | undefined): number {
        const ft = this.services.typing.TypeProvider.getType(node);
        let sem = isFunctionType(ft) ? ft.returnType : undefined;
        if (sem && bindings?.size) sem = this.services.typing.TypeUtils.substituteGenericBindings(sem, bindings);
        const parts = sem ? this.sems.tuple(sem) : undefined;
        let mask = ast.isConstType(ret) || (!!sem && !parts && this.sems.readonly(sem)) ? 1 : 0;
        if (ast.isTupleType(ret)) ret.types.forEach((t, i) => { if (i < 32 && ast.isConstType(t)) mask |= 1 << i; });
        parts?.forEach((t, i) => { if (i < 32 && this.sems.readonly(t)) mask |= 1 << i; });
        return mask >>> 0;
    }

    private regBundles(d: ast.TypeDeclaration, cls: ast.ClassType): void {
        for (const clause of cls.implementations) {
            const impl = clause.type?.field?.ref;
            if (!ast.isTypeDeclaration(impl) || !ast.isImplementationType(impl.definition)) continue;
            for (const cm of impl.definition.methods) {
                const m = this.facts.method(cm.method);
                if (m && !this.facts.overridden(cls, m)) this.regMethod(d, m, undefined, [], impl, clause);
            }
        }
    }

    private regInit(kind: BodyKind, owner: ast.TypeDeclaration | undefined, node: AstNode, at: AstNode, rank: number, name: string, nth: number): number {
        const id = this.bodyAdd(kind, kind === BodyKind.ATTR && owner?.genericParameters.length ? BodyFlag.GENERIC : 0);
        const b = this.p.bodies[id];
        b.owner = owner; b.node = node; b.rank = rank;
        b.path = b.src = this.pathOf(owner ?? node);
        ({ line: b.line, col: b.col } = posOf(at));
        if (kind === BodyKind.STATIC_BLOCK) b.name = `${this.sems.declName(owner!)}.static#${nth}`;
        else if (owner && kind !== BodyKind.GLOBAL) b.name = `${this.sems.declName(owner)}.${name}=`;
        else b.name = `${name}=`;
        return id;
    }

    regType(d: ast.TypeDeclaration): void {
        const t = d.definition;
        if (!ast.isClassType(t) && !ast.isImplementationType(t) && !ast.isInterfaceType(t)) return;
        if (this.mapGet(t) >= 0) return;
        this.mapPut(t, 0);
        if (!ast.isImplementationType(t)) {
            for (const member of ast.isClassType(t) ? t.methods.map(m => m.method) : t.methods) {
                const m = this.facts.method(member);
                if (m) this.regMethod(d, m);
            }
        }
        if (ast.isClassType(t)) this.regBundles(d, t);
        if (!ast.isClassType(t)) return;
        for (const a of t.attributes) {
            if (this.mapGet(a) >= 0) continue;
            if (a.isStatic) {
                const g = this.globalAdd(a, d, `${this.sems.declName(d)}.${a.name}`);
                if (literal(a.initializer)) continue;
                this.p.globals[g].body = this.p.bodies.length;
                this.regInit(BodyKind.STATIC_ATTR, d, a, a.initializer!, this.facts.rank(a), a.name, 0);
            } else if (!literal(a.initializer)) {
                this.mapPut(a, this.p.bodies.length);
                this.regInit(BodyKind.ATTR, d, a, a.initializer!, 0, a.name, 0);
            }
        }
        t.staticBlock.forEach((block, i) => this.regInit(BodyKind.STATIC_BLOCK, d, block, block, 0, '', i));
    }

    private regLet(s: ast.VariableDeclarationStatement): void {
        for (const v of s.declarations.variables) {
            if (this.mapGet(v) >= 0) continue;
            const ns = this.facts.namespacePrefix(s);
            const elements = this.facts.destructured(v);
            const name = elements ? '(pattern)' : v.name;
            const g = this.globalAdd(v, undefined, `${ns}${name}`);
            const body = literal(v.initializer) ? NONE : this.p.bodies.length;
            for (const e of elements ?? []) {
                if (!e.name || e.name === '_') continue;
                const k = this.globalAdd(e, undefined, `${ns}${e.name}`);
                this.p.globals[k].body = body;
            }
            this.p.globals[g].body = body;
            if (body < 0) continue;
            this.regInit(BodyKind.GLOBAL, undefined, v, v.initializer!, this.facts.rank(v), `${ns}${name}`, 0);
        }
    }

    regDecl(d: AstNode): void {
        if (ast.isFunctionDeclaration(d)) this.regFn(d);
        else if (ast.isTypeDeclaration(d)) this.regType(d);
        else if (ast.isVariableDeclarationStatement(d)) this.regLet(d);
        else if (ast.isStructPrototypeDeclaration(d)) {
            const target = ast.isTypeDeclaration(d.target?.ref) ? d.target.ref : undefined;
            for (const cm of d.methods) { const m = this.facts.method(cm.method); if (m) this.regMethod(target, m); }
        } else if (ast.isNamespaceDecl(d)) for (const sub of d.definitions) this.regDecl(sub);
    }

    // ---- lowering one body ----

    private begin(body: number): Ctx {
        const c: Ctx = {
            up: this.cur, body, ops: [], pool: [0], names: [], nameAt: new Map(), slots: [], types: [], masks: [],
            bind0: this.binds.length, nvalues: 0, loop: NONE, block: NONE, result: undefined, selfOuter: NONE,
            node: undefined, method: undefined, owner: undefined, impl: undefined, binding: undefined, bindings: undefined
        };
        this.cur = c;
        return c;
    }

    /** Refine open inputs only when all typed reads agree (slots_typed). */
    private slotsTyped(c: Ctx): void {
        const reads = new Map<number, number>();
        for (const o of c.ops) {
            if (o.kind !== Op.GET || !(c.slots[o.a].flags & SlotFlag.NO_WRITE)) continue;
            const t = c.types[o.res] ?? NONE;
            if (t >= 0) reads.set(o.a, (reads.get(o.a) ?? t) === t ? t : NONE);
        }
        for (const [i, t] of reads) {
            if (t < 0) continue;
            const slot = c.slots[i];
            if (this.p.types[t].kind === TypeKind.FUNCTION) slot.flags &= ~SlotFlag.NO_WRITE;
            else if (this.p.types[slot.type]?.kind === TypeKind.OPEN) slot.type = t;
        }
    }

    private end(c: Ctx): void {
        this.slotsTyped(c);
        const b = this.p.bodies[c.body];
        b.ops = c.ops; b.pool = c.pool; b.names = c.names; b.slots = c.slots;
        b.ncaptures = c.slots.filter(s => s.kind === SlotKind.CAPTURE).length;
        b.nvalues = c.nvalues;
        b.types = Array.from({ length: c.nvalues }, (_, i) => c.types[i] ?? NONE);
        b.masks = c.masks;
        b.flags |= BodyFlag.DONE;
        this.p.nops += b.ops.length;
        this.binds.length = c.bind0;
        this.cur = c.up!;
    }

    ret(v: number, at: { line: number; col: number }): void {
        const mark = this.mark();
        if (isPack(v)) for (let k = 0; k < this.packN(v); k++) this.push(this.packAt(v, k));
        const list = this.list(mark);
        const o = this.emit(Op.RETURN, at);
        if (isPack(v)) o.args = list; else o.a = v;
    }

    private lowerFunction(id: number, selfOuter: number): void {
        const b = this.p.bodies[id];
        const c = this.begin(id);
        const node = b.node;
        const m = ast.isClassMethod(node) || ast.isMethodHeader(node) ? this.facts.method(ast.isClassMethod(node) ? node.method : node) : undefined;
        c.selfOuter = selfOuter;
        c.node = node; c.method = m; c.owner = declOf(b.owner); c.impl = declOf(b.impl);
        c.binding = ast.isClassImplementationMethodDecl(b.binding) ? b.binding : undefined; c.bindings = b.bindings;
        const { block, value } = this.facts.code(node);
        if (m && !m.isStatic) {
            const s = this.slot(SlotKind.RECEIVER, OPS_THIS, 0, m.line);
            this.bindName(OPS_THIS, s, undefined);
            b.receiver = s;
        }
        for (const p of b.params) {
            const s = this.slot(SlotKind.PARAM, p.name, (p.isMut ? SlotFlag.MUT : 0) | (p.constType ? SlotFlag.CONST_TYPE : 0), b.line);
            if (!p.isMut) {
                const t = this.type(p.node);
                if (t && this.sems.hasConstView(t)) {
                    c.slots[s].flags |= SlotFlag.NO_WRITE;
                    c.slots[s].type = typeEntry(this, t);
                }
            }
            if (p.name) this.bindName(p.name, s, undefined);
        }
        if (block) lowerStmt(this, block);
        else if (value) this.ret(lowerExpr(this, value), posOf(value));
        this.end(c);
    }

    /** A function value (lambda, nested function, default of a nested function), lowered where it is met. */
    fn(kind: BodyKind, flags: number, d: ast.FunctionDeclaration | undefined, lambda: ast.LambdaExpression | undefined,
        def: Param | undefined, of: ast.FunctionDeclaration | undefined, selfOuter: number, at?: AstNode, pos?: { line: number; col: number }): number {
        const cfn = d ? d.fnType === 'cfn' : lambda ? lambda.fnType === 'cfn' : false;
        const id = this.bodyAdd(kind, flags | (cfn ? BodyFlag.CORO : 0) | (d?.genericParameters.length ? BodyFlag.GENERIC : 0));
        const b = this.p.bodies[id], up = this.p.bodies[this.cur.body];
        const where = def ? def.def! : at ?? lambda!;
        b.parent = this.cur.body; b.node = d ?? (def ? def.def : at ?? lambda); b.path = up.path; b.src = up.src; b.fnValue = true;
        b.owner = up.owner;
        b.rconst = d ? this.resultConst(d.header?.returnType, d, undefined) : lambda ? this.resultConst(lambda.header?.returnType, lambda, undefined) : 0;
        ({ line: b.line, col: b.col } = d ? posOf(d) : pos ?? posOf(where));
        b.params = d ? this.facts.paramsOf(d) : def ? [] : this.facts.paramsOf(at ?? lambda);
        if (d) b.name = `${up.name}.${d.name}`;
        else if (def) b.name = `${up.name}.${of!.name}.${def.name}=`;
        else b.name = `${up.name}.fn@${b.line}:${b.col}`;
        if (d) this.mapPut(d, id);
        this.lowerFunction(id, selfOuter);
        return id;
    }

    private lowerGlobal(id: number): void {
        const c = this.begin(id);
        const v = this.p.bodies[id].node;
        if (!(ast.isVariableDeclaration(v) || ast.isVariableDeclTupleDestructuring(v)) || !v.initializer) { this.end(c); return; }
        const init = v.initializer;
        const value = lowerExpr(this, init);
        const elements = this.facts.destructured(v);
        const at = posOf(init);
        if (!elements) this.publishKey(v, value, at, init);
        else {
            const t = this.type(init), elem = this.sems.elem(t);
            const kind = ast.isVariableDeclTupleDestructuring(v) ? '(' : ast.isVariableDeclArrayDestructuring(v) ? '[' : '{';
            const names = elements.map(e => e.originalName ?? e.name);
            elements.forEach((e, k) => {
                let part = NONE;
                if (kind === '(') part = this.part(value, k, init);
                else if (kind === '[') part = e.isSpread ? restArray(this, value, elem, init) : readPart(this, value, Part.ELEMENT, 0, elem, init);
                else part = e.isSpread ? restStruct(this, value, t, init, names, k) : fieldRead(this, value, t, names[k]!, undefined, init);
                if (e.name && e.name !== '_') this.publishKey(e, part, at, init);
            });
        }
        this.end(c);
    }

    private publishKey(key: AstNode, v: number, at: { line: number; col: number }, node: AstNode): void {
        const g = this.mapGet(key);
        if (g < 0) { this.unhandled('PUBLISH', 'a global that no declaration of the program holds', node); return; }
        publish(this, g, v, at);
    }

    private lowerInit(id: number): void {
        const c = this.begin(id);
        const b = this.p.bodies[id];
        c.owner = declOf(b.owner);
        const node = b.node;
        if (b.kind === BodyKind.STATIC_BLOCK) lowerStmt(this, node);
        else if (b.kind === BodyKind.STATIC_ATTR && ast.isClassAttributeDecl(node) && node.initializer) {
            this.publishKey(node, lowerExpr(this, node.initializer), posOf(node.initializer), node);
        } else {
            const e = ast.isClassAttributeDecl(node) ? node.initializer : node;
            if (e) this.ret(lowerExpr(this, e), posOf(e));
        }
        this.end(c);
    }

    private lowerBody(id: number): void {
        switch (this.p.bodies[id].kind) {
            case BodyKind.FN: case BodyKind.METHOD: case BodyKind.PROTOTYPE: this.lowerFunction(id, NONE); break;
            case BodyKind.GLOBAL: this.lowerGlobal(id); break;
            case BodyKind.ATTR: case BodyKind.STATIC_ATTR: case BodyKind.STATIC_BLOCK: case BodyKind.DEFAULT: this.lowerInit(id); break;
            case BodyKind.LAMBDA: case BodyKind.NESTED: break;
        }
    }

    /**
     * Lowers one body; where the server's typing throws inside it, the body is left empty and
     * the failure is counted as an unhandled form, so the editor keeps working.
     */
    private lowerSafely(id: number): void {
        const cur = this.cur, binds = this.binds.length, tmp = this.tmp.length;
        try {
            this.lowerBody(id);
        } catch (e) {
            this.cur = cur; this.binds.length = binds; this.tmp.length = tmp;
            const b = this.p.bodies[id];
            Object.assign(b, { ops: [], pool: [0], names: [], slots: [], ncaptures: 0, nvalues: 0, types: [], masks: [], receiver: NONE });
            b.flags |= BodyFlag.DONE;
            this.p.unhandled++;
            this.p.reports.push(`unhandled: BODY/the server's typing failed (${e instanceof Error ? e.message : String(e)}) at ${baseName(b.path)}:${b.line}`);
        }
    }

    /** Registers the declarations of another document of the program, when the program reaches it. */
    reach(node: AstNode): void {
        const doc = this.facts.documentOf(node);
        if (!doc || doc === this.document || this.documents.has(doc)) return;
        this.documents.add(doc);
        const root = doc.parseResult.value;
        if (ast.isModule(root)) for (const d of root.definitions ?? []) this.regDecl(d);
    }

    run(): Lowered {
        this.documents.add(this.document);
        const root = this.document.parseResult.value;
        this.guard('DECLARATIONS', () => { if (ast.isModule(root)) for (const d of root.definitions ?? []) this.regDecl(d); });
        this.guard('INSTANCES', () => registerInstances(this));
        for (let i = 0; i < this.p.bodies.length; i++)
            if (!(this.p.bodies[i].flags & BodyFlag.DONE)) this.lowerSafely(i);
        this.guard('TYPES', () => typesFinish(this));
        this.uniqueNames();
        return this.p;
    }

    /** A step of the driver; where the server's typing throws inside it, the failure is counted as an unhandled form. */
    private guard(step: string, run: () => void): void {
        try {
            run();
        } catch (e) {
            this.p.unhandled++;
            this.p.reports.push(`unhandled: ${step}/the server's typing failed (${e instanceof Error ? e.message : String(e)}) at ${baseName(this.document.uri.fsPath)}:0`);
        }
    }

    private uniqueNames(): void {
        const first = new Map<string, number>(), twice = new Set<number>();
        this.p.bodies.forEach((b, i) => {
            const f = first.get(b.name);
            if (f === undefined) first.set(b.name, i); else { twice.add(i); twice.add(f); }
        });
        for (const i of twice) this.p.bodies[i].name = `${this.p.bodies[i].name}@${this.p.bodies[i].line}`;
    }
}

export function isPack(v: number): boolean { return v < NONE; }

function mentions(t: TypeDescription): boolean {
    return t.kind === 'generic' || t.kind === 'error';
}

/** An initializer or default that is a literal needs no body (`ops_literal`). */
export function literal(e: AstNode | undefined): boolean {
    if (!e) return true;
    if (ast.isIntegerLiteral(e) || ast.isFloatingPointLiteral(e) || ast.isBooleanLiteral(e) || ast.isNullLiteral(e) ||
        ast.isStringLiteral(e) || ast.isBinaryStringLiteral(e)) return true;
    return ast.isUnaryExpression(e) && e.op === '-' && (ast.isIntegerLiteral(e.expr) || ast.isFloatingPointLiteral(e.expr));
}

/** A method is placed at its `fn` or `cfn`, after `pure`, `static` and the other words before it. */
function methodPos(m: Method): { line: number; col: number } {
    const k = keyword(m.header, m.header.isCoroutine ? 'cfn' : 'fn');
    return k ? { line: k.line + 1, col: k.character + 1 } : posOf(m.node);
}

function declOf(node: AstNode | undefined): ast.TypeDeclaration | undefined { return ast.isTypeDeclaration(node) ? node : undefined; }

/** The position of a node, 1-based, as the compiler gives it (`anchor`). */
export function posOf(node: AstNode): { line: number; col: number } {
    const r = anchor(node);
    return r ? { line: r.line + 1, col: r.character + 1 } : { line: 0, col: 0 };
}

/** The first token of a node, inside the parentheses around it. */
function start(node: AstNode): Position | undefined {
    const cst = node.$cstNode;
    if (!cst) return undefined;
    if (ast.isExpression(node) && isParenthesized(node)) {
        const first = CstUtils.streamCst(cst).find(n => isLeafCstNode(n) && !n.hidden && n.text !== '(');
        if (first) return first.range.start;
    }
    return cst.range.start;
}

function keyword(node: AstNode, text: string): Position | undefined {
    return GrammarUtils.findNodeForKeyword(node.$cstNode, text)?.range.start;
}

/**
 * The token the compiler's parser places an expression at (`tc_parse.c`): the `.` or `?.` of a
 * member, the callee of a call and the indexed value of an index, the left side of a binary
 * operator and of an assignment, the operator of `x++` and of `x!`, the type after `is` and `as`;
 * any other node at its first token.
 */
function anchor(node: AstNode): Position | undefined {
    if (ast.isMemberAccess(node)) return keyword(node, node.isNullable ? '?.' : '.') ?? start(node);
    if (ast.isFunctionCall(node) || ast.isIndexAccess(node) || ast.isIndexSet(node) || ast.isReverseIndexAccess(node) || ast.isReverseIndexSet(node))
        return anchor(node.expr);
    if (ast.isBinaryExpression(node)) return anchor(node.left);
    if (ast.isPostfixOp(node)) return keyword(node, node.op) ?? start(node);
    if (ast.isDenullExpression(node)) return keyword(node, '!') ?? start(node);
    if ((ast.isInstanceCheckExpression(node) || ast.isTypeCastExpression(node)) && node.destType) return start(node.destType);
    return start(node);
}

export function lineOf(node: AstNode): number { return posOf(node).line; }

export function baseName(path: string): string {
    const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return i >= 0 ? path.slice(i + 1) : path;
}

function typeArgs(targs: readonly TypeDescription[], sems: Sems): string {
    return targs.length ? `<${targs.map(t => sems.text(t)).join(', ')}>` : '';
}

/** The second key of a checked copy: its type arguments. */
export function instanceKey(targs: readonly TypeDescription[], sems: Sems): string {
    return `<${targs.map(t => sems.text(t)).join(', ')}>`;
}
