/**
 * Calls, `new`, `spawn` and the built-in methods (tables 3.1 and 3.5 of the analysis rules),
 * port of the compiler's `tc_ops_call.c`.
 */

import type { AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import { isClassType, isCoroutineType, isFunctionType, type TypeDescription } from '../typing/type-c-types.js';
import { ContractKind, mutBit, New, NONE, Op, OpFlag, Part, Target, type Param } from './form.js';
import type { Method } from './facts.js';
import { instanceKey, isPack, literal, posOf, type Lowerer } from './lower.js';
import { classArgs, functionArgs, methodArgs } from './instances.js';
import {
    base, builtinHolder, last, lowerExpr, make, openBranch, readPart, store, unionBound, write
} from './expressions.js';

type At = { line: number; col: number };

/** A call target: a body, a contract, an operator, an unknown method or a function value, with the parameters for defaults. */
export interface CallTarget { part: Target; ref: number; params: readonly Param[] }

// ---- targets ----

/** How a contract is printed: `interface I.m`, `declared C.m`, `extern lib.f`, `declared f`. */
export function contractLabel(L: Lowerer, kind: ContractKind, owner: AstNode | undefined, node: AstNode, m?: Method): string {
    const word = kind === ContractKind.INTERFACE ? 'interface' : kind === ContractKind.EXTERN ? 'extern' : 'declared';
    if (ast.isFFIMethodHeader(node)) return `${word} ${node.$container.name}.${node.name}`;
    const o = owner ?? m?.lexicalDecl;
    const name = m ? m.names[0] : 'name' in node && typeof node.name === 'string' ? node.name : '';
    return `${word} ${o ? `${L.sems.declName(o)}.` : ''}${name}`;
}

export function mentionsTypeParameter(L: Lowerer, t: TypeDescription): boolean {
    return L.services.typing.TypeUtils ? containsGeneric(t, 0) : false;
}

function containsGeneric(t: TypeDescription | undefined, depth: number): boolean {
    if (!t || depth > 12) return false;
    if (t.kind === 'generic') return true;
    for (const k of ['elementType', 'baseType', 'returnType', 'yieldType', 'valueType']) if (containsGeneric(typeIn(Reflect.get(t, k)), depth + 1)) return true;
    for (const k of ['types', 'elementTypes', 'genericArgs']) for (const m of listIn(Reflect.get(t, k))) if (containsGeneric(typeIn(m), depth + 1)) return true;
    for (const p of listIn(Reflect.get(t, 'parameters'))) if (containsGeneric(typeIn(typeof p === 'object' && p !== null ? Reflect.get(p, 'type') : undefined), depth + 1)) return true;
    return false;
}

function typeIn(v: unknown): TypeDescription | undefined { return isTypeLike(v) ? v : undefined; }

function isTypeLike(v: unknown): v is TypeDescription { return typeof v === 'object' && v !== null && 'kind' in v && typeof v.kind === 'string'; }

function listIn(v: unknown): readonly unknown[] {
    return Array.isArray(v) ? v : [];
}

/** The target of a named function: its body, the checked copy for the type arguments, or its contract (`ops_fn_target`). */
export function fnTarget(L: Lowerer, d: ast.FunctionDeclaration, at: AstNode, written: readonly ast.DataType[]): CallTarget {
    L.reach(d);
    const params = L.facts.paramsOf(d);
    if (d.body || d.expr) {
        const targs = functionArgs(L, d, at, written, L.currentBindings());
        const copy = targs ? L.mapGet(d, instanceKey(targs, L.sems)) : NONE;
        const id = copy >= 0 ? copy : L.mapGet(d);
        if (id >= 0) return { part: Target.BODY, ref: id, params };
    }
    return { part: Target.DECLARED, ref: L.contract(ContractKind.FN, undefined, undefined, d, undefined, contractLabel(L, ContractKind.FN, undefined, d)), params };
}

export function bindingsOf(generics: readonly ast.GenericType[], targs: readonly TypeDescription[]): Map<ast.GenericType, TypeDescription> {
    const m = new Map<ast.GenericType, TypeDescription>();
    generics.forEach((g, i) => { if (targs[i]) m.set(g, targs[i]); });
    return m;
}

/** The target of a method (`method_target`): the class's body, the copy for the type arguments, the adopting class's copy of an `impl` method, or a contract. */
function methodTarget(L: Lowerer, m: Method, recv: TypeDescription | undefined, at: AstNode | undefined): CallTarget {
    L.reach(m.node);
    const hasBody = m.code;
    const lexKind = L.sems.declKind(m.lexicalDecl);
    const cls = m.isStatic && lexKind !== 'impl' ? m.lexicalDecl : L.sems.decl(recv);
    if (hasBody && cls && m.lexicalDecl === cls && (cls.genericParameters.length || m.generics.length)) {
        const ca = cls.genericParameters.length ? classArgs(L, recv, cls) : [];
        const ma = methodArgs(L, m, at, t => L.instance(t));
        if (ca && ma && !ma.some(a => containsGeneric(a, 0))) {
            const id = L.mapGet(m.header, instanceKey([...ca, ...ma], L.sems));
            if (id >= 0) return { part: Target.BODY, ref: id, params: m.params };
        }
    }
    if (hasBody && lexKind === 'impl') {
        let host = cls;
        let c: typeof L.cur | undefined = L.cur;
        while (c && !c.impl) c = c.up;
        if ((!host || host === m.lexicalDecl) && c && c.impl === m.lexicalDecl) host = c.owner;
        const def = host?.definition;
        if (host && host !== m.lexicalDecl && ast.isClassType(def)) {
            for (const cm of def.methods) {
                const h = L.facts.method(cm.method);
                if (h && h.params.length === m.params.length && h.isStatic === m.isStatic && h.names.some(n => m.names.includes(n)))
                    return methodTarget(L, h, recv, undefined);
            }
        }
        const id = host ? L.mapGet(m.header, host) : NONE;
        if (id >= 0) return { part: Target.BODY, ref: id, params: m.params };
        return { part: Target.UNKNOWN, ref: L.name(m.names[0]), params: m.params };
    }
    if (hasBody) {
        const id = L.mapGet(m.header);
        if (id >= 0) return { part: Target.BODY, ref: id, params: m.params };
        return { part: Target.UNKNOWN, ref: L.name(m.names[0]), params: m.params };
    }
    const owner = m.lexicalDecl;
    const iface = L.sems.declKind(owner) === 'interface';
    const r = L.sems.bare(recv);
    const through = r && r.kind === 'generic' ? L.facts.bound(r) : r;
    const kind = iface ? ContractKind.INTERFACE : ContractKind.METHOD;
    return { part: Target.DECLARED, ref: L.contract(kind, owner, m, undefined, through, contractLabel(L, kind, owner, m.header, m)), params: m.params };
}

/** A default argument not written at a call: CALL of its body, or RUN of the function value a nested function keeps (`ops_default`). */
export function defaultArg(L: Lowerer, p: Param, at: AstNode): number {
    if (literal(p.def)) return NONE;
    const id = L.mapGet(p.node), slot = id < 0 ? L.find(undefined, p.node) : NONE;
    if (id < 0 && slot < 0) { L.unhandled('CALL', 'a default argument with no body', at); return NONE; }
    const fn = id < 0 ? L.get(slot, posOf(at)) : NONE;
    const o = L.emit(id < 0 ? Op.RUN : Op.CALL, posOf(at));
    if (id < 0) o.a = fn; else { o.part = Target.BODY; o.ref = id; }
    return L.result(o, L.type(p.def));
}

/**
 * An array of read-only elements given to a parameter without `mut` is passed as a const value
 * (`const_elements`): the callee may not keep its elements where writes are allowed.
 */
function constElements(L: Lowerer, at: AstNode, t: CallTarget, mark: number): void {
    const args = ast.isFunctionCall(at) || ast.isNewExpression(at) ? at.args : undefined;
    if (!args) return;
    for (let i = 0; i < args.length && i < t.params.length && mark + i < L.tmp.length; i++) {
        const a = args[i];
        const v = L.tmp[mark + i];
        const type = L.type(a);
        if (v < 0 || t.params[i].isMut || L.sems.readonly(type) || !L.sems.holdsReadonly(type)) continue;
        const o = L.emit(Op.COPY, posOf(a));
        o.a = v; o.flags = OpFlag.CONST;
        o.res = L.value();
        L.typed(o.res, type);
        L.tmp[mark + i] = o.res;
    }
}

function emitCall(L: Lowerer, kind: Op, at: AstNode, t: CallTarget, recv: number, mark: number, result: TypeDescription | undefined): number {
    constElements(L, at, t, mark);
    for (let i = L.tmp.length - mark; i < t.params.length; i++) L.push(defaultArg(L, t.params[i], at));
    const list = L.list(mark);
    const o = L.emit(kind, posOf(at));
    o.part = t.part; o.ref = t.ref; o.a = recv; o.args = list;
    L.targetUsed(o);
    if (kind === Op.CALL) return L.result(o, result);
    o.res = L.value();
    L.typed(o.res, result);
    return o.res;
}

export function methodCall(L: Lowerer, at: AstNode, m: Method, recvType: TypeDescription | undefined, recv: number, mark: number,
    result: TypeDescription | undefined): number {
    return emitCall(L, Op.CALL, at, methodTarget(L, m, recvType, at), m.isStatic ? NONE : recv, mark, result);
}

function pushArgs(L: Lowerer, args: readonly ast.Expression[], callee?: AstNode): void {
    const header = ast.isFunctionDeclaration(callee) || ast.isMethodHeader(callee) ? callee.header : undefined;
    const group = header?.restGroups?.[0]?.params.length ?? 0;
    const fixed = header ? header.args.length : args.length;
    for (const a of group ? args.slice(0, fixed) : args) {
        const v = lowerExpr(L, a);
        L.push(isPack(v) ? NONE : v);
    }
    if (!group) return;
    for (let k = 0; k < group; k++) {
        const mark = L.mark();
        for (let i = fixed + k; i < args.length; i += group) {
            const v = lowerExpr(L, args[i]);
            if (v >= 0) L.push(v);
        }
        L.push(make(L, args[fixed + k] ?? args[0] ?? callee!, New.ARRAY, mark, NONE));
    }
}

// ---- built-in methods (table 3.5) ----

function arrayMethod(L: Lowerer, e: AstNode, name: string, nargs: number, holder: TypeDescription, recv: number, a0: number, a1: number, result: TypeDescription | undefined): number {
    const elem = L.sems.elem(holder);
    const mark = L.mark();
    if (name === 'push') {
        const o = store(L, recv, Part.ELEMENT, 0, a0, e, elem);
        if (o) o.flags |= OpFlag.PUSH;
        return NONE;
    }
    if (name === 'insert') { store(L, recv, Part.ELEMENT, 0, a1, e, elem); return NONE; }
    if (name === 'resize') {
        if (nargs === 2) store(L, recv, Part.ELEMENT, 0, a1, e, elem); else write(L, e, recv);
        return NONE;
    }
    if (name === 'pop' || name === 'remove') {
        write(L, e, recv);
        return readPart(L, recv, Part.ELEMENT, 0, result, e);
    }
    if (name === 'copyFrom') {
        write(L, e, recv);
        store(L, recv, Part.ELEMENT, 0, readPart(L, a1, Part.ELEMENT, 0, elem, e), e, elem);
        return NONE;
    }
    if (name === 'concat' || name === 'slice' || name === 'copy') {
        let r = readPart(L, recv, Part.ELEMENT, 0, elem, e);
        if (r >= 0) { last(L).flags |= OpFlag.COPIED; L.push(r); }
        if (name === 'concat' && (r = readPart(L, a0, Part.ELEMENT, 0, elem, e)) >= 0) { last(L).flags |= OpFlag.COPIED; L.push(r); }
        r = make(L, e, New.ARRAY, mark, NONE);
        last(L).flags |= OpFlag.COPIED;
        return r;
    }
    if (name === 'indexOf' || name === 'contains') return NONE;
    L.unhandled('CALL', 'an array method with no row', e);
    return NONE;
}

function channelMethod(L: Lowerer, e: AstNode, name: string, recv: number, a0: number, result: TypeDescription | undefined): number {
    if (name === 'send' || name === 'trySend') {
        const o = L.emit(Op.SEND, posOf(e));
        o.a = recv; o.b = a0;
        return NONE;
    }
    if (name === 'recv' || name === 'tryRecv') {
        const mark = L.mark();
        const parts = result ? L.sems.tuple(result) : undefined;
        const isCopy = !!parts && parts.length === 2 && !L.sems.plain(parts[0]);
        const v = isCopy ? make(L, e, New.COPY, L.mark(), NONE) : NONE;
        if (isCopy) L.typed(v, parts![0]);
        L.push(v);
        L.push(NONE);
        return L.pack(mark);
    }
    if (name === 'close') return NONE;
    if (name === 'getSender' || name === 'getReceiver') return recv;
    L.unhandled('CALL', 'a channel method with no row', e);
    return NONE;
}

function processMethod(L: Lowerer, e: AstNode, name: string, recv: number, result: TypeDescription | undefined): number {
    if (name === 'await' || name === 'tryAwait' || name === 'notify') {
        const o = L.emit(Op.AWAIT, posOf(e));
        o.a = recv;
        if (name !== 'await') o.flags |= OpFlag.TRY;
        return L.result(o, result);
    }
    if (name === 'kill' || name === 'getError' || name === 'pid') return NONE;
    L.unhandled('CALL', 'a process method with no row', e);
    return NONE;
}

function builtin(L: Lowerer, e: ast.FunctionCall, c: ast.MemberAccess, holder: TypeDescription, open: { n: number }): number {
    const recv = base(L, c.expr, open);
    if (c.isNullable) openBranch(L, c, open);
    const mark = L.mark();
    pushArgs(L, e.args);
    const a0 = e.args.length > 0 ? L.tmp[mark] : NONE, a1 = e.args.length > 1 ? L.tmp[mark + 1] : NONE;
    L.tmp.length = mark;
    const name = c.element.$refText, result = L.type(e);
    if (holder.kind === 'array') return arrayMethod(L, e, name, e.args.length, holder, recv, a0, a1, result);
    if (holder.kind === 'string' || holder.kind === 'string-literal') {
        const r = L.sems.bare(result);
        return r && r.kind === 'array' ? make(L, e, New.ARRAY, mark, NONE) : NONE;
    }
    const b = L.sems.builtin(holder);
    if (b === 'process' || b === 'shared') return processMethod(L, e, name, recv, result);
    if (b === 'channel' || b === 'sender' || b === 'receiver' || b === 'inbox') return channelMethod(L, e, name, recv, a0, result);
    L.unhandled('CALL', 'a method of a built-in type with no row', e);
    return NONE;
}

// ---- spawn ----

function spawnCall(L: Lowerer, at: AstNode, call: ast.FunctionCall, kind: Op): number {
    const c = call.expr;
    const r = ast.isQualifiedReference(c) || ast.isMemberAccess(c) ? L.facts.ref(c) : undefined;
    const d = ast.isFunctionDeclaration(r) ? r : undefined;
    if (d && !L.facts.isNested(d)) {
        const mark = L.mark();
        pushArgs(L, call.args);
        return emitCall(L, kind, at, fnTarget(L, d, call, ast.isQualifiedReference(c) ? c.genericArgs : call.genericArgs), NONE, mark, L.type(at));
    }
    const fn = lowerExpr(L, c), mark = L.mark();
    pushArgs(L, call.args);
    return emitCall(L, kind, at, { part: Target.VALUE, ref: 0, params: d ? L.facts.paramsOf(d) : [] }, fn, mark, L.type(at));
}

export function lowerSpawn(L: Lowerer, e: ast.SpawnExpression): number {
    if (ast.isFunctionCall(e.fn) && e.fn.expr) return spawnCall(L, e, e.fn, e.isShared ? Op.OWNER : Op.SPAWN);
    const fn = lowerExpr(L, e.fn);
    if (e.isShared) return emitCall(L, Op.OWNER, e, { part: Target.VALUE, ref: 0, params: [] }, fn, L.mark(), L.type(e));
    L.unhandled('SPAWN', 'an entry that is no call', e);
    return NONE;
}

function processCall(L: Lowerer, e: ast.ProcessStaticCall): number {
    const mark = L.mark();
    pushArgs(L, e.args);
    const a0 = e.args.length > 0 ? L.tmp[mark] : NONE, a1 = e.args.length > 1 ? L.tmp[mark + 1] : NONE;
    L.tmp.length = mark;
    const name = e.member;
    if (name === 'pid' || name === 'yield' || name === 'closeOnDrop') return NONE;
    if (name === 'exit') { L.emit(Op.FAIL, posOf(e)); return NONE; }
    if (name === 'awaitAll') {
        const o = L.emit(Op.AWAITALL, posOf(e));
        o.a = a0;
        return L.result(o, L.type(e));
    }
    if (name === 'sharedSpawn') {
        L.push(a0);
        return emitCall(L, Op.SPAWN, e, { part: Target.VALUE, ref: 0, params: [] }, a1, mark, L.type(e));
    }
    L.unhandled('CALL', "a 'process' function with no row", e);
    return NONE;
}

// ---- runs ----

/** The mask of `mut` parameters of a callee (`ops_mut_mask`): from its declaration, else from its function type. */
function mutMask(L: Lowerer, callee: TypeDescription | undefined, d: AstNode | undefined): bigint {
    let mask = 0n;
    if (d) { L.facts.paramsOf(d).forEach((p, i) => { if (p.isMut) mask |= mutBit(i); }); return mask; }
    const t = L.sems.fnType(callee);
    (t && (isFunctionType(t) || isCoroutineType(t)) ? t.parameters : []).forEach((p, i) => { if (p.isMut) mask |= mutBit(i); });
    return mask;
}

function run(L: Lowerer, kind: Op, e: ast.FunctionCall, fn: number, mark: number, defaults: AstNode | undefined): number {
    const params = defaults ? L.facts.paramsOf(defaults) : [];
    for (let i = L.tmp.length - mark; i < params.length; i++) L.push(defaultArg(L, params[i], e));
    const list = L.list(mark);
    const o = L.emit(kind, posOf(e));
    o.a = fn; o.args = list;
    o.ref = L.mask(mutMask(L, L.type(e.expr), defaults));
    L.typed(fn, kind === Op.RUN && defaults ? L.type(defaults) : L.type(e.expr));
    return L.result(o, L.type(e));
}

/** The `cfn` a coroutine instance was made of, when the tree shows it (`coro_src`). */
function coroSource(L: Lowerer, callee: AstNode): ast.FunctionDeclaration | undefined {
    let n: AstNode | undefined = callee;
    for (let i = 0; n && i < 8; i++) {
        if (ast.isCoroutineExpression(n)) n = n.fn;
        else if (ast.isQualifiedReference(n)) {
            const r = L.facts.ref(n);
            if (ast.isFunctionDeclaration(r)) return r.fnType === 'cfn' ? r : undefined;
            n = ast.isVariableDeclSingle(r) ? r.initializer : undefined;
        } else return undefined;
    }
    return undefined;
}

// ---- calls ----

export function lowerCall(L: Lowerer, e: ast.FunctionCall | ast.ProcessStaticCall | ast.StringStaticCall, open: { n: number }): number {
    if (ast.isProcessStaticCall(e)) return processCall(L, e);
    if (ast.isStringStaticCall(e)) { const mark = L.mark(); pushArgs(L, e.args); L.tmp.length = mark; return NONE; }
    const c = e.expr;
    if (!c) { const mark = L.mark(); pushArgs(L, e.args); L.tmp.length = mark; return NONE; }
    const named = ast.isQualifiedReference(c) || ast.isMemberAccess(c);
    const r = named ? L.facts.ref(c) : undefined;
    const d = ast.isFunctionDeclaration(r) ? r : undefined;
    if (ast.isMemberAccess(c) && ast.isFFIMethodHeader(r)) {
        const mark = L.mark();
        pushArgs(L, e.args);
        const t: CallTarget = { part: Target.DECLARED, ref: L.contract(ContractKind.EXTERN, undefined, undefined, r, undefined, contractLabel(L, ContractKind.EXTERN, undefined, r)), params: [] };
        return emitCall(L, Op.CALL, e, t, NONE, mark, L.type(e));
    }
    if (ast.isMemberAccess(c) && ast.isVariantConstructor(r) && !L.facts.isValue(c.expr, L)) {
        const mark = L.mark();
        pushArgs(L, e.args);
        return make(L, e, New.VARIANT, mark, L.name(c.element.$refText));
    }
    const { method: m, viaCallee } = L.callMethod(e);
    const builtinFn = ast.isMemberAccess(c) && ast.isBuiltinSymbolFn(r);
    const rx: ast.Expression | undefined = m || builtinFn ? (viaCallee || builtinFn ? ('expr' in c ? c.expr : undefined) : c)
        : ast.isMemberAccess(c) ? c.expr : unionBound(L, L.type(c)) ? c : undefined;
    const holder = rx ? L.sems.bare(L.type(rx)) : undefined;
    if (rx && ast.isMemberAccess(c) && rx === c.expr && L.sems.builtin(holder) === 'shared' && c.element.$refText === 'close') {
        base(L, rx, open);
        if (c.isNullable) openBranch(L, c, open);
        return NONE;
    }
    if (rx && ast.isMemberAccess(c) && rx === c.expr && holder && builtinHolder(L, holder) && L.facts.isValue(rx, L))
        return builtin(L, e, c, holder, open);
    if (rx && unionBound(L, holder)) {
        const recv = base(L, rx, open);
        if (rx !== c && ast.isMemberAccess(c) && c.isNullable) openBranch(L, c, open);
        const mark = L.mark();
        pushArgs(L, e.args);
        const t: CallTarget = { part: Target.UNKNOWN, ref: L.name(rx === c || !ast.isMemberAccess(c) ? '()' : c.element.$refText), params: [] };
        return emitCall(L, Op.CALL, e, t, recv, mark, L.type(e));
    }
    if (m && m.isStatic) {
        const mark = L.mark();
        pushArgs(L, e.args);
        return methodCall(L, e, m, rx ? L.type(rx) : undefined, NONE, mark, L.type(e));
    }
    if (m && rx && rx !== c && ast.isMemberAccess(c) && c.isNullable && L.type(rx)?.kind === 'null') return NONE;
    if (m && rx) {
        const recv = base(L, rx, open);
        if (rx !== c && ast.isMemberAccess(c) && c.isNullable) openBranch(L, c, open);
        if (rx === c && e.isNullable) openBranch(L, e, open);
        if (L.sems.builtin(holder) === 'shared' && m.names.includes('close')) return NONE;
        const mark = L.mark();
        pushArgs(L, e.args, m.header);
        return methodCall(L, e, m, L.type(rx), recv, mark, L.type(e));
    }
    if (d && !L.facts.isNested(d)) {
        const mark = L.mark();
        pushArgs(L, e.args, d);
        return emitCall(L, Op.CALL, e, fnTarget(L, d, e, ast.isQualifiedReference(c) ? c.genericArgs : e.genericArgs), NONE, mark, L.type(e));
    }
    let fn: number;
    if (d) {
        const s = L.find(d.name, d);
        if (s < 0) L.unhandled('CALL', 'a nested function with no binding in this body', e);
        fn = s < 0 ? NONE : L.get(s, posOf(c));
    } else fn = base(L, c, open);
    if (e.isNullable) openBranch(L, e, open);
    const ct = L.sems.bare(L.type(c));
    const resume = L.sems.builtin(ct) === 'coroutine';
    if (!d && !resume && ct && ct.kind !== 'function' && ct.kind !== 'generic')
        L.unhandled('CALL', 'a callee that is no function, method or function value', e);
    const mark = L.mark();
    pushArgs(L, e.args);
    return run(L, resume ? Op.RESUME : Op.RUN, e, fn, mark, resume ? coroSource(L, c) : d);
}

// ---- new ----

export function lowerNew(L: Lowerer, e: ast.NewExpression): number {
    const t = L.type(e), bare = L.sems.bare(t);
    const mark = L.mark();
    if (bare && bare.kind === 'array') {
        pushArgs(L, e.args);
        const fill = e.args.length > 1 ? L.tmp[mark + 1] : NONE;
        L.tmp.length = mark;
        if (fill >= 0) L.push(fill);
        return make(L, e, New.ARRAY, mark, NONE);
    }
    const cd = L.sems.declKind(L.sems.decl(bare)) === 'class' ? L.sems.decl(bare) : undefined;
    const allocation = L.cur.ops.length;
    const obj = make(L, e, New.CLASS, mark, cd ? L.name(L.sems.declName(cd)) : NONE);
    if (!cd) {
        pushArgs(L, e.args);
        L.tmp.length = mark;
        L.unhandled('NEW', 'a type that is no class and no array', e);
        return obj;
    }
    L.reach(cd);
    const body = cd.definition;
    if (!ast.isClassType(body)) return obj;
    const cls = L.sems.resolve(bare!);
    for (const a of body.attributes) {
        if (a.isStatic || !a.initializer) continue;
        const id = literal(a.initializer) ? NONE : L.mapGet(a);
        let v = NONE;
        if (id < 0 && !literal(a.initializer)) { L.unhandled('NEW', 'an attribute initializer with no body', e); continue; }
        if (id >= 0) {
            const o = L.emit(Op.CALL, posOf(e));
            o.part = Target.BODY; o.ref = id;
            L.targetUsed(o);
            v = L.result(o, L.type(a.initializer));
        }
        const slot = isClassType(cls) ? cls.attributes.find(x => x.name === a.name)?.type : undefined;
        const s = store(L, obj, Part.FIELD, L.name(a.name), v, e, slot);
        if (s && a.isConst) s.flags |= OpFlag.CONST;
    }
    const init = initOf(L, e, cls);
    if (init?.header.flowsSelf) L.cur.ops[allocation].flags |= OpFlag.PUBLISH;
    pushArgs(L, e.args);
    if (init) methodCall(L, e, init, t, obj, mark, L.void);
    else L.tmp.length = mark;
    return obj;
}

/** The `init` a `new` calls: the one overload resolution selects, or the first that takes this many arguments. */
function initOf(L: Lowerer, e: ast.NewExpression, cls: TypeDescription): Method | undefined {
    if (!isClassType(cls)) return undefined;
    const n = e.args.length;
    const fits = cls.methods.filter(m => m.names.includes('init') && n >= m.parameters.filter(p => !p.hasDefault).length && n <= m.parameters.length);
    const chosen = L.services.typing.TypeProvider.selectInitForNew(e, fits);
    return L.facts.methodOfType(fits.find(m => m === chosen) ?? fits[0]);
}

export type { At };
