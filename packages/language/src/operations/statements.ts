/**
 * Tables 3.2 (statements) and 3.4 (patterns) of the analysis rules, port of the compiler's
 * `tc_ops_stmt.c`.
 */

import type { AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import { isChannelType, isCoroutineType, isFunctionType, isReceiverType, isReferenceType, type TypeDescription } from '../typing/type-c-types.js';
import { BodyKind, New, NONE, Op, OpFlag, Part, SlotFlag, SlotKind } from './form.js';
import { isPack, literal, posOf, type Lowerer } from './lower.js';
import { boundOf, fieldRead, lowerExpr, make, makeFn, readPart, restArray, restStruct, unionBound, unknownCall } from './expressions.js';
import { defaultArg, methodCall } from './calls.js';

type At = { line: number; col: number };

// ---- patterns (table 3.4) ----

function binds(L: Lowerer, p: AstNode | undefined): boolean {
    if (!p) return false;
    if (ast.isVariablePattern(p)) return !L.facts.typePattern(p);
    if (ast.isTypePattern(p)) return p.params.some(x => binds(L, x));
    if (ast.isArrayPattern(p)) return p.pattners.some(x => binds(L, x)) || !!p.trailVariable;
    if (ast.isStructPattern(p)) return p.fields.some(f => !f.pattern || binds(L, f.pattern)) || !!p.trailVariable;
    return false;
}

/** A name of a pattern: the slot an earlier alternative of the arm made, or a new one. */
function bindIn(L: Lowerer, p: AstNode, name: string, v: number, scope: number): void {
    for (let i = L.binds.length - 1; i >= scope; i--) {
        const b = L.binds[i];
        if (!b.key && b.name === name) { L.set(b.slot, v, posOf(p), p); return; }
    }
    L.declare(name, 0, v, posOf(p), p);
}

function pattern(L: Lowerer, p: AstNode | undefined, v: number, t: TypeDescription | undefined, scope: number): void {
    if (!p) return;
    if (ast.isVariablePattern(p)) { if (binds(L, p)) bindIn(L, p, p.name, v, scope); return; }
    if (ast.isTypePattern(p)) {
        p.params.forEach((x, i) => { if (binds(L, x)) pattern(L, x, readPart(L, v, Part.PAYLOAD, i, undefined, p), undefined, scope); });
        return;
    }
    if (ast.isArrayPattern(p)) {
        const elem = L.sems.elem(t);
        for (const x of p.pattners) if (binds(L, x)) pattern(L, x, readPart(L, v, Part.ELEMENT, 0, elem, p), elem, scope);
        if (p.trailVariable) bindIn(L, p.trailVariable, p.trailVariable.name, restArray(L, v, elem, p), scope);
        return;
    }
    if (ast.isStructPattern(p)) {
        const bare = L.sems.bare(t);
        const listed: string[] = [];
        for (const f of p.fields) {
            listed.push(f.name);
            if (f.pattern && !binds(L, f.pattern)) continue;
            const r = fieldRead(L, v, bare, f.name, undefined, p);
            if (!f.pattern) bindIn(L, f, f.name, r, scope);
            else pattern(L, f.pattern, r, undefined, scope);
        }
        if (p.trailVariable) bindIn(L, p.trailVariable, p.trailVariable.name, restStruct(L, v, bare, p, listed, -1), scope);
        return;
    }
    if (ast.isUnaryExpression(p) && !literal(p)) L.unhandled('PATTERN', 'an operator that is no literal', p);
}

interface Arm { pattern: ast.MatchCasePattern | undefined; alts: readonly ast.MatchCasePattern[]; guard: ast.Expression | undefined; body: AstNode | undefined }

/** A match: a chain of branches, one per arm; the reads of an arm's pattern come before its branch (`ops_match`). */
export function lowerMatch(L: Lowerer, m: ast.MatchExpression | ast.MatchStatement): number {
    const expr = ast.isMatchExpression(m);
    const arms: Arm[] = m.cases.map(c => ({ pattern: c.pattern, alts: c.morePatterns, guard: c.guard, body: c.body }));
    if (expr && m.defaultExpr) arms.push({ pattern: undefined, alts: [], guard: undefined, body: m.defaultExpr });
    const exhaustive = L.facts.exhaustive(m);
    const at = posOf(m);
    const v = lowerExpr(L, m.target), base = L.mark(), outer = L.binds.length;
    const t = L.type(m.target);
    const j = expr ? L.joinNew(L.type(m)) : undefined;
    arms.forEach((arm, i) => {
        const scope = L.binds.length;
        if (!arm.alts.length) pattern(L, arm.pattern, v, t, scope);
        else {
            const b = L.open(Op.BRANCH, at);
            pattern(L, arm.pattern, v, t, scope);
            for (const alt of arm.alts) { L.next(b, Op.ELSE); pattern(L, alt, v, t, scope); }
            L.close(b);
        }
        lowerExpr(L, arm.guard);
        const lastArm = i === arms.length - 1 && exhaustive && !arm.guard;
        if (!lastArm) L.push(L.open(Op.BRANCH, arm.pattern ? posOf(arm.pattern) : at));
        if (j) L.joinSet(j, lowerExpr(L, arm.body), at, m);
        else lowerStmt(L, arm.body);
        if (!lastArm) L.next(L.tmp[L.tmp.length - 1], Op.ELSE);
        L.binds.length = scope;
    });
    while (L.tmp.length > base) L.close(L.tmp.pop()!);
    L.binds.length = outer;
    return j ? L.joinGet(j, at) : NONE;
}

type SelectArm = ast.SelectRecvCase | ast.SelectSendCase | ast.SelectDefaultCase | ast.Expression;

/** A select: every endpoint and value first, then one branch per arm (`ops_select`). */
export function lowerSelect(L: Lowerer, s: ast.SelectExpression | ast.SelectStatement): number {
    const expr = ast.isSelectExpression(s);
    const arms: SelectArm[] = expr ? [...s.cases, ...s.defaults].sort((a, b) => (a.$cstNode?.offset ?? 0) - (b.$cstNode?.offset ?? 0)) : [...s.cases];
    const base = L.mark(), at = posOf(s);
    let open = NONE;
    const j = expr ? L.joinNew(L.type(s)) : undefined;
    for (const arm of arms) {
        if (ast.isSelectSendCase(arm)) { L.push(lowerExpr(L, arm.channel)); L.push(lowerExpr(L, arm.value)); }
        else if (ast.isSelectRecvCase(arm)) { L.push(lowerExpr(L, arm.channel)); L.push(NONE); }
        else { L.push(NONE); L.push(NONE); }
    }
    arms.forEach((arm, i) => {
        const outer = L.binds.length;
        const ch = L.tmp[base + 2 * i], v = L.tmp[base + 2 * i + 1];
        if (i) L.next(open, Op.ELSE); else open = L.open(Op.BRANCH, at);
        if (ast.isSelectSendCase(arm)) {
            const o = L.emit(Op.SEND, posOf(arm));
            o.a = ch; o.b = isPack(v) ? NONE : v;
        } else if (ast.isSelectRecvCase(arm)) {
            const ct = L.sems.bare(L.type(arm.channel));
            const message = ct && (isChannelType(ct) || isReceiverType(ct)) ? ct.elementType : undefined;
            let copy = NONE;
            if (!(message && L.sems.plain(message))) {
                copy = make(L, arm, New.COPY, L.mark(), NONE);
                if (message) L.typed(copy, message);
            }
            if (arm.variable?.name) L.declare(arm.variable.name, 0, copy, posOf(arm), arm);
        }
        const body = ast.isSelectRecvCase(arm) || ast.isSelectSendCase(arm) ? arm.body ?? arm.bodyBlock : ast.isSelectDefaultCase(arm) ? arm.bodyBlock : arm;
        if (j) L.joinSet(j, lowerExpr(L, body), at, s);
        else lowerStmt(L, body);
        L.binds.length = outer;
    });
    if (arms.length) L.close(open);
    L.tmp.length = base;
    return j ? L.joinGet(j, at) : NONE;
}

// ---- let ----

function basicType(t: ast.DataType | undefined): boolean {
    while (t && (ast.isNullableType(t) || ast.isConstType(t))) t = ast.isNullableType(t) ? t.baseType : t.baseType;
    return ast.isPrimitiveType(t);
}

export function lowerLet(L: Lowerer, v: ast.VariableDeclaration | ast.VariableDeclTupleDestructuring, s: AstNode): void {
    const init = v.initializer;
    const at = init ? posOf(init) : posOf(s);
    const flags = (v.isConst ? SlotFlag.CONST : 0) | (ast.isConstType(v.annotation) ? SlotFlag.CONST_TYPE : 0);
    if (ast.isVariableDeclTupleDestructuring(v) && ast.isTupleExpression(init)) {
        L.unhandled('LET', 'a tuple literal taken apart, which is no valid source (tuple.misplaced-value)', v);
        return;
    }
    const value = lowerExpr(L, init);
    const elements = L.facts.destructured(v);
    if (!elements) {
        const holds = v.annotation ? !basicType(v.annotation) : !L.sems.plain(L.type(init));
        const slot = L.declare('name' in v ? v.name : undefined, flags | (holds ? 0 : SlotFlag.PLAIN), value, at, v);
        if (slot >= 0 && value === NONE && holds) L.clear(slot, at);
        return;
    }
    const t = L.type(init), elem = L.sems.elem(t), bare = L.sems.bare(t);
    const names = elements.map(e => e.originalName ?? e.name);
    elements.forEach((e, k) => {
        let part = NONE;
        if (ast.isVariableDeclTupleDestructuring(v)) part = L.part(value, k, v);
        else if (ast.isVariableDeclArrayDestructuring(v)) part = e.isSpread ? restArray(L, value, elem, init!) : readPart(L, value, Part.ELEMENT, 0, elem, init!);
        else part = e.isSpread ? restStruct(L, value, bare, init!, names, k) : fieldRead(L, value, bare, names[k]!, undefined, init!);
        L.declare(e.name, flags, part, at, e);
    });
}

// ---- loops ----

function condition(L: Lowerer, cond: ast.Expression | undefined, loop: number): void {
    lowerExpr(L, cond);
    if (cond && L.facts.constTruth(cond) !== true) L.emit(Op.BREAKIF, posOf(cond)).a = loop;
}

function loop(L: Lowerer, s: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement): void {
    const c = L.cur, outer = c.loop, scope = L.binds.length;
    if (ast.isForStatement(s)) lowerStmt(L, s.init);
    const at = c.loop = L.open(Op.LOOP, posOf(s));
    if (ast.isDoWhileStatement(s)) {
        lowerStmt(L, s.body);
        L.next(at, Op.STEP);
        condition(L, s.condition, at);
    } else {
        condition(L, s.condition, at);
        lowerStmt(L, s.body);
        if (ast.isForStatement(s) && s.update) { L.next(at, Op.STEP); lowerExpr(L, s.update); }
    }
    L.close(at);
    c.loop = outer;
    L.binds.length = scope;
}

/** A call of an iterator method found on the holder's type, its bound or the member of a join that declares it. */
function iteratorCall(L: Lowerer, at: AstNode, holder: TypeDescription | undefined, name: string, recv: number, pair: boolean, result: TypeDescription | undefined): number {
    let bare = L.sems.bare(holder);
    if (bare && bare.kind === 'generic') bare = boundOf(L, bare);
    if (bare && bare.kind === 'join') bare = L.facts.joinMember(bare, name);
    const m = bare ? L.facts.methodNamed(bare, name) : undefined;
    const sig = m ? L.type(m.header) : undefined;
    if (sig && isFunctionType(sig)) result = L.instance(substituted(L, bare!, sig.returnType));
    if (m) return methodCall(L, at, m, bare, recv, L.mark(), result);
    if (bare) L.unhandled('FOREACH', 'an iterator method that is not found', at);
    const o = L.emit(Op.CALL, posOf(at));
    o.part = 3; o.ref = L.name(name); o.a = recv;
    if (result || !pair) return L.result(o, result);
    const first = L.cur.nvalues, mark = L.mark();
    L.cur.nvalues += 2;
    o.res = first; o.b = 2;
    L.push(first); L.push(first + 1);
    return L.pack(mark);
}

/** A method's result type read on a holder of a generic class: its type arguments put in. */
function substituted(L: Lowerer, holder: TypeDescription, t: TypeDescription): TypeDescription {
    const b = L.sems.bare(holder);
    if (!b || !isReferenceType(b)) return t;
    const r = b;
    if (!r.genericArgs.length) return t;
    const m = new Map<string, TypeDescription>();
    r.declaration.genericParameters.forEach((g, i) => { if (r.genericArgs[i]) m.set(g.name, r.genericArgs[i]); });
    return L.services.typing.TypeUtils.substituteGenerics(t, m);
}

/** The loop value of a `foreach` over an iterable: an item copy of the iterated value (`item`). */
function item(L: Lowerer, v: number, of: number, at: At): number {
    if (v < 0 || of < 0) return v;
    const type = v < L.cur.types.length ? L.cur.types[v] : NONE;
    const o = L.emit(Op.COPY, at);
    o.a = v; o.b = of; o.flags = OpFlag.ITEM;
    o.res = L.value();
    if (type >= 0) L.typed(o.res, L.p.types[type].type);
    return o.res;
}

function foreach(L: Lowerer, s: ast.ForRangeIterator | ast.ForEachIterator | ast.ForEachTupleIterator): void {
    const c = L.cur, outer = c.loop, scope = L.binds.length, base = L.mark();
    const at = posOf(s);
    let open: number;
    if (ast.isForRangeIterator(s)) {
        lowerExpr(L, s.start); lowerExpr(L, s.end); lowerExpr(L, s.step);
        open = c.loop = L.open(Op.LOOP, at);
        L.emit(Op.BREAKIF, at).a = open;
        L.declare(s.valueVar?.name, 0, NONE, at, s);
    } else {
        const it = s.collection;
        const var1 = ast.isForEachIterator(s) ? s.valueVar?.name : undefined, var2 = ast.isForEachIterator(s) ? s.indexVar?.name : undefined;
        const tnames = ast.isForEachTupleIterator(s) ? s.vars.map(x => x.name) : [];
        const callee = ast.isFunctionCall(it) ? L.sems.builtin(L.type(it.expr)) : undefined;
        if (ast.isFunctionCall(it) && callee === 'coroutine') {
            const co = lowerExpr(L, it.expr);
            let n = it.args.length;
            for (const a of it.args) L.push(lowerExpr(L, a));
            const src = coroOf(L, it.expr);
            const params = src ? L.facts.paramsOf(src) : [];
            for (let i = n; i < params.length; i++, n++) L.push(defaultArg(L, params[i], it));
            open = c.loop = L.open(Op.LOOP, at);
            L.emit(Op.BREAKIF, at).a = open;
            const mark = L.mark();
            for (let k = 0; k < n; k++) L.push(L.tmp[base + k]);
            const list = L.list(mark);
            const o = L.emit(Op.RESUME, posOf(it));
            o.a = co; o.args = list; o.ref = L.mask(mutOf(L, it.expr, src));
            const r = L.result(o, L.type(it));
            if (!tnames.length) L.declare(var1, 0, r, at, s);
            tnames.forEach((name, k) => L.declare(name, 0, L.part(r, k, s), at, s));
        } else {
            let v = lowerExpr(L, it);
            const t = L.sems.bare(L.type(it));
            if (t && (t.kind === 'array' || t.kind === 'string' || t.kind === 'string-literal')) {
                open = c.loop = L.open(Op.LOOP, at);
                L.emit(Op.BREAKIF, at).a = open;
                L.declare(var1, 0, t.kind === 'array' ? readPart(L, v, Part.ELEMENT, 0, L.sems.elem(t), it) : NONE, at, s);
                L.declare(var2, 0, NONE, at, s);
            } else {
                const unknown = unionBound(L, t);
                const bare = t && t.kind === 'generic' ? boundOf(L, t) : t;
                if (!bare && !unknown) L.unhandled('FOREACH', 'an iterable whose methods are not known here', s);
                const get = bare ? L.facts.methodNamed(bare, 'getIterator') : undefined;
                const sig = get ? L.type(get.header) : undefined;
                let holder = bare;
                const of = v;
                if (sig && isFunctionType(sig)) {
                    const result = L.instance(substituted(L, bare!, sig.returnType));
                    v = iteratorCall(L, s, bare, 'getIterator', v, false, result);
                    holder = result;
                }
                open = c.loop = L.open(Op.LOOP, at);
                iteratorCall(L, s, holder, 'hasNext', v, false, L.void);
                L.emit(Op.BREAKIF, at).a = open;
                const r = iteratorCall(L, s, holder, 'next', v, true, undefined);
                const names = tnames.length ? tnames : [var2, var1];
                if (tnames.length) names.forEach((name, k) => L.declare(name, 0, item(L, L.part(r, k, s), of, at), at, s));
                else {
                    L.declare(var2, 0, item(L, L.part(r, 0, s), of, at), at, s);
                    L.declare(var1, 0, item(L, L.part(r, 1, s), of, at), at, s);
                }
            }
        }
    }
    lowerStmt(L, s.body);
    L.close(open);
    L.tmp.length = base;
    c.loop = outer;
    L.binds.length = scope;
}

function coroOf(L: Lowerer, callee: AstNode): ast.FunctionDeclaration | undefined {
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

function mutOf(L: Lowerer, callee: AstNode, src: AstNode | undefined): bigint {
    let mask = 0n;
    const ft = src ? undefined : L.sems.fnType(L.type(callee));
    const params = src ? L.facts.paramsOf(src) : ft && (isFunctionType(ft) || isCoroutineType(ft)) ? ft.parameters : [];
    params.forEach((p, i) => { if (p.isMut) mask |= 1n << BigInt(i < 61 ? i : 61); });
    return mask;
}

function jump(L: Lowerer, s: AstNode, kind: Op): void {
    if (L.cur.loop < 0) { L.unhandled('BREAK', 'no loop around it in this body', s); return; }
    L.emit(kind, posOf(s)).a = L.cur.loop;
}

/** The arms of an `if … else if … else` chain, in order, and its last `else`. */
function ifArms(s: ast.IfStatement): { arms: ast.IfStatement[]; otherwise: ast.BlockStatement | undefined } {
    const arms = [s];
    let otherwise = s.elseBody;
    for (const e of s.elseIf) {
        const inner = ifArms(e);
        arms.push(...inner.arms);
        otherwise = inner.otherwise ?? otherwise;
    }
    return { arms, otherwise };
}

/** An `if` statement; an `else if` is an `if` inside the `else` part. */
function ifStatement(L: Lowerer, arms: readonly ast.IfStatement[], otherwise: ast.BlockStatement | undefined, i: number): void {
    const scope = L.binds.length, arm = arms[i];
    lowerExpr(L, arm.condition);
    const at = L.open(Op.BRANCH, posOf(arm));
    lowerStmt(L, arm.body);
    L.next(at, Op.ELSE);
    if (i + 1 < arms.length) ifStatement(L, arms, otherwise, i + 1);
    else lowerStmt(L, otherwise);
    L.close(at);
    L.binds.length = scope;
}

/** A nested function: a function value bound to its name; a default of it is a function value made here. */
function nested(L: Lowerer, d: ast.FunctionDeclaration): void {
    for (const p of L.facts.paramsOf(d)) {
        if (literal(p.def)) continue;
        const made = makeFn(L, L.fn(BodyKind.DEFAULT, 0, undefined, undefined, p, d, NONE), posOf(p.def!));
        const held = L.slot(SlotKind.TEMP, undefined, 0, posOf(p.def!).line);
        L.bindName(undefined, held, p.node);
        L.set(held, made, posOf(p.def!), p.def);
    }
    const at = posOf(d);
    const slot = L.slot(SlotKind.LOCAL, d.name, 0, at.line);
    L.bindName(d.name, slot, d);
    const id = L.fn(BodyKind.NESTED, 0, d, undefined, undefined, undefined, slot), made = makeFn(L, id, at);
    L.typed(made, L.type(d));
    L.set(slot, made, at, d);
}

export function lowerStmt(L: Lowerer, s: AstNode | undefined): void {
    if (!s) return;
    const c = L.cur, scope = L.binds.length;
    if (ast.isBlockStatement(s)) {
        for (const x of s.statements) lowerStmt(L, x);
        L.binds.length = scope;
    } else if (ast.isVariableDeclarationStatement(s)) {
        for (const v of s.declarations.variables) lowerLet(L, v, s);
    } else if (ast.isVariableDeclSingle(s) || ast.isVariableDeclArrayDestructuring(s) || ast.isVariableDeclStructDestructuring(s) ||
        ast.isVariableDeclTupleDestructuring(s)) {
        lowerLet(L, s, s);
    } else if (ast.isReturnStatement(s)) {
        const v = lowerExpr(L, s.expr);
        if (c.block < 0) { L.ret(v, posOf(s)); return; }
        L.joinSet(c.result!, v, posOf(s), s);
        L.emit(Op.LEAVE, posOf(s)).a = c.block;
    } else if (ast.isExpressionStatement(s)) lowerExpr(L, s.expr);
    else if (ast.isIfStatement(s)) { const { arms, otherwise } = ifArms(s); ifStatement(L, arms, otherwise, 0); }
    else if (ast.isWhileStatement(s) || ast.isDoWhileStatement(s) || ast.isForStatement(s)) loop(L, s);
    else if (ast.isForRangeIterator(s) || ast.isForEachIterator(s) || ast.isForEachTupleIterator(s)) foreach(L, s);
    else if (ast.isBreakStatement(s)) jump(L, s, Op.BREAK);
    else if (ast.isContinueStatement(s)) jump(L, s, Op.CONTINUE);
    else if (ast.isMatchStatement(s)) lowerMatch(L, s);
    else if (ast.isSelectStatement(s)) lowerSelect(L, s);
    else if (ast.isFunctionDeclarationStatement(s)) { if (s.fn) nested(L, s.fn); }
    else if (ast.isExpression(s)) lowerExpr(L, s);
    else L.unhandled('STMT', s.$type, s);
}

export { unknownCall };
