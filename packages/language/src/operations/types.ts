/**
 * The type data the analysis reads instead of the checker's types, port of the compiler's
 * `tc_ops_types.c`: the type table with the parts of each type, which function types fit a
 * run, which bodies may answer an interface call, and which globals hold a function body.
 */

import type { AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import {
    containsGenericType, isChannelType, isClassType, isCoroutineType, isFunctionType, isProcessType, isReceiverType, isSenderType, isStructType,
    isTupleType, isVariantConstructorType, isVariantType, type TypeDescription
} from '../typing/type-c-types.js';
import { BodyFlag, BodyKind, ContractKind, NONE, Op, New, Target, TypeFlag, TypeKind, typeOf, type OpsType } from './form.js';
import type { Lowerer } from './lower.js';

const MAX_TYPES = 1 << 16;
const MAX_DEPTH = 12;

function kindOf(L: Lowerer, b: TypeDescription): { kind: TypeKind; decl: AstNode | undefined } {
    const shape = L.sems.shape(b);
    switch (shape) {
        case 'function': return { kind: TypeKind.FUNCTION, decl: undefined };
        case 'array': return { kind: TypeKind.ARRAY, decl: undefined };
        case 'struct': return { kind: TypeKind.STRUCT, decl: L.sems.decl(b) };
        case 'tuple': return { kind: TypeKind.OTHER, decl: undefined };
        case 'join': return { kind: TypeKind.INTERFACE, decl: undefined };
        case 'nominal': {
            if (L.sems.builtin(b)) return { kind: TypeKind.OTHER, decl: undefined };
            const d = L.sems.decl(b);
            switch (L.sems.declKind(d)) {
                case 'class': return { kind: TypeKind.CLASS, decl: d };
                case 'struct': return { kind: TypeKind.STRUCT, decl: d };
                case 'variant': return { kind: TypeKind.VARIANT, decl: d };
                case 'interface': return { kind: TypeKind.INTERFACE, decl: d };
                case 'opaque': return { kind: TypeKind.HANDLE, decl: d };
                default: return { kind: TypeKind.OPEN, decl: d };
            }
        }
        default: return { kind: TypeKind.OPEN, decl: undefined };
    }
}

/** The entry of a type in the table, made the first time it is met (`ops_type`); -1 for a type that holds no object. */
export function typeEntry(L: Lowerer, t: TypeDescription | undefined): number {
    if (!t || L.sems.plain(t)) return NONE;
    const b = L.sems.bare(t);
    if (!b || L.sems.plain(b)) return NONE;
    const text = L.sems.text(b);
    const key = `type:${text}`;
    const at = L.mapGet(key);
    if (at >= 0) return at;
    const { kind, decl } = kindOf(L, b);
    const ft = L.sems.resolve(b);
    const entry: OpsType = {
        type: b, text, decl, kind, flags: 0, parts: [], fits: [],
        nparams: kind === TypeKind.FUNCTION && isFunctionType(ft) ? ft.parameters.length : 0
    };
    L.p.types.push(entry);
    L.mapPut(key, L.p.types.length - 1);
    return L.p.types.length - 1;
}

function partsOf(L: Lowerer, id: number): (TypeDescription | undefined)[] {
    const e = L.p.types[id];
    const r = L.sems.resolve(e.type);
    switch (e.kind) {
        case TypeKind.FUNCTION:
            return isFunctionType(r) ? [...r.parameters.map(p => p.type), r.returnType] : [];
        case TypeKind.ARRAY:
            return [L.sems.elem(e.type)];
        case TypeKind.STRUCT:
            return isStructType(r) ? r.fields.map(f => f.type) : [];
        case TypeKind.CLASS:
            return isClassType(r) ? r.attributes.filter(a => !a.isStatic).map(a => a.type) : [];
        case TypeKind.VARIANT: {
            const v = isVariantConstructorType(r) ? r.baseVariant : r;
            return isVariantType(v) ? v.constructors.flatMap(c => c.parameters.map(p => p.type)) : [];
        }
        case TypeKind.OTHER:
            if (isTupleType(r)) return [...r.elementTypes];
            if (isProcessType(r)) return [r.valueType];
            if (isChannelType(r) || isSenderType(r) || isReceiverType(r)) return [r.elementType];
            if (isCoroutineType(r)) return [L.services.typing.TypeFactory.createFunctionType(r.parameters, r.yieldType, 'fn', [], undefined)];
            return [];
        default:
            return [];
    }
}

function fillParts(L: Lowerer): void {
    const types = L.p.types;
    const depth: number[] = types.map(() => 0), from: number[] = types.map(() => NONE);
    const grows = (holder: number, t: number) => {
        for (let a = holder; a >= 0; a = from[a])
            if (types[a].decl && types[a].decl === types[t].decl && types[a].text !== types[t].text) return true;
        return false;
    };
    for (let i = 0; i < types.length; i++) {
        if (i >= MAX_TYPES || depth[i] >= MAX_DEPTH) { types[i].kind = TypeKind.OPEN; continue; }
        const parts: number[] = [];
        const components: NonNullable<OpsType['components']> = [];
        types[i].components = components;
        const signature = L.sems.resolve(types[i].type);
        const attributes = isClassType(signature) ? signature.attributes.filter(a => !a.isStatic) : undefined;
        const inputs = ast.isFunctionType(signature?.node) ? signature.node.header?.args : undefined;
        for (const p of partsOf(L, i)) {
            const known = types.length, t = typeEntry(L, p ?? L.services.typing.TypeFactory.createAnyType());
            components.push({ type: t, readonly: !!attributes?.[components.length]?.isConst || L.sems.readonly(p), flows: !!inputs?.[components.length]?.flows });
            if (t < 0) continue;
            if (t >= known) {
                depth[t] = depth[i] + 1; from[t] = i;
                if (grows(i, t)) types[t].kind = TypeKind.OPEN;
            }
            parts.push(t);
        }
        types[i].parts = parts;
        const r = L.sems.resolve(types[i].type);
        if (types[i].kind === TypeKind.STRUCT && isStructType(r)) types[i].fields = r.fields.map(f => f.name);
        if (attributes) types[i].fields = attributes.map(a => a.name);
        if (types[i].kind === TypeKind.ARRAY) { const e = L.sems.elem(types[i].type); types[i].elem = e && L.sems.text(e); }
    }
}

function holdsFunctions(L: Lowerer): void {
    const types = L.p.types;
    for (const t of types) if (t.kind === TypeKind.FUNCTION || t.kind === TypeKind.OPEN || t.kind === TypeKind.INTERFACE) t.flags |= TypeFlag.FN;
    for (let changed = true; changed;) {
        changed = false;
        for (const t of types)
            if (!(t.flags & TypeFlag.FN) && t.parts.some(k => types[k].flags & TypeFlag.FN)) { t.flags |= TypeFlag.FN; changed = true; }
    }
}

function functionFits(L: Lowerer): void {
    const types = L.p.types;
    for (const b of L.p.bodies) for (const o of b.ops) {
        const t = o.kind === Op.MAKEFN ? typeOf(b, o.res) : o.kind === Op.RUN ? typeOf(b, o.a) : NONE;
        if (t >= 0 && types[t].kind === TypeKind.FUNCTION) types[t].flags |= o.kind === Op.MAKEFN ? TypeFlag.MADE : TypeFlag.RUN;
    }
    const utils = L.services.typing.TypeUtils;
    types.forEach((site, t) => {
        if (!(site.flags & TypeFlag.RUN)) return;
        site.fits = [];
        types.forEach((made, m) => {
            if (!(made.flags & TypeFlag.MADE) || made.nparams !== site.nparams) return;
            if (m === t || utils.isAssignable(made.type, site.type).success) site.fits.push(m);
        });
    });
}

function ownerFits(L: Lowerer, d: AstNode | undefined, targs: readonly TypeDescription[], instance: boolean, iface: TypeDescription | undefined): boolean {
    if (!iface || !ast.isTypeDeclaration(d)) return true;
    const generic = d.genericParameters.length > 0;
    if (generic && !(instance && targs.length >= d.genericParameters.length)) return true;
    const key = `fit:${L.sems.text(iface)}`;
    const own = L.services.typing.TypeFactory.createReferenceType(d, generic ? targs.slice(0, d.genericParameters.length) : [], d);
    const known = L.mapGet(d, `${key}<${targs.map(t => L.sems.text(t)).join(',')}>`);
    if (known >= 0) return known === 1;
    const r = L.services.typing.TypeUtils.isAssignable(own, iface).success || namesInterface(L, d, iface);
    L.mapPut(d, r ? 1 : 0, `${key}<${targs.map(t => L.sems.text(t)).join(',')}>`);
    return r;
}

/** The class names the interface or adopts an `impl` that declares it. */
function namesInterface(L: Lowerer, d: ast.TypeDeclaration, iface: TypeDescription): boolean {
    const want = L.sems.decl(iface);
    const def = d.definition;
    if (!want || !ast.isClassType(def)) return false;
    return def.superTypes.some(s => ast.isReferenceType(s) && s.field?.ref === want) ||
        def.implementations.some(c => { const i = c.type?.field?.ref; return ast.isTypeDeclaration(i) && ast.isImplementationType(i.definition) &&
            i.definition.superTypes.some(s => ast.isReferenceType(s) && s.field?.ref === want); });
}

function interfaceFits(L: Lowerer): void {
    for (const k of L.p.contracts) {
        if (k.kind !== ContractKind.INTERFACE) continue;
        const names = ast.isMethodHeader(k.node) ? k.node.names : [];
        k.fits = [];
        const open = !!k.iface && containsGenericType(k.iface);
        L.p.bodies.forEach((b, i) => {
            if ((b.kind !== BodyKind.METHOD && b.kind !== BodyKind.PROTOTYPE) || (b.flags & BodyFlag.STATIC)) return;
            if ((b.flags & BodyFlag.GENERIC) && !open) return;
            const m = ast.isClassMethod(b.node) ? b.node.method : undefined;
            if (!m || b.params.length !== k.nparams || !names.every(n => m.names.includes(n))) return;
            if (ownerFits(L, b.owner, b.targs, (b.flags & BodyFlag.INSTANCE) !== 0, k.iface)) k.fits.push(i);
        });
    }
}

// ---- globals that hold a function ----

function madeBy(L: Lowerer, v: number) {
    const ops = L.cur.ops;
    for (let i = ops.length - 1; v >= 0 && i >= 0; i--) if (ops[i].res === v) return ops[i];
    return undefined;
}

function fnBody(L: Lowerer, v: number): number {
    const m = madeBy(L, v);
    return m && m.kind === Op.MAKEFN && m.part === Target.BODY && !m.args ? m.ref : NONE;
}

function holdFn(L: Lowerer, g: number, field: string | undefined, body: number): void {
    if (L.p.gfns.some(f => f.global === g && f.body === body && f.field === field)) return;
    L.p.gfns.push({ global: g, field, body });
}

/** PUBLISH of a global's value; a function body it may hold is recorded (`ops_publish`). */
export function publish(L: Lowerer, g: number, v: number, at: { line: number; col: number }): void {
    if (v === NONE) return;
    const m = madeBy(L, v);
    const body = fnBody(L, v);
    if (body >= 0) holdFn(L, g, undefined, body); else L.p.globals[g].open = true;
    if (m && m.kind === Op.NEW && m.part === New.STRUCT) {
        const pool = L.cur.pool, n = pool[m.args];
        for (let i = 0; i + 1 < n; i += 2) {
            const name = pool[m.args + 2 + i];
            const fb = name >= 0 ? fnBody(L, pool[m.args + 1 + i]) : NONE;
            if (fb >= 0) holdFn(L, g, L.cur.names[name], fb);
        }
    }
    const o = L.emit(Op.PUBLISH, at);
    o.a = v; o.ref = g;
}

function globalFns(L: Lowerer): void {
    const sorted = [];
    for (let g = 0; g < L.p.globals.length; g++) {
        L.p.globals[g].fns = sorted.length;
        for (const f of L.p.gfns) if (f.global === g) sorted.push(f);
        L.p.globals[g].nfns = sorted.length - L.p.globals[g].fns;
    }
    L.p.gfns = sorted;
}

export function typesFinish(L: Lowerer): void {
    globalFns(L);
    functionFits(L);
    fillParts(L);
    holdsFunctions(L);
    interfaceFits(L);
}
