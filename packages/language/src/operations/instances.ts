/**
 * The checked copies of generic code a program uses (the compiler's `tc_chk_instance.c`, read
 * by `reg_instances`). The language server types a generic body once, with its type
 * parameters; a copy here is that body with its type parameters bound, made in the order the
 * compiler's checker makes them: each body of the program in turn, then each copy in turn.
 *
 * A copy is made for a call of a generic function by its name with concrete type arguments
 * (written or inferred), for a `new` of a generic class with concrete type arguments (every
 * method of the class without type parameters of its own), and for a call by name
 * (`recv.m(…)`) of a method with type parameters of its own, written or inferred, on a class
 * with concrete type arguments or none. An operator call of such a method (`a + b`, `a[i]`,
 * `a(x)`) calls the generic body. There is none for a nested generic function, a
 * static method called through the bare name of a generic class, or a method of an `impl`.
 * Namespace functions used as values can take their bindings from an expected signature.
 *
 * A copy whose own check fails is left out (`Lowerer.isFailedCopy`), as the compiler's checker
 * drops it: a call of it calls the generic body. Its body is still walked for the copies it
 * makes, as the compiler scans a failed copy.
 */

import { AstUtils, type AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import { isClassType, isFunctionType, isReferenceType, type TypeDescription } from '../typing/type-c-types.js';
import type { Method } from './facts.js';
import type { Bindings } from './form.js';
import { bindingsOf, mentionsTypeParameter } from './calls.js';
import { instanceKey, type Lowerer } from './lower.js';

/** A body to walk for the copies it makes: its code and the type arguments bound in it. */
interface Pending { node: AstNode | undefined; bindings: Bindings | undefined }

/** The type arguments of a generic function at a use by its name, with the body's own bindings put in. */
export function functionArgs(L: Lowerer, d: ast.FunctionDeclaration, at: AstNode, written: readonly ast.DataType[], bindings: Bindings | undefined): TypeDescription[] | undefined {
    const n = d.genericParameters.length;
    // Namespace calls use the generic body. Taking the same name as a value selects a copy.
    if (!n || (ast.isFunctionCall(at) && ast.isMemberAccess(at.expr))) return undefined;
    const put = (t: TypeDescription) => bindings?.size ? L.services.typing.TypeUtils.substituteGenericBindings(t, bindings) : t;
    let targs: TypeDescription[] | undefined;
    if (written.length === n) targs = written.map(t => put(L.services.typing.TypeProvider.getType(t)));
    else if (ast.isFunctionCall(at)) targs = inferred(L, d, at)?.map(put);
    else if (ast.isMemberAccess(at) || ast.isQualifiedReference(at)) {
        const provider = L.services.typing.TypeProvider;
        const expected = provider.getExpectedType(at);
        const want = expected && L.sems.resolve(expected);
        const fn = provider.getType(d);
        if (want && isFunctionType(want) && isFunctionType(fn)) {
            const names = d.genericParameters.map(g => g.name);
            const subst = provider.inferGenericsFromArguments(names, [...fn.parameters.map(p => p.type), fn.returnType],
                [...want.parameters.map(p => p.type), want.returnType]);
            if (names.every(name => subst.has(name))) targs = names.map(name => put(subst.get(name)!));
        }
    }
    if (!targs || targs.some(t => !t || mentionsTypeParameter(L, t))) return undefined;
    return targs;
}

/**
 * The type arguments the server infers for a call; where its inference fails, a type parameter
 * that is the whole type of a parameter takes the type of that argument.
 */
function inferred(L: Lowerer, d: ast.FunctionDeclaration, call: ast.FunctionCall): TypeDescription[] | undefined {
    const provider = L.services.typing.TypeProvider;
    try {
        const ft = provider.getType(d);
        if (isFunctionType(ft)) {
            const subst = provider.instantiateGenericCall(call, ft).substitutions;
            if (d.genericParameters.every(g => subst.has(g.name))) return d.genericParameters.map(g => subst.get(g.name)!);
        }
    } catch { /* the direct match below */ }
    const params = d.header?.args ?? [];
    const found = d.genericParameters.map(g => {
        const i = params.findIndex(p => ast.isReferenceType(p.type) && !p.type.parent && p.type.field?.ref === g);
        const arg = i >= 0 ? call.args[i] : undefined;
        if (!arg) return undefined;
        try { return provider.getType(arg); } catch { return undefined; }
    });
    return found.every((t): t is TypeDescription => !!t) ? found : undefined;
}

/**
 * The type arguments of a method's own type parameters at a call by name (`recv.m(…)`): the
 * written ones, or the ones the server infers from the arguments; `put` puts in the bindings
 * of the body the call is in. Undefined when the call does not give them all.
 */
export function methodArgs(L: Lowerer, m: Method, call: AstNode | undefined, put: (t: TypeDescription) => TypeDescription): TypeDescription[] | undefined {
    if (!m.generics.length) return [];
    if (!call || !ast.isFunctionCall(call) || !ast.isMemberAccess(call.expr)) return undefined;
    const provider = L.services.typing.TypeProvider;
    const written = call.genericArgs.length ? call.genericArgs : call.expr.genericArgs;
    if (written.length) return written.length === m.generics.length ? written.map(t => put(provider.getType(t))) : undefined;
    try {
        const ft = L.services.typing.TypeUtils.resolveIfReference(provider.getType(call.expr));
        if (!isFunctionType(ft) || !ft.genericParameters.length) return undefined;
        const subst = provider.instantiateGenericCall(call, ft).substitutions;
        return m.generics.every(g => subst.has(g.name)) ? m.generics.map(g => put(subst.get(g.name)!)) : undefined;
    } catch {
        return undefined;
    }
}

/** The concrete type arguments of a generic class type, or undefined. */
export function classArgs(L: Lowerer, t: TypeDescription | undefined, cls: ast.TypeDeclaration): TypeDescription[] | undefined {
    const b = L.sems.bare(t);
    const args = b && (isReferenceType(b) || isClassType(b)) ? b.genericArgs : undefined;
    if (!args || args.length !== cls.genericParameters.length || args.some(a => mentionsTypeParameter(L, a))) return undefined;
    return [...args];
}

class Walk {
    private readonly queue: Pending[] = [];
    /** The copies left out that were met, by generic code and type arguments. */
    private readonly skipped = new Map<AstNode, Set<string>>();

    constructor(private readonly L: Lowerer) {}

    private type(node: AstNode, bindings: Bindings | undefined): TypeDescription {
        const t = this.L.services.typing.TypeProvider.getType(node);
        return bindings?.size ? this.L.services.typing.TypeUtils.substituteGenericBindings(t, bindings) : t;
    }

    /** Registers the copy of `key` for `targs` (`reg`) and queues its body; a copy left out is only queued. */
    private copy(key: AstNode, targs: readonly TypeDescription[], node: AstNode, bindings: Bindings, reg: () => void): void {
        const L = this.L, key2 = instanceKey(targs, L.sems);
        if (L.isFailedCopy(key, key2)) {
            const seen = this.skipped.get(key) ?? new Set<string>();
            this.skipped.set(key, seen);
            if (!seen.has(key2)) { seen.add(key2); this.queue.push({ node, bindings }); }
            return;
        }
        const before = L.p.bodies.length;
        reg();
        if (L.p.bodies.length > before) this.queue.push(L.p.bodies[before]);
    }

    private fn(d: ast.FunctionDeclaration, targs: TypeDescription[]): void {
        const L = this.L, bindings = bindingsOf(d.genericParameters, targs);
        L.reach(d);
        this.copy(d, targs, d, bindings, () => L.regFn(d, d, targs, bindings));
    }

    /** A class instance: every method of the class with no type parameters of its own. */
    private cls(cls: ast.TypeDeclaration, cargs: TypeDescription[]): void {
        const L = this.L, def = cls.definition;
        if (!ast.isClassType(def)) return;
        L.reach(cls);
        for (const cm of def.methods) {
            const m = L.facts.method(cm.method);
            if (!m || m.generics.length) continue;
            const bindings = bindingsOf(cls.genericParameters, cargs);
            this.copy(m.header, cargs, m.node, bindings, () => L.regMethod(cls, m, m, cargs, undefined, undefined, bindings));
        }
    }

    private method(cls: ast.TypeDeclaration, cm: ast.ClassMethod, targs: TypeDescription[]): void {
        const L = this.L, m = L.facts.method(cm.method);
        if (!m) return;
        const nc = cls.genericParameters.length;
        const bindings = new Map([...bindingsOf(cls.genericParameters, targs.slice(0, nc)), ...bindingsOf(m.generics, targs.slice(nc))]);
        this.copy(m.header, targs, m.node, bindings, () => L.regMethod(cls, m, m, targs, undefined, undefined, bindings));
    }

    /** The instances one body uses, in the order of its code. */
    private body(root: AstNode | undefined, bindings: Bindings | undefined): void {
        const L = this.L;
        if (!root) return;
        for (const n of AstUtils.streamAst(root)) {
            if (ast.isQualifiedReference(n) || ast.isMemberAccess(n)) {
                const r = L.facts.ref(n);
                if (!ast.isFunctionDeclaration(r) || !r.genericParameters.length || L.facts.isNested(r)) continue;
                const call = ast.isFunctionCall(n.$container) && n.$container.expr === n ? n.$container : undefined;
                const written = n.genericArgs.length ? n.genericArgs : call?.genericArgs ?? [];
                const targs = functionArgs(L, r, call ?? n, written, bindings);
                if (targs) this.fn(r, targs);
            } else if (ast.isNewExpression(n)) {
                const t = this.type(n, bindings);
                const cls = L.sems.decl(t);
                if (!cls || !cls.genericParameters.length || L.sems.declKind(cls) !== 'class') continue;
                const cargs = classArgs(L, t, cls);
                if (cargs) this.cls(cls, cargs);
            } else if (ast.isFunctionCall(n) && ast.isMemberAccess(n.expr)) {
                const r = L.facts.ref(n.expr);
                const cm = ast.isMethodHeader(r) ? r.$container : r;
                if (!ast.isClassMethod(cm)) continue;
                this.methodUse(cm, this.type(n.expr.expr, bindings), n, bindings);
            } else if (ast.isBinaryExpression(n) || ast.isIndexAccess(n)) {
                const m = L.facts.selected(n);
                if (m && ast.isClassMethod(m.node) && ast.isStructPrototypeDeclaration(m.lexical))
                    this.methodUse(m.node, this.type(ast.isBinaryExpression(n) ? n.left : n.expr, bindings), undefined, bindings);
            }
        }
    }

    /**
     * A call of a method: a copy of a generic method with its type arguments (written or
     * inferred at a call by name) on a class instance, or of a method of a prototype of a
     * generic struct for its type arguments.
     */
    private methodUse(cm: ast.ClassMethod, recv: TypeDescription, call: ast.FunctionCall | undefined, bindings: Bindings | undefined): void {
        const L = this.L;
        const proto = ast.isStructPrototypeDeclaration(cm.$container);
        const cls = cm.isStatic ? L.facts.method(cm.method)?.lexicalDecl : L.sems.decl(recv);
        const own = cm.method.genericParameters ?? [];
        const m = L.facts.method(cm.method);
        if (!m || !cls || (proto ? cm.$container.target?.ref !== cls : cm.$container !== cls.definition)) return;
        if (!proto && !own.length) return;
        if (proto && !cls.genericParameters.length && !own.length) return;
        const cargs = cls.genericParameters.length ? classArgs(L, recv, cls) : [];
        const put = (t: TypeDescription) => bindings?.size ? L.services.typing.TypeUtils.substituteGenericBindings(t, bindings) : t;
        const margs = methodArgs(L, m, call, put);
        if (cargs && margs && !margs.some(a => mentionsTypeParameter(L, a))) this.method(cls, cm, [...cargs, ...margs]);
    }

    run(): void {
        const L = this.L;
        const first = L.p.bodies.length;
        for (let i = 0; i < first; i++) this.walkBody(L.p.bodies[i]);
        while (this.queue.length) this.walkBody(this.queue.shift()!);
    }

    private walkBody(b: Pending): void {
        this.body(b.node, b.bindings);
    }
}

/** Registers the checked copies of generic code, as the compiler's `reg_instances`. */
export function registerInstances(L: Lowerer): void {
    new Walk(L).run();
}

