import { AstNode, AstUtils, WorkspaceCache } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import type { FlowFunction } from '../flow/call-targets.js';
import {
    containsGenericType, isArrayType, isChannelType, isClassType, isErrorType, isGenericType, isImplementationType, isInterfaceType,
    isMetaClassType, isNullableType, isProcessType, isReceiverType, isReferenceType, isSenderType, isUnionType, MethodType, TypeDescription
} from '../typing/type-c-types.js';

type Bindings = ReadonlyMap<ast.GenericType, TypeDescription>;

export interface InstanceFailure {
    readonly callee: string;
    readonly argument: TypeDescription;
    readonly instance: string;
    /** The overloads that accept the argument equally well, when that is the failure. */
    readonly ambiguous?: readonly string[];
    /** The line of the call in the generic code. */
    readonly line?: number;
    /** The instance's type arguments give the processes `process.awaitAll` waits for a handle result, when that is the failure. */
    readonly awaitedHandle?: boolean;
    /** The instance's type arguments give a type two methods with these parameter types, when that is the failure. */
    readonly duplicate?: string;
}

/** Two methods of one instance that take the same parameter types. */
export interface InstanceDuplicate {
    readonly name: string;
    readonly parameters: string;
}

interface Candidate {
    readonly parameters: readonly { type: TypeDescription; hasDefault?: boolean }[];
    readonly returnType: TypeDescription;
}

/**
 * The second phase of checking generic code (2.6.5): a call to an overloaded function or
 * method whose argument's type is a type parameter picks its overload for each instance.
 * An instance is created by a call, a `new`, a generic function named with its type
 * arguments, or an operator method; the instance's body, and the instances it creates in
 * turn, are walked with the actual type arguments. A type parameter bounded by a union has
 * an overload for each alternative by the first phase; here an instance's actual argument
 * must still fit one overload better than the others (call.ambiguous).
 *
 * The same walk judges the types an instance names (3.9 step 1): a class, interface or
 * implementation written with a type parameter in the signature or the body of generic code
 * is an instance of its own once the type arguments are known, and they may not make two of
 * its methods take the same parameter types (function.duplicate-overload).
 */
export class InstanceOverloads {
    private readonly results: WorkspaceCache<string, InstanceFailure | null>;
    private readonly ids = new WeakMap<AstNode, number>();
    private nextId = 0;

    constructor(private readonly services: TypeCServices) {
        this.results = new WorkspaceCache(services.shared);
    }
    private get provider() { return this.services.typing.TypeProvider; }
    private get utils() { return this.services.typing.TypeUtils; }
    private get instances() { return this.services.flow.GenericInstances; }

    /** The first call that an instance created at this node cannot give one overload. */
    failureAt(node: ast.FunctionCall | ast.NewExpression | ast.QualifiedReference | ast.MemberAccess | ast.BinaryExpression): InstanceFailure | undefined {
        for (const root of this.roots(node)) {
            if (root.bindings.size === 0 || [...root.bindings.values()].some(t => containsGenericType(t))) continue;
            const failure = this.visit(root.fn, root.bindings, new Map());
            if (failure) return failure;
        }
        return undefined;
    }

    private roots(node: ast.FunctionCall | ast.NewExpression | ast.QualifiedReference | ast.MemberAccess | ast.BinaryExpression): { fn: FlowFunction; bindings: Bindings }[] {
        if (ast.isFunctionCall(node)) return this.callTargets(node, new Map());
        if (ast.isNewExpression(node)) return this.classInstance(node, new Map());
        if (ast.isQualifiedReference(node) || ast.isMemberAccess(node)) {
            const ref = ast.isQualifiedReference(node) ? node.reference?.ref : node.element?.ref;
            if (ast.isFunctionCall(node.$container) && node.$containerProperty === 'expr') return [];
            if (!ast.isFunctionDeclaration(ref) || !node.genericArgs?.length || node.genericArgs.length !== ref.genericParameters.length) return [];
            return [{ fn: ref, bindings: new Map(ref.genericParameters.map((p, i) => [p, this.provider.getType(node.genericArgs[i])])) }];
        }
        return this.operatorTargets(node);
    }

    private key(fn: AstNode, bindings: Bindings): string {
        let id = this.ids.get(fn);
        if (id === undefined) this.ids.set(fn, id = ++this.nextId);
        return `${id}|${[...bindings].map(([p, t]) => `${p.name}=${t.toString()}`).join(',')}`;
    }

    private visit(fn: FlowFunction, bindings: Bindings, path: Map<string, { fn: FlowFunction; size: number }>): InstanceFailure | undefined {
        const key = this.key(fn, bindings);
        if (path.has(key)) return undefined;
        if (this.results.has(key)) return this.results.get(key) ?? undefined;
        // An instance needing a larger instance of itself is generic.expanding-instantiation,
        // reported where the chain is created; its walk stops there.
        const size = [...bindings.values()].reduce((sum, t) => sum + t.toString().length, 0);
        if ([...path.values()].some(entry => entry.fn === fn && entry.size < size)) return undefined;
        path.set(key, { fn, size });
        let failure: InstanceFailure | undefined = this.namedInstanceFailure(fn, bindings);
        const body = fn.body ?? fn.expr;
        for (const node of body && !failure ? [body, ...this.contents(body)] : []) {
            if (ast.isProcessStaticCall(node)) {
                failure = this.awaitAllFailure(node, bindings);
            } else if (ast.isFunctionCall(node)) {
                failure = this.overloadFailure(node, bindings);
                for (const target of failure ? [] : this.callTargets(node, bindings)) {
                    failure = this.visit(target.fn, target.bindings, path);
                    if (failure) break;
                }
            } else if (ast.isNewExpression(node)) {
                for (const target of this.classInstance(node, bindings)) {
                    failure = this.visit(target.fn, target.bindings, path);
                    if (failure) break;
                }
            }
            if (failure) break;
        }
        path.delete(key);
        if (failure) failure = { ...failure, instance: failure.instance || this.instanceName(fn, bindings) };
        this.results.set(key, failure ?? null);
        return failure;
    }

    /**
     * The first type the signature or the body of an instance names, through one of the
     * instance's type parameters, that has two methods with the same parameter types.
     */
    private namedInstanceFailure(fn: FlowFunction, bindings: Bindings): InstanceFailure | undefined {
        for (const node of this.contents(fn)) {
            const written = ast.isReferenceType(node) && node.genericArgs.length > 0;
            const inferred = ast.isNewExpression(node) && ast.isReferenceType(node.instanceType) && node.instanceType.genericArgs.length === 0;
            if (!written && !inferred) continue;
            const open = this.provider.getType(node);
            if (!containsGenericType(open)) continue;
            const type = this.concrete(open, bindings);
            if (containsGenericType(type)) continue;
            const duplicate = this.duplicates(type)[0];
            if (!duplicate) continue;
            return { callee: duplicate.name, argument: type, instance: '', duplicate: duplicate.parameters, line: (node.$cstNode?.range.start.line ?? 0) + 1 };
        }
        return undefined;
    }

    /**
     * The methods of an instance that its type arguments give the same parameter types
     * (3.9 step 1), one entry per method name. Two methods that are the same before any type
     * argument is given are reported at their declaration and are not listed.
     */
    duplicates(type: TypeDescription): InstanceDuplicate[] {
        if (!isReferenceType(type) || type.genericArgs.length === 0) return [];
        // An instance has every type argument known; generic code is judged per instance.
        if (type.genericArgs.some(arg => containsGenericType(arg))) return [];
        const declaration = type.declaration;
        if (!ast.isTypeDeclaration(declaration) || declaration.genericParameters.length !== type.genericArgs.length) return [];
        const methods = this.instanceMethods(type);
        if (methods.length < 2) return [];
        const sameParameters = (a: MethodType, b: MethodType) =>
            a.parameters.length === b.parameters.length &&
            a.parameters.every((p, i) => !isErrorType(p.type) && this.utils.areTypesEqual(p.type, b.parameters[i].type).success);
        let declared: MethodType[] | undefined;
        const found = new Map<string, InstanceDuplicate>();
        for (let j = 1; j < methods.length; j++) {
            const later = methods[j];
            if (later.genericParameters?.length) continue;
            for (let i = 0; i < j; i++) {
                const earlier = methods[i];
                if (earlier.genericParameters?.length) continue;
                const name = later.names.find(n => earlier.names.includes(n));
                if (!name || name === 'init' && isImplementationType(this.utils.resolveDeepIfReference(type))) continue;
                if (found.has(name) || !sameParameters(earlier, later)) continue;
                declared ??= this.instanceMethods(this.services.typing.TypeFactory.createReferenceType(
                    declaration, declaration.genericParameters.map(p => this.provider.getType(p)), declaration));
                const written = declared.some((a, x) => a.node === earlier.node &&
                    declared!.some((b, y) => x !== y && b.node === later.node && sameParameters(a, b)));
                if (written) continue;
                found.set(name, { name, parameters: later.parameters.map(p => p.type.toString()).join(', ') });
            }
        }
        return [...found.values()];
    }

    /**
     * The methods an instance provides, read with its type arguments: a class's own and
     * adopted methods (an adopted method the class overrides is replaced, 3.1.18.4), an
     * implementation's methods, an interface's own requirements.
     */
    private instanceMethods(type: TypeDescription): MethodType[] {
        const resolved = this.utils.resolveDeepIfReference(type);
        if (isClassType(resolved)) return [...resolved.methods, ...this.utils.collectImplMethods(resolved)];
        if (isInterfaceType(resolved)) return [...resolved.methods];
        if (!isImplementationType(resolved)) return [];
        // An implementation's methods are read with the adoption's type arguments (3.1.18.4)
        const substitutions = new Map<string, TypeDescription>();
        if (isReferenceType(type)) {
            (type.declaration.genericParameters ?? []).forEach((p, i) => { if (type.genericArgs[i]) substitutions.set(p.name, type.genericArgs[i]); });
        }
        return resolved.methods.map(m => substitutions.size === 0 ? m : {
            ...m,
            parameters: m.parameters.map(p => ({ ...p, type: this.utils.substituteGenerics(p.type, substitutions) })),
            returnType: this.utils.substituteGenerics(m.returnType, substitutions)
        });
    }

    /** A body's nodes, without the bodies of the functions it declares: those are instantiated when called. */
    private *contents(node: AstNode): Generator<AstNode> {
        for (const child of AstUtils.streamContents(node)) {
            if (ast.isFunctionDeclaration(child)) continue;
            yield child;
            yield* this.contents(child);
        }
    }

    private instanceName(fn: FlowFunction, bindings: Bindings): string {
        const name = ast.isFunctionDeclaration(fn) ? fn.name : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
        return `${name}<${[...bindings.values()].map(t => t.toString()).join(', ')}>`;
    }

    private concrete(type: TypeDescription, bindings: Bindings): TypeDescription {
        return bindings.size ? this.utils.substituteGenericBindings(type, bindings) : type;
    }

    /** The instances a call needs: its targets with their type arguments made concrete. */
    private callTargets(call: ast.FunctionCall, bindings: Bindings): { fn: FlowFunction; bindings: Bindings }[] {
        const result: { fn: FlowFunction; bindings: Bindings }[] = [];
        for (const target of this.instances.specializedTargets(call).targets) {
            const inner = new Map<ast.GenericType, TypeDescription>();
            target.bindings.forEach((type, p) => inner.set(p, this.concrete(type, bindings)));
            const prototype = AstUtils.getContainerOfType(target.fn, ast.isStructPrototypeDeclaration);
            const struct = prototype?.target?.ref;
            if (struct?.genericParameters.length && ast.isMemberAccess(call.expr)) {
                let receiver = this.concrete(this.provider.getType(call.expr.expr), bindings);
                if (isNullableType(receiver)) receiver = receiver.baseType;
                if (isReferenceType(receiver) && receiver.declaration === struct) {
                    struct.genericParameters.forEach((p, i) => { if (receiver.genericArgs[i]) inner.set(p, receiver.genericArgs[i]); });
                }
            }
            if (inner.size === 0) continue;
            result.push({ fn: target.fn, bindings: inner });
        }
        return result;
    }

    /** `new C<A>(…)` creates the instance C<A>: every method of the class is judged with A. */
    private classInstance(node: ast.NewExpression, bindings: Bindings): { fn: FlowFunction; bindings: Bindings }[] {
        if (!ast.isReferenceType(node.instanceType)) return [];
        const decl = node.instanceType.field?.ref;
        if (!ast.isTypeDeclaration(decl) || !decl.genericParameters.length || !ast.isClassType(decl.definition)) return [];
        const type = this.concrete(this.provider.getType(node), bindings);
        if (!isReferenceType(type) || type.declaration !== decl || type.genericArgs.length !== decl.genericParameters.length) return [];
        const classBindings = new Map(decl.genericParameters.map((p, i) => [p, type.genericArgs[i]]));
        return decl.definition.methods.filter(m => !(m.method.genericParameters?.length)).map(fn => ({ fn, bindings: classBindings }));
    }

    /** An operator method of a generic class or struct prototype, called on an instance. */
    private operatorTargets(node: ast.BinaryExpression): { fn: FlowFunction; bindings: Bindings }[] {
        let left = this.provider.getType(node.left);
        if (isNullableType(left)) left = left.baseType;
        if (!isReferenceType(left) || !ast.isTypeDeclaration(left.declaration) || !left.genericArgs.length) return [];
        const decl = left.declaration;
        const bindings = new Map(decl.genericParameters.map((p, i) => [p, left.genericArgs[i]]));
        const methods: ast.ClassMethod[] = ast.isClassType(decl.definition) ? [...decl.definition.methods] : [];
        const root = AstUtils.getDocument(decl).parseResult.value;
        for (const proto of AstUtils.streamAllContents(root).filter(ast.isStructPrototypeDeclaration)) {
            if (proto.target?.ref === decl) methods.push(...proto.methods);
        }
        return methods.filter(m => m.method.names.includes(node.op) && !(m.method.genericParameters?.length))
            .map(fn => ({ fn, bindings }));
    }

    /**
     * A call to an overloaded function or method with an argument whose type is one of the
     * instance's type parameters: one overload must accept the actual argument types, and
     * accept them better than the others.
     */
    private overloadFailure(call: ast.FunctionCall, bindings: Bindings): InstanceFailure | undefined {
        const args = call.args ?? [];
        const involved = args.map(arg => this.argumentInvolves(arg, bindings));
        const bound = args.map((arg, i) => involved[i] || this.argumentInvolves(arg, bindings, true));
        if (!bound.some(x => x)) return undefined;
        const set = this.overloadSet(call, bindings);
        if (!set || set.candidates.length < 2) return undefined;
        const types = args.map(arg => this.instanceType(arg, bindings));
        if (types.some(t => containsGenericType(t))) return undefined;
        const fitting = set.candidates.filter(c => this.accepts(c, args, types, bound));
        if (fitting.length === 0) {
            // a union-bounded parameter has its missing overload reported in the generic code
            const index = involved.findIndex(x => x);
            return index < 0 ? undefined : { callee: set.name, argument: types[index], instance: '' };
        }
        const tied = this.tied(fitting, types, bound);
        if (tied.length < 2) return undefined;
        return {
            callee: set.name, argument: types[bound.findIndex(x => x)], instance: '',
            ambiguous: tied.map(c => `${set.name}(${c.parameters.map(p => p.type.toString()).join(', ')})`),
            line: (call.$cstNode?.range.start.line ?? 0) + 1
        };
    }

    /**
     * `process.awaitAll(hs)` in an instance whose type arguments give the processes a result
     * that is a process or channel handle (3.1.23): such a handle has no value for a process
     * that did not end with Ok. The generic code itself is judged by the type rules.
     */
    private awaitAllFailure(call: ast.ProcessStaticCall, bindings: Bindings): InstanceFailure | undefined {
        if (call.member !== 'awaitAll' || call.args?.length !== 1 || !this.argumentInvolves(call.args[0], bindings)) return undefined;
        const handles = this.utils.resolveIfReference(this.instanceType(call.args[0], bindings));
        const handle = isArrayType(handles) ? this.utils.resolveIfReference(handles.elementType) : undefined;
        if (!handle || !isProcessType(handle)) return undefined;
        const value = this.utils.resolveIfReference(handle.valueType);
        if (!isProcessType(value) && !isChannelType(value) && !isSenderType(value) && !isReceiverType(value)) return undefined;
        return { callee: 'process.awaitAll', argument: value, instance: '', awaitedHandle: true, line: (call.$cstNode?.range.start.line ?? 0) + 1 };
    }

    /**
     * The overloads left when those matching the instance's arguments exactly win over the
     * rest (3.9). Overloads that differ in a parameter taking another argument are left to
     * that argument, and overloads with the same parameter types are one requirement.
     */
    private tied(fitting: readonly Candidate[], types: readonly TypeDescription[], bound: readonly boolean[]): Candidate[] {
        const same = (a: TypeDescription, b: TypeDescription) => this.utils.areTypesEqual(a, b).success;
        const exact = fitting.filter(c => types.every((t, i) => !bound[i] || same(t, c.parameters[i].type)));
        const tier = exact.length > 0 ? exact : [...fitting];
        const distinct = tier.filter((c, k) => !tier.slice(0, k).some(d =>
            d.parameters.length === c.parameters.length && d.parameters.every((p, i) => same(p.type, c.parameters[i].type))));
        if (distinct.some(c => c.parameters.some((p, i) => !bound[i] && !same(p.type, distinct[0].parameters[i]?.type ?? p.type)))) return [];
        return distinct;
    }

    /**
     * Whether a call to an overloaded function or method passes an argument of a type
     * parameter that no overload accepts as it is: the overload is picked per instance.
     */
    deferredToInstances(call: ast.FunctionCall): boolean {
        const args = call.args ?? [];
        const involved = args.map(arg => this.argumentInvolves(arg, undefined));
        if (!involved.some(x => x)) return false;
        const set = this.overloadSet(call, new Map());
        if (!set || set.candidates.length < 2) return false;
        return !this.pick(set.candidates, args, args.map(arg => this.provider.getType(arg)), involved);
    }

    /** An argument whose type in the instance depends on its type parameters, through overloaded calls and locals too. */
    private argumentInvolves(expr: ast.Expression, bindings: Bindings | undefined, unionBounded = false): boolean {
        if (this.involves(this.provider.getType(expr), bindings, unionBounded)) return true;
        if (ast.isFunctionCall(expr)) {
            const set = this.overloadSet(expr, bindings ?? new Map());
            return !!set && set.candidates.length > 1 && (expr.args ?? []).some(arg => this.argumentInvolves(arg, bindings, unionBounded));
        }
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference?.ref;
            return ast.isVariableDeclSingle(ref) && !ref.annotation && !!ref.initializer && this.argumentInvolves(ref.initializer, bindings, unionBounded);
        }
        return false;
    }

    /**
     * Whether a type names a type parameter that, given bindings, the instance binds: one no
     * union bounds, or any when `unionBounded` is set.
     */
    private involves(type: TypeDescription, bindings: Bindings | undefined, unionBounded = false): boolean {
        if (!containsGenericType(type)) return false;
        const found: ast.GenericType[] = [];
        const seen = new Set<object>();
        const collect = (value: unknown) => {
            if (!value || typeof value !== 'object' || seen.has(value)) return;
            seen.add(value);
            const t = value as TypeDescription;
            if (isGenericType(t)) {
                if (t.declaration) found.push(t.declaration);
                return;
            }
            for (const [k, v] of Object.entries(value)) {
                if (k === 'node' || k === 'declaration' || k === '$container') continue;
                if (Array.isArray(v)) v.forEach(collect); else collect(v);
            }
        };
        collect(type);
        return found.some(p => (!bindings || bindings.has(p)) && (unionBounded || !this.unionBounded(p)));
    }

    private unionBounded(p: ast.GenericType): boolean {
        if (!p.constraint) return false;
        if (ast.isUnionType(p.constraint)) return true;
        return isUnionType(this.utils.resolveIfReference(this.provider.getType(p.constraint)));
    }

    private overloadSet(call: ast.FunctionCall, bindings: Bindings): { name: string; candidates: Candidate[] } | undefined {
        if (ast.isQualifiedReference(call.expr)) {
            const ref = call.expr.reference?.ref;
            if (!ast.isFunctionDeclaration(ref) || ref.genericParameters.length) return undefined;
            const siblings = AstUtils.streamContents(ref.$container!).filter(ast.isFunctionDeclaration)
                .filter(fn => fn.name === ref.name && !fn.genericParameters.length).toArray();
            const candidates = siblings.map(fn => this.provider.getType(fn)).filter((t): t is Candidate & TypeDescription => 'parameters' in t && 'returnType' in t);
            return { name: ref.name, candidates };
        }
        if (ast.isMemberAccess(call.expr)) {
            const ref = call.expr.element?.ref;
            // a function of a namespace named by its path: `N.ov(t)`
            if (ast.isFunctionDeclaration(ref)) {
                if (ref.genericParameters.length || !ast.isNamespaceDecl(ref.$container)) return undefined;
                const siblings = ref.$container.definitions.filter(ast.isFunctionDeclaration)
                    .filter(fn => fn.name === ref.name && !fn.genericParameters.length);
                const candidates = siblings.map(fn => this.provider.getType(fn)).filter((t): t is Candidate & TypeDescription => 'parameters' in t && 'returnType' in t);
                return { name: ref.name, candidates };
            }
            if (!ast.isClassMethod(ref) || ref.method.genericParameters?.length) return undefined;
            const name = call.expr.element!.$refText;
            let receiver = this.concrete(this.provider.getType(call.expr.expr), bindings);
            if (isNullableType(receiver)) receiver = receiver.baseType;
            const resolved = this.utils.resolveIfReference(receiver);
            // a static method named through its class: `Dispatch.dispatch(v)`
            if (isMetaClassType(resolved)) {
                return { name, candidates: resolved.baseClass.methods.filter(m => m.isStatic && m.names.includes(name) && !m.genericParameters?.length) };
            }
            if (isClassType(resolved)) {
                // adopted methods are read with the adoption's type arguments (3.1.18.4)
                const methods = [...resolved.methods, ...this.utils.collectImplMethods(resolved)];
                return { name, candidates: methods.filter(m => m.names.includes(name) && !m.genericParameters?.length) };
            }
            const iface = this.utils.asInterfaceType(resolved);
            if (iface) return { name, candidates: this.utils.collectAllInterfaceMethods(iface).filter(m => m.names.includes(name)) };
        }
        return undefined;
    }

    /** The overload that accepts the arguments' actual types, if one does. */
    private pick(candidates: readonly Candidate[], args: readonly ast.Expression[], types: readonly TypeDescription[], involved: readonly boolean[]): Candidate | undefined {
        return candidates.find(c => this.accepts(c, args, types, involved));
    }

    private accepts(c: Candidate, args: readonly ast.Expression[], types: readonly TypeDescription[], involved: readonly boolean[]): boolean {
        return args.length <= c.parameters.length &&
            c.parameters.slice(args.length).every(p => p.hasDefault) &&
            args.every((arg, i) => involved[i]
                ? this.utils.isAssignable(types[i], c.parameters[i].type).success
                : this.provider.isValueAssignable(arg, c.parameters[i].type).success);
    }

    /** An argument's type in the instance: an overloaded call takes the result of the overload it picks. */
    private instanceType(expr: ast.Expression, bindings: Bindings): TypeDescription {
        if (ast.isFunctionCall(expr)) {
            const args = expr.args ?? [];
            const involved = args.map(arg => this.argumentInvolves(arg, bindings));
            const set = involved.some(x => x) ? this.overloadSet(expr, bindings) : undefined;
            if (set && set.candidates.length > 1) {
                const chosen = this.pick(set.candidates, args, args.map(arg => this.instanceType(arg, bindings)), involved);
                if (chosen) return chosen.returnType;
            }
        }
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference?.ref;
            if (ast.isVariableDeclSingle(ref) && !ref.annotation && ref.initializer) return this.instanceType(ref.initializer, bindings);
        }
        return this.concrete(this.provider.getType(expr), bindings);
    }
}
