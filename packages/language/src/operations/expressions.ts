/**
 * Table 3.1 of the analysis rules, port of the compiler's `tc_ops_expr.c`: every kind of
 * expression and what it stands for in operations.
 */

import { isCompositeCstNode, type AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import { isFunctionType, isGenericType, isStructType, isUnionType, isVariantConstructorType, type TypeDescription, TypeKind as K
} from '../typing/type-c-types.js';
import { isParenthesized } from '../typing/parentheses.js';
import { BodyFlag, BodyKind, ContractKind, New, NONE, Op, OpFlag, Part, SlotKind, Target, type Operation } from './form.js';
import type { Method } from './facts.js';
import { isPack, literal, posOf, type Lowerer } from './lower.js';
import { contractLabel, defaultArg, lowerCall, lowerNew, lowerSpawn, methodCall, fnTarget } from './calls.js';
import { lowerLet, lowerMatch, lowerSelect, lowerStmt } from './statements.js';
import { publish } from './types.js';

type At = { line: number; col: number };

// ---- types of a holder ----

/** The class or `impl` an attribute of `holder` is declared in, with the `impl`'s names bound to the host's (`ops_attr`). */
export function attrOf(L: Lowerer, holder: TypeDescription | undefined, name: string, isStatic: boolean): ast.ClassAttributeDecl | undefined {
    return attrOfDecl(L, L.sems.decl(holder), name, isStatic);
}

export function attrOfDecl(L: Lowerer, d: ast.TypeDeclaration | undefined, name: string, isStatic: boolean): ast.ClassAttributeDecl | undefined {
    const kind = L.sems.declKind(d);
    if (kind !== 'class' && kind !== 'impl') return undefined;
    let c: typeof L.cur | undefined = L.cur;
    while (c && !c.impl) c = c.up;
    const impl = c?.impl?.definition;
    if (c && d === c.impl && c.binding && ast.isImplementationType(impl)) {
        const i = impl.attributes.findIndex(a => a.name === name);
        const bound = i >= 0 ? c.binding.args[i] : undefined;
        if (bound) name = bound.$refText;
        d = c.owner;
    }
    const def = d?.definition;
    if (!ast.isClassType(def)) return undefined;
    return def.attributes.find(a => !a.isStatic === !isStatic && a.name === name);
}

/** The part a field name reads: a payload position of a narrowed variant, else a field by name (`ops_field_part`). */
export function fieldPart(L: Lowerer, holder: TypeDescription | undefined, ctor: string | undefined, name: string): { part: Part; ref: number } {
    const b = L.sems.bare(holder);
    const d = L.sems.decl(holder);
    if (L.sems.declKind(d) === 'variant') {
        if (!ctor && b && isVariantConstructorType(b)) ctor = b.constructorName;
        const def = variantOf(d!);
        const c = ctor ? def?.constructors.find(k => k.name === ctor) : undefined;
        const k = c ? c.params.findIndex(p => p.name === name) : -1;
        if (k >= 0) return { part: Part.PAYLOAD, ref: k };
    }
    const a = attrOf(L, holder, name, false);
    return { part: Part.FIELD, ref: L.name(a ? a.name : name) };
}

function variantOf(d: ast.TypeDeclaration): ast.VariantType | undefined {
    let def: ast.DataType | undefined = d.definition;
    for (let i = 0; def && i < 16; i++) {
        if (ast.isVariantType(def)) return def;
        def = ast.isReferenceType(def) && ast.isTypeDeclaration(def.field?.ref) ? def.field.ref.definition : undefined;
    }
    return undefined;
}

/** The fields of a struct type, or undefined for any other type (`ops_field_count`, `ops_field_at`). */
export function structFields(L: Lowerer, t: TypeDescription | undefined): { name: string; type: TypeDescription | undefined }[] | undefined {
    const shape = L.sems.shape(t);
    const r = t ? L.sems.resolve(L.sems.bare(t)!) : undefined;
    if (!r || !isStructType(r)) return undefined;
    return r.fields.map(f => ({ name: f.name, type: shape === 'struct' ? L.instance(f.type) : undefined }));
}

export function readPart(L: Lowerer, v: number, part: Part, ref: number, t: TypeDescription | undefined, at: AstNode): number {
    if (v < 0 || L.sems.plain(t)) return NONE;
    const o = L.emit(Op.READ, posOf(at));
    o.a = v; o.part = part; o.ref = ref;
    o.res = L.value();
    L.typed(o.res, t);
    return o.res;
}

/** A read of a field by name (`ops_field`). */
export function fieldRead(L: Lowerer, v: number, holder: TypeDescription | undefined, name: string, t: TypeDescription | undefined, at: AstNode, ctor?: string): number {
    if (v < 0 || L.sems.plain(t)) return NONE;
    const { part, ref } = fieldPart(L, holder, ctor, name);
    const a = attrOf(L, holder, name, false);
    const kind = L.sems.declKind(L.sems.decl(holder));
    if (!a && part === Part.FIELD && (kind === 'class' || kind === 'variant' || kind === 'interface' || !hasField(L, holder, name)))
        L.unhandled('MEMBER', 'a name that is no field of its holder', at);
    const r = readPart(L, v, part, ref, t, at);
    if (r >= 0 && a?.isConst) last(L).flags |= L.sems.readonly(t) || constAble(L, t) ? OpFlag.CONST : OpFlag.CONST | OpFlag.ATTR;
    return r;
}

function hasField(L: Lowerer, holder: TypeDescription | undefined, name: string): boolean {
    const fields = structFields(L, holder);
    return !fields || fields.some(f => f.name === name);
}

export function write(L: Lowerer, at: AstNode, target: number): void {
    if (target < 0) { L.unhandled('WRITE', 'a holder that is no object', at); return; }
    L.emit(Op.WRITE, posOf(at)).a = target;
}

/** A store; a part that takes a const value with no check is marked (`ops_store`). */
const SCALARS: ReadonlySet<string> = new Set([K.Int, K.Uint, K.Byte, K.F32, K.F64, K.Bool, K.Enum]);

export function store(L: Lowerer, target: number, part: Part, ref: number, v: number, at: AstNode, slot: TypeDescription | undefined): Operation | undefined {
    if (target < 0) { L.unhandled('STORE', 'a holder that is no object', at); return undefined; }
    const o = L.emit(Op.STORE, posOf(at));
    o.a = target; o.b = isPack(v) ? NONE : v; o.part = part; o.ref = ref;
    const bare = slot ? L.sems.bare(slot) : undefined;
    if (slot && (L.sems.readonly(slot) || bare?.kind === 'function' || L.sems.declKind(L.sems.decl(bare)) === 'opaque')) o.flags |= OpFlag.CONST;
    if (!bare || !(SCALARS.has(bare.kind) || L.sems.declKind(L.sems.decl(bare)) === 'enum')) o.flags |= OpFlag.OBJECT;
    return o;
}

export function builtinHolder(L: Lowerer, t: TypeDescription | undefined): boolean {
    const b = L.sems.bare(t);
    if (!b) return false;
    return b.kind === 'array' || b.kind === 'string' || b.kind === 'string-literal' || !!L.sems.builtin(b);
}

export function last(L: Lowerer): Operation {
    return L.cur.ops[L.cur.ops.length - 1];
}

// ---- names ----

export function globalRead(L: Lowerer, key: AstNode, at: AstNode): number {
    L.reach(key);
    const g = L.mapGet(key);
    if (g < 0) { L.unhandled('IDENT', 'a global that no declaration of the program holds', at); return NONE; }
    const o = L.emit(Op.GLOBAL, posOf(at));
    o.ref = g;
    return o.res = L.value();
}

function fnValue(L: Lowerer, d: ast.FunctionDeclaration, at: AstNode, targs: readonly ast.DataType[]): number {
    const t = fnTarget(L, d, at, targs);
    const o = L.emit(Op.MAKEFN, posOf(at));
    o.part = t.part; o.ref = t.ref;
    L.targetUsed(o);
    return o.res = L.value();
}

/** A name as a value: a global, a named function, a slot of this body or of a body around it. */
function ident(L: Lowerer, e: ast.QualifiedReference): number {
    if (L.sems.plain(L.type(e))) return NONE;
    const r = L.facts.ref(e);
    if (L.facts.isGlobal(r)) return globalRead(L, r!, e);
    const d = ast.isFunctionDeclaration(r) ? r : undefined;
    if (d && !L.facts.isNested(d)) return fnValue(L, d, e, e.genericArgs);
    const s = L.find(e.reference.$refText, d);
    if (s >= 0) return L.get(s, posOf(e));
    L.unhandled('IDENT', 'a name with no binding in this body', e);
    return NONE;
}

function thisValue(L: Lowerer, e: AstNode): number {
    const s = L.find('this');
    if (s < 0) { L.unhandled('THIS', 'no receiver in this body', e); return NONE; }
    return L.get(s, posOf(e));
}

export function openBranch(L: Lowerer, e: AstNode, open: { n: number }): void {
    L.push(L.open(Op.BRANCH, posOf(e)));
    open.n++;
}

function member(L: Lowerer, e: ast.MemberAccess, open: { n: number }): number {
    const r = L.facts.ref(e);
    const name = e.element.$refText;
    if (L.facts.isGlobal(r)) return L.sems.plain(L.type(e)) ? NONE : globalRead(L, r!, e);
    if (ast.isFunctionDeclaration(r)) return fnValue(L, r, e, e.genericArgs);
    if (ast.isFFIMethodHeader(r)) {
        const o = L.emit(Op.MAKEFN, posOf(e));
        o.part = Target.DECLARED; o.ref = L.contract(ContractKind.EXTERN, undefined, undefined, r, undefined, contractLabel(L, ContractKind.EXTERN, undefined, r));
        return o.res = L.value();
    }
    if (ast.isEnumCase(r) || !e.expr) return NONE;
    if (!L.facts.isValue(e.expr, L)) {
        if (ast.isVariantConstructor(r)) return make(L, e, New.VARIANT, L.mark(), L.name(name));
        const owner = r && (ast.isClassAttributeDecl(r) || ast.isImplementationAttributeDecl(r)) && r.isStatic ? L.sems.ownerDecl(r) : undefined;
        const a = owner ? attrOfDecl(L, owner, name, true) : undefined;
        return a && !L.sems.plain(L.type(e)) ? globalRead(L, a, e) : NONE;
    }
    const b = base(L, e.expr, open);
    const holder = L.sems.bare(L.type(e.expr));
    if (e.isNullable) openBranch(L, e, open);
    if (builtinHolder(L, holder) && L.sems.builtin(holder) !== 'shared') return NONE;
    if (L.sems.builtin(holder) === 'shared') {
        if (name !== 'p') return NONE;
        const v = readPart(L, b, Part.FIELD, L.name(name), L.type(e), e);
        if (v >= 0) last(L).flags |= OpFlag.OWNER;
        return v;
    }
    const shape = L.sems.shape(holder);
    if (holder && shape !== 'struct' && shape !== 'nominal' && shape !== 'named' && shape !== 'join')
        L.unhandled('MEMBER', 'a holder that has no field', e);
    return fieldRead(L, b, holder, name, L.type(e), e);
}

// ---- index ----

/** The index values of an index node, in order; a `[-]` method takes the index without its minus. */
export function indexValues(L: Lowerer, e: ast.IndexAccess | ast.IndexSet | ast.ReverseIndexAccess | ast.ReverseIndexSet): number {
    const list = ast.isReverseIndexAccess(e) || ast.isReverseIndexSet(e) ? [e.index] : e.indexes;
    for (const x of list) L.push(lowerExpr(L, x));
    return list.length;
}

export function unknownCall(L: Lowerer, e: AstNode, name: string, recv: number, mark: number, result: TypeDescription | undefined): number {
    const list = L.list(mark);
    const o = L.emit(Op.CALL, posOf(e));
    o.part = Target.UNKNOWN; o.ref = L.name(name); o.a = recv; o.args = list;
    return L.result(o, result);
}

function indexValue(L: Lowerer, e: ast.IndexAccess | ast.ReverseIndexAccess, open: { n: number }): number {
    const b = base(L, e.expr, open);
    const holder = L.sems.bare(L.type(e.expr));
    const mark = L.mark();
    indexValues(L, e);
    const m = indexGetter(L, e);
    if (m && !unionBound(L, holder)) return methodCall(L, e, m, L.type(e.expr), b, mark, L.type(e));
    if (holder && (holder.kind === 'array' || holder.kind === 'string' || holder.kind === 'string-literal')) {
        L.tmp.length = mark;
        return holder.kind === 'array' ? readPart(L, b, Part.ELEMENT, 0, L.type(e), e) : NONE;
    }
    return unknownCall(L, e, '[]', b, mark, L.type(e));
}

/** The `[]` or `[-]` method an index read calls: a type parameter's is its bound's. */
function indexGetter(L: Lowerer, e: ast.IndexAccess | ast.ReverseIndexAccess): Method | undefined {
    if (ast.isIndexAccess(e)) return L.selected(e, e.expr, '[]', e.indexes.length);
    const holder = L.type(e.expr);
    const ms = L.services.typing.TypeProvider.operatorMethodsOf(L.sems.bare(holder) ?? holder!, '[-]');
    return L.facts.methodOfType(ms.find(m => m.parameters.length === 1) ?? ms[0]) ?? boundMethod(L, holder, '[-]');
}

// ---- chains ----

function isChain(e: AstNode): e is ast.MemberAccess | ast.FunctionCall | ast.IndexAccess | ast.ReverseIndexAccess | ast.DenullExpression {
    return ast.isMemberAccess(e) || ast.isFunctionCall(e) || ast.isIndexAccess(e) || ast.isReverseIndexAccess(e) || ast.isDenullExpression(e);
}

function chain(L: Lowerer, e: ast.Expression, open: { n: number }): number {
    if (ast.isMemberAccess(e)) return member(L, e, open);
    if (ast.isFunctionCall(e)) return lowerCall(L, e, open);
    if (ast.isIndexAccess(e) || ast.isReverseIndexAccess(e)) return indexValue(L, e, open);
    if (!ast.isDenullExpression(e)) return NONE;
    return readPart(L, base(L, e.expr, open), Part.UNWRAPPED, 0, L.type(e), e);
}

/** The value a link of a chain is read from: an optional chain stays open through it. */
export function base(L: Lowerer, e: ast.Expression | undefined, open: { n: number }): number {
    if (!e || !isChain(e) || isParenthesized(e)) return lowerExpr(L, e);
    return withConst(L, chain(L, e, open), e);
}

function chainValue(L: Lowerer, e: ast.Expression): number {
    const open = { n: 0 };
    const v = chain(L, e, open);
    if (!open.n) return v;
    const j = L.joinNew(L.type(e));
    L.joinSet(j, v, posOf(e), e);
    while (open.n--) {
        const at = L.tmp.pop()!;
        L.next(at, Op.ELSE);
        L.close(at);
    }
    return L.joinGet(j, posOf(e));
}

function withConst(L: Lowerer, v: number, e: AstNode): number {
    const t = L.type(e);
    L.typed(v, t);
    if (v < 0 || !readonlyAt(L, e, t)) return v;
    const prev = L.cur.ops.length ? last(L) : undefined;
    if (prev && prev.res === v) { prev.flags |= OpFlag.CONST; return v; }
    const o = L.emit(Op.COPY, posOf(e));
    o.a = v; o.flags = OpFlag.CONST;
    o.res = L.value();
    L.typed(o.res, t);
    return o.res;
}

/** Whether the value of an expression is read-only: by its type, or as the checker types a `let const` name, a global or a const attribute. */
export function readonlyAt(L: Lowerer, e: AstNode, t: TypeDescription | undefined): boolean {
    return L.sems.readonly(t) || (L.facts.constByName(e) && constAble(L, t));
}

/**
 * A type the checker can make const: not a function type, not a pointer handle, and not a
 * process, channel, sender, receiver, inbox or coroutine handle (`nominal_has_const_view`).
 */
export function constAble(L: Lowerer, t: TypeDescription | undefined): boolean {
    const b = L.sems.bare(t);
    const handle = L.sems.builtin(b);
    return !!b && b.kind !== 'function' && L.sems.declKind(L.sems.decl(b)) !== 'opaque' && !L.sems.plain(b) && (!handle || handle === 'shared');
}

// ---- operators ----

/** A type parameter whose bound is a union with an alternative that holds an object. */
export function unionBound(L: Lowerer, named: TypeDescription | undefined): boolean {
    const b = L.sems.bare(named);
    if (!b || b.kind !== 'generic') return false;
    const bound = L.facts.bound(b);
    const r = bound ? L.sems.bare(bound) : undefined;
    if (!r || !isUnionType(r)) return false;
    return r.types.some(m => !L.sems.plain(m));
}

/** The bound of a type parameter when it is a nominal type or a join (`ops_bound`). */
export function boundOf(L: Lowerer, named: TypeDescription | undefined): TypeDescription | undefined {
    const bound = L.facts.bound(named);
    const shape = bound ? L.sems.shape(bound) : undefined;
    return shape === 'nominal' || shape === 'join' || shape === 'struct' ? bound : undefined;
}

export function boundMethod(L: Lowerer, holder: TypeDescription | undefined, name: string): Method | undefined {
    let t = L.sems.bare(holder);
    if (t && t.kind === 'generic') t = boundOf(L, t);
    return t ? L.facts.methodNamed(t, name) : undefined;
}

/** An operator site: a unary or binary operator of the tree, or the `a op b` a compound assignment stands for. */
export interface OpSite {
    node: AstNode;
    op: string;
    binary: boolean;
    left: AstNode;
    method: Method | undefined;
}

function constraintNames(cs: readonly ast.OperatorConstraint[] | undefined, site: OpSite, named: string): boolean {
    for (const c of cs ?? []) {
        if (c.op !== site.op || !!c.isBinary !== site.binary) continue;
        for (const t of [c.leftType, c.rightType, c.operandType])
            if (ast.isReferenceType(t) && !t.parent && t.field?.$refText === named) return true;
    }
    return false;
}

/** UNKNOWN under a union bound, OPERATOR under an operator constraint, else 0 (`ops_operator`). */
export function operatorKind(L: Lowerer, site: OpSite, right?: ast.Expression): number {
    const a = L.sems.bare(L.type(site.left)), b = site.binary && right ? L.sems.bare(L.type(right)) : undefined;
    const named = a && isGenericType(a) ? a : b && isGenericType(b) ? b : undefined;
    if (unionBound(L, a)) return Target.UNKNOWN;
    if (!named || site.method) return 0;
    const name = named.name;
    for (let c: typeof L.cur | undefined = L.cur; c; c = c.up) {
        const n = c.node;
        if (ast.isFunctionDeclaration(n) && constraintNames(n.operatorConstraints, site, name)) return Target.OPERATOR;
        if (c.method && constraintNames(c.method.header.operatorConstraints, site, name)) return Target.OPERATOR;
        if (c.owner && constraintNames(c.owner.operatorConstraints, site, name)) return Target.OPERATOR;
        if (c.impl && constraintNames(c.impl.operatorConstraints, site, name)) return Target.OPERATOR;
    }
    return 0;
}

export function operatorCall(L: Lowerer, site: OpSite, recv: number, arg: number, hasArg: boolean, right?: ast.Expression): number {
    const mark = L.mark(), target = operatorKind(L, site, right);
    if (hasArg) L.push(arg);
    const list = L.list(mark);
    const o = L.emit(Op.CALL, posOf(site.node));
    o.part = target; o.ref = L.name(site.op); o.a = recv; o.args = list;
    return L.result(o, L.type(site.node));
}

function apply(L: Lowerer, site: OpSite, recv: number, right: ast.Expression | undefined): number {
    const kind = operatorKind(L, site, right);
    const m = kind ? undefined : site.method;
    if (!m && !kind) { if (right) lowerExpr(L, right); return NONE; }
    const mark = L.mark();
    if (right) L.push(lowerExpr(L, right));
    if (m) return methodCall(L, site.node, m, L.type(site.left), recv, mark, L.type(site.node));
    const arg = right ? L.tmp[mark] : NONE;
    L.tmp.length = mark;
    return operatorCall(L, site, recv, arg, !!right, right);
}

function applies(L: Lowerer, site: OpSite | undefined, right?: ast.Expression): boolean {
    return !!site && (!!site.method || operatorKind(L, site, right) !== 0);
}

function repush(L: Lowerer, from: number, n: number): number {
    const mark = L.mark();
    for (let k = 0; k < n; k++) L.push(L.tmp[from + k]);
    return mark;
}

function indexStore(L: Lowerer, at: AstNode, set: Method, holder: TypeDescription | undefined, recv: number, from: number, n: number, v: number): number {
    const mark = repush(L, from, n);
    for (let i = n; i < set.params.length - 1; i++) L.push(defaultArg(L, set.params[i], at));
    L.push(v);
    return methodCall(L, at, set, holder, recv, mark, L.void);
}

function indexGet(L: Lowerer, t: ast.IndexAccess | ast.ReverseIndexAccess | ast.IndexSet | ast.ReverseIndexSet, recv: number, from: number, n: number): number {
    const holder = L.type(t.expr);
    if (unionBound(L, holder)) return unknownCall(L, t, '[]', recv, repush(L, from, n), L.type(t));
    const name = ast.isReverseIndexAccess(t) || ast.isReverseIndexSet(t) ? '[-]' : '[]';
    const get = (ast.isIndexAccess(t) ? L.selected(t, t.expr, '[]', n) : undefined) ?? setter(L, holder, name, n) ?? boundMethod(L, holder, name);
    if (get) return methodCall(L, t, get, holder, recv, repush(L, from, n), elementType(L, t, get));
    L.unhandled('INDEX', "a read with no '[]' method", t);
    return NONE;
}

function elementType(L: Lowerer, t: AstNode, get: Method): TypeDescription | undefined {
    if (ast.isIndexAccess(t) || ast.isReverseIndexAccess(t)) return L.type(t);
    const ft = L.type(get.header);
    return ft && isFunctionType(ft) ? ft.returnType : undefined;
}

/** A `[]=` (or `[-]=`) method of a holder that takes `n` indexes and a value. */
function setter(L: Lowerer, holder: TypeDescription | undefined, name: string, n: number): Method | undefined {
    const b = L.sems.bare(holder);
    if (!b) return undefined;
    const ms = L.services.typing.TypeProvider.operatorMethodsOf(b, name);
    const want = name.endsWith('=') ? n + 1 : n;
    return L.facts.methodOfType(ms.find(m => m.parameters.length === want) ??
        ms.find(m => m.parameters.length >= want && m.parameters.slice(want).every(p => p.hasDefault)) ?? ms[0]);
}

function indexSet(L: Lowerer, at: AstNode, set: Method | undefined, t: ast.IndexAccess | ast.ReverseIndexAccess | ast.IndexSet | ast.ReverseIndexSet,
    recv: number, from: number, n: number, v: number): void {
    const holder = L.type(t.expr);
    if (unionBound(L, holder)) {
        const mark = repush(L, from, n);
        L.push(v);
        unknownCall(L, at, '[]=', recv, mark, L.void);
        return;
    }
    const name = ast.isReverseIndexAccess(t) || ast.isReverseIndexSet(t) ? '[-]=' : '[]=';
    set ??= boundMethod(L, holder, name);
    if (set) indexStore(L, at, set, holder, recv, from, n, v);
    else L.unhandled('ASSIGN', "an index store with no '[]=' method", at);
}

/** The method of a unary operator or a step: of the operand's type, or of the bound of a type parameter (`ops_bound`). */
function unaryMethod(L: Lowerer, e: ast.UnaryExpression | ast.PostfixOp): Method | undefined {
    const t = L.type(e.expr);
    return L.facts.unaryMethod(e.expr, e.op, t) ?? L.facts.unaryMethod(e.expr, e.op, boundOf(L, t));
}

/** The operator method of a step (`++`, `--`) on its target's type. */
function stepSite(L: Lowerer, e: ast.UnaryExpression | ast.PostfixOp): OpSite {
    return { node: e, op: e.op, binary: false, left: e.expr, method: unaryMethod(L, e) };
}

function step(L: Lowerer, e: ast.UnaryExpression | ast.PostfixOp): number {
    const t = e.expr;
    const post = ast.isPostfixOp(e), site = stepSite(L, e), calls = applies(L, site);
    if (!t) return NONE;
    if (ast.isQualifiedReference(t)) {
        if (!calls) return NONE;
        const s = L.find(t.reference.$refText);
        const old = lowerExpr(L, t), r = apply(L, site, old, undefined);
        if (s >= 0 && L.cur.slots[s].kind !== SlotKind.CAPTURE) L.set(s, r, posOf(e), e);
        return post ? old : r;
    }
    if (ast.isMemberAccess(t)) {
        const b = lowerExpr(L, t.expr);
        const holder = L.sems.bare(L.type(t.expr));
        if (!calls) { write(L, e, b); return NONE; }
        const { part, ref } = fieldPart(L, holder, undefined, t.element.$refText);
        const old = fieldRead(L, b, holder, t.element.$refText, L.type(t), t), r = apply(L, site, old, undefined);
        store(L, b, part, ref, r, e, L.type(t));
        return post ? old : r;
    }
    if (ast.isIndexAccess(t) || ast.isReverseIndexAccess(t)) {
        const b = lowerExpr(L, t.expr), from = L.mark(), n = indexValues(L, t);
        if (indexGetter(L, t) || unionBound(L, L.type(t.expr))) {
            const old = indexGet(L, t, b, from, n);
            const r = calls ? apply(L, site, old, undefined) : NONE;
            indexSet(L, e, setter(L, L.type(t.expr), ast.isIndexAccess(t) ? '[]=' : '[-]=', n), t, b, from, n, r);
            L.tmp.length = from;
            return post ? old : r;
        }
        L.tmp.length = from;
        if (!calls) { write(L, e, b); return NONE; }
        const old = readPart(L, b, Part.ELEMENT, 0, L.type(t), t);
        const r = apply(L, site, old, undefined);
        store(L, b, Part.ELEMENT, 0, r, e, L.type(t));
        return post ? old : r;
    }
    lowerExpr(L, t);
    L.unhandled('POSTOP', 'a target that is no name, field or element', e);
    return NONE;
}

function unary(L: Lowerer, e: ast.UnaryExpression): number {
    if (e.op === '++' || e.op === '--') return step(L, e);
    if (!e.expr) return NONE;
    const site: OpSite = { node: e, op: e.op, binary: false, left: e.expr, method: unaryMethod(L, e) };
    if (!applies(L, site)) { lowerExpr(L, e.expr); return NONE; }
    return apply(L, site, lowerExpr(L, e.expr), undefined);
}

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

function binary(L: Lowerer, e: ast.BinaryExpression): number {
    if (e.op === '&&' || e.op === '||' || e.op === '??') {
        const j = L.joinNew(e.op === '??' ? L.type(e) : L.bool);
        const at = posOf(e);
        L.joinSet(j, lowerExpr(L, e.left), at, e);
        const b = L.open(Op.BRANCH, at);
        L.joinSet(j, lowerExpr(L, e.right), at, e);
        L.next(b, Op.ELSE);
        L.close(b);
        return L.joinGet(j, at);
    }
    if (!e.left) return NONE;
    const site: OpSite = { node: e, op: e.op, binary: true, left: e.left, method: L.selected(e, e.left, e.op, 1) };
    if (!applies(L, site, e.right)) { lowerExpr(L, e.left); lowerExpr(L, e.right); return NONE; }
    return apply(L, site, lowerExpr(L, e.left), e.right);
}

// ---- assignment ----

function setName(L: Lowerer, e: AstNode, t: ast.QualifiedReference, v: number): void {
    const s = L.find(t.reference.$refText);
    if (s < 0) { L.unhandled('ASSIGN', 'a name with no binding in this body', e); return; }
    if (L.cur.slots[s].kind === SlotKind.CAPTURE || L.sems.plain(L.type(e)) || isPack(v)) return;
    const o = L.emit(Op.SET, posOf(e));
    o.a = s; o.b = v;
}

function assigned(L: Lowerer, plain: boolean, bin: OpSite | undefined, right: ast.Expression, old: number): number {
    if (plain) return lowerExpr(L, right);
    if (applies(L, bin, right)) return apply(L, bin!, old, right);
    lowerExpr(L, right);
    return NONE;
}

/** `t = v`, `t op= v`, `a[i] = v`, `a[-i] = v` (`assign`). */
function assign(L: Lowerer, e: ast.BinaryExpression | ast.IndexSet | ast.ReverseIndexSet): number {
    if (!ast.isBinaryExpression(e)) return assignIndex(L, e, e, true, undefined, e.value);
    const t = e.left, plain = e.op === '=';
    const bin: OpSite | undefined = plain ? undefined : { node: e, op: e.op.slice(0, -1), binary: true, left: e.left, method: L.selected(e, e.left, e.op.slice(0, -1), 1) };
    const calls = applies(L, bin, e.right);
    if (!t) { lowerExpr(L, e.right); return NONE; }
    if (ast.isQualifiedReference(t)) {
        const v = assigned(L, plain, bin, e.right, calls ? lowerExpr(L, t) : NONE);
        if (plain || calls) setName(L, e, t, v);
        return v;
    }
    if (ast.isMemberAccess(t)) {
        const r = L.facts.ref(t);
        const fixed = t.expr && !L.facts.isValue(t.expr, L) && ast.isClassAttributeDecl(r) && r.isStatic ? r : undefined;
        if (fixed) {
            const v = assigned(L, plain, bin, e.right, calls ? lowerExpr(L, t) : NONE);
            const g = L.mapGet(fixed);
            if (g >= 0) publish(L, g, v, posOf(e));
            return v;
        }
        const b = lowerExpr(L, t.expr);
        const holder = L.sems.bare(L.type(t.expr));
        const { part, ref } = fieldPart(L, holder, undefined, t.element.$refText);
        const v = assigned(L, plain, bin, e.right, calls ? fieldRead(L, b, holder, t.element.$refText, L.type(t), t) : NONE);
        const s = store(L, b, part, ref, v, e, L.type(t));
        // the checker types a `let const` attribute read-only: `init` fills it with any value
        if (s && attrOf(L, holder, t.element.$refText, false)?.isConst) s.flags |= OpFlag.CONST;
        return v;
    }
    if (ast.isIndexAccess(t) || ast.isReverseIndexAccess(t)) return assignIndex(L, e, t, plain, bin, e.right, calls);
    lowerExpr(L, t);
    lowerExpr(L, e.right);
    L.unhandled('ASSIGN', 'a target that is no name, field or element', e);
    return NONE;
}

function assignIndex(L: Lowerer, e: AstNode, t: ast.IndexAccess | ast.ReverseIndexAccess | ast.IndexSet | ast.ReverseIndexSet,
    plain: boolean, bin: OpSite | undefined, right: ast.Expression, calls = false): number {
    const b = lowerExpr(L, t.expr), from = L.mark(), n = indexValues(L, t);
    const holder = L.type(t.expr), bare = L.sems.bare(holder);
    const reverse = ast.isReverseIndexAccess(t) || ast.isReverseIndexSet(t);
    const get = ast.isIndexAccess(t) || ast.isReverseIndexAccess(t) ? indexGetter(L, t) : undefined;
    const set = setter(L, holder, reverse ? '[-]=' : '[]=', n) ?? boundMethod(L, holder, reverse ? '[-]=' : '[]=');
    if (get || set || unionBound(L, holder)) {
        const v = assigned(L, plain, bin, right, plain ? NONE : indexGet(L, t, b, from, n));
        indexSet(L, e, set, t, b, from, n, v);
        L.tmp.length = from;
        return v;
    }
    if (bare && bare.kind === 'array') {
        L.tmp.length = from;
        const v = assigned(L, plain, bin, right, calls ? readPart(L, b, Part.ELEMENT, 0, elemOf(L, t), t) : NONE);
        store(L, b, Part.ELEMENT, 0, v, e, elemOf(L, t));
        return v;
    }
    const v = lowerExpr(L, right);
    L.push(v);
    unknownCall(L, e, '[]=', b, from, L.void);
    return v;
}

function elemOf(L: Lowerer, t: ast.IndexAccess | ast.ReverseIndexAccess | ast.IndexSet | ast.ReverseIndexSet): TypeDescription | undefined {
    return ast.isIndexAccess(t) || ast.isReverseIndexAccess(t) ? L.type(t) : L.sems.elem(L.type(t.expr));
}

// ---- literals ----

function tuple(L: Lowerer, e: ast.TupleExpression): number {
    const mark = L.mark();
    for (const x of e.expressions) {
        let v = lowerExpr(L, x);
        if (isPack(v)) { L.unhandled('TUPLE', 'a tuple inside a tuple', e); v = NONE; }
        L.push(v);
    }
    return L.pack(mark);
}

export function make(L: Lowerer, e: AstNode, kind: New, mark: number, ref: number): number {
    const list = L.list(mark);
    const o = L.emit(Op.NEW, posOf(e));
    o.part = kind; o.args = list; o.ref = ref;
    return o.res = L.value();
}

export function copied(L: Lowerer, v: number): number {
    if (v >= 0) last(L).flags |= OpFlag.COPIED;
    return v;
}

function array(L: Lowerer, e: ast.ArrayConstructionExpression): number {
    const mark = L.mark();
    let spread = false;
    for (const x of e.values ?? []) {
        let v: number;
        if (ast.isArraySpreadExpression(x)) {
            v = copied(L, readPart(L, lowerExpr(L, x.expr), Part.ELEMENT, 0, L.sems.elem(L.type(x.expr)), x));
            spread = true;
        } else v = lowerExpr(L, x.expr);
        if (v >= 0) L.push(v);
    }
    const made = make(L, e, New.ARRAY, mark, NONE);
    return spread ? copied(L, made) : made;
}

function pushField(L: Lowerer, mark: number, v: number, name: string): void {
    const names = L.cur.names;
    for (let i = mark; i + 1 < L.tmp.length; i += 2) {
        const ref = L.tmp[i + 1];
        if (ref >= 0 && names[ref] === name) { L.tmp[i] = v; return; }
    }
    if (v < 0) return;
    L.push(v);
    L.push(L.name(name));
}

function pushFields(L: Lowerer, mark: number, v: number, t: TypeDescription | undefined, at: AstNode, skip: readonly (string | undefined)[], except: number): void {
    const fields = structFields(L, t);
    if (!fields) {
        const r = copied(L, readPart(L, v, Part.FIELDS, 0, undefined, at));
        if (r >= 0) { L.push(r); L.push(NONE); }
        return;
    }
    for (const f of fields) {
        if (skip.some((s, k) => k !== except && s === f.name)) continue;
        pushField(L, mark, copied(L, fieldRead(L, v, t, f.name, f.type, at)), f.name);
    }
}

export function restStruct(L: Lowerer, v: number, t: TypeDescription | undefined, at: AstNode, skip: readonly (string | undefined)[], except: number): number {
    const mark = L.mark();
    pushFields(L, mark, v, t, at, skip, except);
    return copied(L, make(L, at, New.STRUCT, mark, NONE));
}

export function restArray(L: Lowerer, v: number, elem: TypeDescription | undefined, at: AstNode): number {
    const mark = L.mark(), r = copied(L, readPart(L, v, Part.ELEMENT, 0, elem, at));
    if (r >= 0) L.push(r);
    return copied(L, make(L, at, New.ARRAY, mark, NONE));
}

function structure(L: Lowerer, e: ast.NamedStructConstructionExpression | ast.AnonymousStructConstructionExpression): number {
    const mark = L.mark();
    let any = false;
    for (const x of ast.isNamedStructConstructionExpression(e) ? e.fields : []) {
        if (ast.isStructSpreadExpression(x)) {
            pushFields(L, mark, lowerExpr(L, x.expression), L.type(x.expression), x, [], -1);
            any = true;
            continue;
        }
        const v = lowerExpr(L, x.expr);
        if (!x.name) { L.unhandled('STRUCT', 'an item with no name', x); continue; }
        pushField(L, mark, v, x.name);
    }
    const made = make(L, e, New.STRUCT, mark, NONE);
    return any ? copied(L, made) : made;
}

// ---- control ----

function ifValue(L: Lowerer, e: ast.ConditionalExpression, i: number): number {
    lowerExpr(L, e.conditions[i]);
    const t = L.type(e), at = posOf(e);
    const j = L.joinNew(t);
    const b = L.open(Op.BRANCH, at);
    L.joinSet(j, lowerExpr(L, e.thens[i]), at, e);
    L.next(b, Op.ELSE);
    L.joinSet(j, i + 1 < e.conditions.length ? ifValue(L, e, i + 1) : lowerExpr(L, e.elseExpr), at, e);
    L.close(b);
    return L.joinGet(j, at);
}

function doValue(L: Lowerer, e: ast.DoExpression): number {
    const c = L.cur, at = posOf(e);
    const j = L.joinNew(L.type(e)), result = c.result;
    const block = c.block, loop = c.loop, binds = L.binds.length;
    c.block = L.open(Op.DO, at);
    c.result = j; c.loop = NONE;
    lowerStmt(L, e.body);
    L.close(c.block);
    L.binds.length = binds;
    c.block = block; c.loop = loop; c.result = result;
    return L.joinGet(j, at);
}

/** A lambda, a `when` body or a `with` builder: its body, then MAKEFN with its captures. */
export function lambda(L: Lowerer, e: AstNode, flags: number, pos?: { line: number; col: number }): number {
    const id = L.fn(BodyKind.LAMBDA, flags, undefined, ast.isLambdaExpression(e) ? e : undefined, undefined, undefined, NONE, e, pos);
    return makeFn(L, id, pos ?? posOf(e));
}

export function makeFn(L: Lowerer, body: number, at: At): number {
    const mark = L.mark();
    for (const s of L.p.bodies[body].slots) if (s.kind === SlotKind.CAPTURE) L.push(L.get(s.outer, at));
    const list = L.list(mark);
    const o = L.emit(Op.MAKEFN, at);
    o.part = Target.BODY; o.ref = body; o.args = list;
    L.targetUsed(o);
    return o.res = L.value();
}

function channel(L: Lowerer, e: ast.ChannelConstructionExpression | ast.InboxConstructionExpression): number {
    lowerExpr(L, e.capacity);
    if (ast.isChannelConstructionExpression(e)) return make(L, e, New.HANDLE, L.mark(), NONE);
    const mark = L.mark();
    L.push(make(L, e, New.HANDLE, L.mark(), NONE));
    L.push(make(L, e, New.HANDLE, L.mark(), NONE));
    return L.pack(mark);
}

function withValue(L: Lowerer, e: ast.ChannelBuilderExpression): number {
    const ch = lowerExpr(L, ast.isMemberAccess(e.target) ? e.target.expr : e.target);
    const pos = e.block ? posOf(e.block) : keywordPos(e, '=>');
    const fn = lambda(L, e, BodyFlag.BUILDER, pos);
    let o = L.emit(Op.RUN, posOf(e));
    o.a = fn;
    const r = L.result(o, L.type(e.block ?? e.expr));
    o = L.emit(Op.SEND, posOf(e));
    o.a = ch; o.b = isPack(r) ? NONE : r;
    return NONE;
}

function whenValue(L: Lowerer, e: ast.WhenExpression): number {
    const h = lowerExpr(L, e.handle), fn = lambda(L, e, BodyFlag.WHEN, posOf(e.binder ?? e));
    const ask = !!e.expr;
    const o = L.emit(ask ? Op.ASK : Op.POST, posOf(e));
    o.a = h; o.b = fn;
    if (!ask) return NONE;
    if (detached(L, e.expr!)) o.flags |= OpFlag.DETACHED;
    return L.sems.plain(L.type(e)) ? NONE : (o.res = L.value());
}

/** The value of a `when` expression is a fresh object, not one of the owner's (the checker's `detached`). */
function detached(L: Lowerer, e: ast.Expression): boolean {
    return ast.isArrayConstructionExpression(e) || ast.isNamedStructConstructionExpression(e) || ast.isNewExpression(e) ||
        (ast.isFunctionCall(e) && ast.isMemberAccess(e.expr) && ['slice', 'concat', 'copy'].includes(e.expr.element.$refText) && !L.sems.plain(L.type(e)));
}

function yieldValue(L: Lowerer, e: ast.YieldExpression): number {
    const v = lowerExpr(L, e.expr), mark = L.mark();
    if (isPack(v)) for (let k = 0; k < L.packN(v); k++) L.push(L.packAt(v, k));
    const list = L.list(mark);
    const o = L.emit(Op.YIELD, posOf(e));
    if (isPack(v)) o.args = list; else o.a = v;
    return L.result(o, L.type(e));
}

/** A position of a keyword of a node, 1-based. */
function keywordPos(node: AstNode, keyword: string): At {
    const leaves = node.$cstNode ? [...streamLeaves(node.$cstNode)] : [];
    const k = leaves.find(l => l.text === keyword);
    return k ? { line: k.range.start.line + 1, col: k.range.start.character + 1 } : posOf(node);
}

function* streamLeaves(n: NonNullable<AstNode['$cstNode']>): Generator<NonNullable<AstNode['$cstNode']>> {
    if (!isCompositeCstNode(n)) { yield n; return; }
    for (const c of n.content) yield* streamLeaves(c);
}

// ---- silent expressions ----

/** A plain expression made only of names, fields, elements and operators gives no operation (`silent`). */
function silent(L: Lowerer, e: AstNode | undefined): boolean {
    if (!e) return true;
    if (literal(e) || ast.isThisExpression(e) || ast.isQualifiedReference(e)) return true;
    if (ast.isMemberAccess(e)) return silent(L, e.expr);
    if (ast.isIndexAccess(e))
        return !L.selected(e, e.expr, '[]', e.indexes.length) && !unionBound(L, L.type(e.expr)) && silent(L, e.expr) && e.indexes.every(i => silent(L, i));
    if (ast.isUnaryExpression(e))
        return e.op !== '++' && e.op !== '--' && !unaryMethod(L, e) && L.sems.plain(L.type(e.expr)) && silent(L, e.expr);
    if (ast.isBinaryExpression(e)) {
        if (ASSIGN_OPS.has(e.op)) return false;
        return !L.selected(e, e.left, e.op, 1) && L.sems.plain(L.type(e.left)) && L.sems.plain(L.type(e.right)) && silent(L, e.left) && silent(L, e.right);
    }
    if (ast.isConditionalExpression(e))
        return e.conditions.length === 1 && silent(L, e.conditions[0]) && silent(L, e.thens[0]) && silent(L, e.elseExpr);
    return false;
}

/** The names of a silent expression inside a function value are still resolved, so their holders are captured. */
function touch(L: Lowerer, e: AstNode | undefined): void {
    if (!e) return;
    if (ast.isThisExpression(e)) L.find('this');
    if (ast.isQualifiedReference(e) && !L.facts.isGlobal(L.facts.ref(e)) && !L.sems.plain(L.type(e))) {
        const r = L.facts.ref(e);
        L.find(e.reference.$refText, ast.isFunctionDeclaration(r) ? r : undefined);
    }
    for (const child of children(e)) touch(L, child);
}

function children(e: AstNode): AstNode[] {
    if (ast.isMemberAccess(e)) return [e.expr];
    if (ast.isIndexAccess(e)) return [e.expr, ...e.indexes];
    if (ast.isUnaryExpression(e)) return [e.expr];
    if (ast.isBinaryExpression(e)) return [e.left, e.right];
    if (ast.isConditionalExpression(e)) return [...e.conditions, ...e.thens, ...(e.elseExpr ? [e.elseExpr] : [])];
    return [];
}

// ---- the dispatcher ----

export function lowerExpr(L: Lowerer, e: ast.Expression | AstNode | undefined): number {
    if (!e) return NONE;
    if (!(L.p.bodies[L.cur.body].flags & BodyFlag.CORO) && L.sems.plain(L.type(e)) && silent(L, e)) {
        if (L.cur.up) touch(L, e);
        return NONE;
    }
    let v = NONE;
    if (literal(e) || ast.isWildcardExpression(e) || ast.isUnreachableExpression(e)) return NONE;
    if (ast.isStringConstructionExpression(e)) { lowerExpr(L, e.expr); return NONE; }
    if (ast.isInstanceCheckExpression(e)) { lowerExpr(L, e.left); return NONE; }
    if (ast.isThisExpression(e)) v = thisValue(L, e);
    else if (ast.isQualifiedReference(e)) v = ident(L, e);
    else if (ast.isUnaryExpression(e)) v = unary(L, e);
    else if (ast.isPostfixOp(e)) v = step(L, e);
    else if (ast.isBinaryExpression(e)) { if (ASSIGN_OPS.has(e.op)) return assign(L, e); v = binary(L, e); }
    else if (ast.isIndexSet(e) || ast.isReverseIndexSet(e)) return assign(L, e);
    else if (isChain(e)) v = chainValue(L, e);
    else if (ast.isTypeCastExpression(e)) { v = lowerExpr(L, e.left); if (L.sems.plain(L.type(e))) v = NONE; }
    else if (ast.isTupleExpression(e)) return tuple(L, e);
    else if (ast.isArrayConstructionExpression(e)) v = array(L, e);
    else if (ast.isNamedStructConstructionExpression(e) || ast.isAnonymousStructConstructionExpression(e)) v = structure(L, e);
    else if (ast.isConditionalExpression(e)) v = ifValue(L, e, 0);
    else if (ast.isMatchExpression(e)) v = lowerMatch(L, e);
    else if (ast.isSelectExpression(e)) v = lowerSelect(L, e);
    else if (ast.isLetInExpression(e)) {
        const binds = L.binds.length;
        for (const d of e.vars) lowerLetIn(L, d);
        v = lowerExpr(L, e.expr);
        L.binds.length = binds;
    }
    else if (ast.isNewExpression(e)) v = lowerNew(L, e);
    else if (ast.isLambdaExpression(e)) v = lambda(L, e, 0);
    else if (ast.isChannelConstructionExpression(e) || ast.isInboxConstructionExpression(e)) v = channel(L, e);
    else if (ast.isSpawnExpression(e)) v = lowerSpawn(L, e);
    else if (ast.isChannelBuilderExpression(e)) v = withValue(L, e);
    else if (ast.isWhenExpression(e)) v = whenValue(L, e);
    else if (ast.isYieldExpression(e)) v = yieldValue(L, e);
    else if (ast.isThrowExpression(e)) {
        v = lowerExpr(L, e.expr);
        L.emit(Op.FAIL, posOf(e)).a = isPack(v) ? NONE : v;
        return NONE;
    }
    else if (ast.isCoroutineExpression(e)) {
        const fn = lowerExpr(L, e.fn);
        const o = L.emit(Op.MAKECORO, posOf(e));
        o.a = fn;
        v = o.res = L.value();
    }
    else if (ast.isDoExpression(e)) v = doValue(L, e);
    else if (ast.isProcessStaticCall(e) || ast.isStringStaticCall(e)) v = lowerCall(L, e, { n: 0 });
    else if (ast.isProcessPidExpression(e) || ast.isProcessYieldExpression(e) || ast.isProcessSelfExpression(e)) return NONE;
    else { L.unhandled('EXPR', e.$type, e); return NONE; }
    return withConst(L, v, e);
}

function lowerLetIn(L: Lowerer, d: ast.VariableDeclaration): void {
    lowerLet(L, d, d);
}

