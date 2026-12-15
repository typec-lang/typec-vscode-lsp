import { AstNode, AstUtils, WorkspaceCache } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import { isFlowFunction, type FlowFunction } from './call-targets.js';
import { reachableInstanceEvents, type ReachableInstanceEvents } from './instance-reachability.js';
import {disjointInstanceShapes,instanceShape,UNKNOWN_SHAPE,type InstanceShapes} from './instance-shapes.js';
import {
    isArrayType, isClassType, isConstType, isFunctionType, isGenericType,
    isJoinType, isNullableType, isReferenceType, isStructType, isTupleType,
    isUnionType, isVariantConstructorType, isVariantType, isInterfaceType, isCoroutineType,
    isPrimitiveType, isEnumType, isOpaqueType, isStringEnumType, TypeDescription, TypeKind
} from '../typing/type-c-types.js';

export interface SpecializedTarget {
    readonly fn: FlowFunction;
    readonly bindings: ReadonlyMap<ast.GenericType, TypeDescription>;
}
export interface SpecializedTargets {
    readonly targets: readonly SpecializedTarget[];
    /** False is unresolved, never a proof that an indirect call is safe. */
    readonly complete: boolean;
}
interface Context { fn: FlowFunction; shapes: InstanceShapes; }
interface Vertex { context: Context; parameter: ast.GenericType; }
interface Edge { from: Vertex; to: Vertex; growing: boolean; call: ast.FunctionCall | ast.NewExpression; }
interface Dependencies { parameters: Map<ast.GenericType, boolean>; complete: boolean; }
export interface InstanceAnalysis {
    readonly expanding: ReadonlyMap<ast.FunctionCall | ast.NewExpression, string>;
    readonly unresolved: ReadonlySet<ast.FunctionCall | ast.NewExpression>;
}

/**
 * Function instances, spec 2.6.3. The domain is finite outer-category contexts and
 * source parameters, not concrete instantiations. Growth cycles retain dependencies;
 * a constant reset removes the dependency. No depth bound is used. A value membership
 * test never fixes a type parameter: an incompatible later context can stop a chain.
 * Target resolution is shared with permission analysis; inference is shared with
 * ordinary call checking. Unresolved facts are retained separately from proofs.
 * An instance of a generic class has every method of the class as an instance of its
 * own, so `new C<..>` needs them all.
 */
export class GenericInstances {
    private readonly results: WorkspaceCache<FlowFunction, InstanceAnalysis>;
    private readonly typeDependencies: WorkspaceCache<ast.TypeDeclaration, Dependencies>;
    constructor(private readonly services: TypeCServices) {
        this.results = new WorkspaceCache(services.shared);
        this.typeDependencies = new WorkspaceCache(services.shared);
    }
    private get provider() { return this.services.typing.TypeProvider; }
    private get utils() { return this.services.typing.TypeUtils; }
    private get calls() { return this.services.flow.CallTargets; }

    parameters(fn: FlowFunction): ast.GenericType[] {
        const result: ast.GenericType[] = [];
        for (let node: AstNode | undefined = fn; node; node = node.$container) {
            if (ast.isFunctionDeclaration(node) || ast.isTypeDeclaration(node)) {
                result.push(...node.genericParameters);
            } else if (ast.isClassMethod(node) || ast.isImplementationMethodDecl(node)) {
                result.push(...node.method.genericParameters);
            } else if (ast.isStructPrototypeDeclaration(node)) {
                // a prototype method sees the type parameters of the struct it extends (2.8)
                const target = node.target?.ref;
                if (ast.isTypeDeclaration(target)) result.push(...target.genericParameters);
            }
        }
        return result;
    }

    /** The type declaration whose parameters a method's body sees: its class, or the struct its prototype extends. */
    private ownerOf(fn: FlowFunction): ast.TypeDeclaration | undefined {
        const prototype = AstUtils.getContainerOfType(fn, ast.isStructPrototypeDeclaration);
        const target = prototype?.target?.ref;
        if (ast.isTypeDeclaration(target)) return target;
        return AstUtils.getContainerOfType(fn, ast.isTypeDeclaration);
    }

    /** Recover declaration-owned arguments even when the expression type is already specialized. */
    specializedTargets(call: ast.FunctionCall): SpecializedTargets {
        const targets = this.calls.targets(call);
        const fns = targets.kind === 'direct' ? [targets.fn] : targets.kind === 'set' ? targets.fns : [];
        if (fns.length === 0) return {targets:[], complete:targets.kind === 'fresh' || targets.kind === 'builtin'};
        let complete = true;
        const result: SpecializedTarget[] = [];
        const values = this.calls.callableValues(call.expr);
        const sources = values?.map(expr => ({expr, fn:ast.isLambdaExpression(expr) ? expr
            : ast.isQualifiedReference(expr) ? expr.reference?.ref : undefined}))
            .filter((source): source is {expr: ast.Expression; fn: FlowFunction} => isFlowFunction(source.fn));
        for (const {fn,expr} of sources ?? fns.map(fn => ({fn,expr:call.expr}))) {
            const bindings = new Map<ast.GenericType, TypeDescription>();
            const own = ast.isClassMethod(fn) || ast.isImplementationMethodDecl(fn)
                ? fn.method.genericParameters : ast.isFunctionDeclaration(fn) ? fn.genericParameters : [];
            const explicit = call.genericArgs.length ? call.genericArgs
                : ast.isQualifiedReference(expr) ? expr.genericArgs : [];
            if (own.length) {
                if (explicit.length === own.length) {
                    own.forEach((p,i) => bindings.set(p, this.provider.getType(explicit[i])));
                } else if (explicit.length) {
                    complete = false;
                } else {
                    const signature = this.provider.getType(fn);
                    if (isFunctionType(signature)) {
                        const instance = this.provider.instantiateGenericCall(call, signature);
                        if (instance.pending || instance.error) complete = false;
                        for (const p of own) {
                            const value = instance.substitutions.get(p.name);
                            if (value) bindings.set(p, value); else complete = false;
                        }
                    } else complete = false;
                }
            }
            const receiver = 'receiver' in targets ? targets.receiver : undefined;
            const owner = this.ownerOf(fn);
            if (owner && receiver) {
                let type = this.utils.accessType(this.provider.getType(receiver));
                if (isNullableType(type)) type = type.baseType;
                const aliases = new Set<ast.TypeDeclaration>();
                while (isReferenceType(type) && type.declaration !== owner && !aliases.has(type.declaration)) {
                    aliases.add(type.declaration);
                    type = this.utils.accessType(this.utils.resolveIfReference(type));
                    if (isNullableType(type)) type = type.baseType;
                }
                const args = isReferenceType(type) && type.declaration === owner ? type.genericArgs
                    : isClassType(type) && type.node === owner.definition ? type.genericArgs : undefined;
                if (args && args.length === owner.genericParameters.length) {
                    owner.genericParameters.forEach((p,i) => bindings.set(p, args[i]));
                } else if (args && args.length === 0 && isClassType(type)) {
                    // the class seen from inside, as `this`: its parameters stand for themselves
                    owner.genericParameters.forEach(p => bindings.set(p, this.provider.getType(p)));
                } else if (owner.genericParameters.length) complete = false;
            }
            // Lexical captures retain the declaration identity of their type parameters.
            for (const p of this.parameters(fn)) {
                if (!bindings.has(p)) {
                    if (own.includes(p) || owner?.genericParameters.includes(p) && receiver) complete = false;
                    else bindings.set(p, this.provider.getType(p));
                }
            }
            result.push({fn, bindings});
        }
        return {targets:result, complete};
    }

    /** The methods an instance of a generic class is made of: every method with a body and no type parameter of its own, with the class's type arguments. */
    instanceMethods(node: ast.NewExpression): SpecializedTargets {
        let type = this.utils.accessType(this.provider.getType(node));
        if (isNullableType(type)) type = type.baseType;
        const aliases = new Set<ast.TypeDeclaration>();
        while (isReferenceType(type) && !ast.isClassType(type.declaration.definition) && !aliases.has(type.declaration)) {
            aliases.add(type.declaration);
            type = this.utils.accessType(this.utils.resolveIfReference(type));
            if (isNullableType(type)) type = type.baseType;
        }
        const definition = isReferenceType(type) ? type.declaration.definition : isClassType(type) ? type.node : undefined;
        const owner = ast.isClassType(definition) && ast.isTypeDeclaration(definition.$container) ? definition.$container : undefined;
        if (!owner || !ast.isClassType(definition) || !owner.genericParameters.length) return {targets:[], complete:true};
        const args = isReferenceType(type) || isClassType(type) ? type.genericArgs : undefined;
        if (!args || args.length !== owner.genericParameters.length) return {targets:[], complete:false};
        const targets: SpecializedTarget[] = [];
        for (const method of definition.methods) {
            // a method with type parameters of its own is an instance where it is called
            if (method.isStatic || !(method.body || method.expr) || method.method.genericParameters.length) continue;
            const bindings = new Map<ast.GenericType, TypeDescription>();
            owner.genericParameters.forEach((p,i) => bindings.set(p, args[i]));
            targets.push({fn:method, bindings});
        }
        return {targets, complete:true};
    }

    analysisOf(fn: FlowFunction): InstanceAnalysis {
        return this.results.get(fn, () => this.solve(fn));
    }

    reachableEvents(fn: FlowFunction, bindings: ReadonlyMap<ast.GenericType, TypeDescription> = new Map()): ReachableInstanceEvents {
        return reachableInstanceEvents(fn,bindings,node=>this.provider.getType(node),this.utils);
    }

    private solve(root: FlowFunction): InstanceAnalysis {
        const contexts = new Map<FlowFunction, Map<string,Context>>();
        const identities = new Map<AstNode,number>();
        const context = (fn: FlowFunction, shapes: InstanceShapes): Context => {
            const normalized = new Map(this.parameters(fn).map(p=>[p,shapes.get(p) ?? UNKNOWN_SHAPE]));
            const key = [...normalized.values()].map(shape=>{
                if (shape.identity && !identities.has(shape.identity)) identities.set(shape.identity,identities.size);
                return `${shape.kind}:${shape.nullable}:${shape.identity ? identities.get(shape.identity) : ''}`;
            }).join('|');
            let instances = contexts.get(fn);
            if (!instances) contexts.set(fn,instances=new Map());
            let instance = instances.get(key);
            if (!instance) instances.set(key,instance={fn,shapes:normalized});
            return instance;
        };
        const vertices = new Map<Context, Map<ast.GenericType, Vertex>>();
        const vertex = (instance: Context, parameter: ast.GenericType): Vertex => {
            let params = vertices.get(instance);
            if (!params) vertices.set(instance, params = new Map());
            let value = params.get(parameter);
            if (!value) params.set(parameter, value = {context:instance, parameter});
            return value;
        };
        const edges: Edge[] = [];
        const unresolved = new Set<ast.FunctionCall | ast.NewExpression>();
        const seen = new Set<Context>();
        const work = [context(root,new Map())];
        while (work.length) {
            const current = work.pop()!, fn = current.fn;
            if (seen.has(current)) continue;
            seen.add(current);
            const parameters = new Set(this.parameters(fn));
            const events = reachableInstanceEvents(fn,new Map(),node=>this.provider.getType(node),this.utils,
                (source,target)=>disjointInstanceShapes(instanceShape(source,current.shapes,this.utils),
                    instanceShape(target,current.shapes,this.utils)));
            for (const node of [...events.calls, ...events.news]) {
                const targets = ast.isNewExpression(node) ? this.instanceMethods(node) : this.specializedTargets(node);
                if (!targets.complete || !events.complete) unresolved.add(node);
                for (const target of targets.targets) {
                    const next = context(target.fn,new Map([...target.bindings].map(([p,type])=>
                        [p,instanceShape(type,current.shapes,this.utils)])));
                    work.push(next);
                    for (const [to, type] of target.bindings) {
                        const dependencies = this.dependencies(type);
                        if (!dependencies.complete) unresolved.add(node);
                        for (const [from, growing] of dependencies.parameters) {
                            if (parameters.has(from)) edges.push({from:vertex(current,from), to:vertex(next,to), growing, call:node});
                        }
                    }
                }
            }
        }
        const outgoing = new Map<Vertex, Edge[]>();
        for (const edge of edges) {
            const bucket = outgoing.get(edge.from) ?? [];
            bucket.push(edge);
            outgoing.set(edge.from, bucket);
        }
        const expanding = new Map<ast.FunctionCall | ast.NewExpression,string>();
        for (const edge of edges) {
            if (!edge.growing) continue;
            const path = this.path(edge.to, edge.from, outgoing);
            if (!path) continue;
            const cycle = [edge, ...path].map(e => `${this.name(e.from.context.fn)}.${e.from.parameter.name}`).join(' → ');
            const what = ast.isNewExpression(edge.call) ? 'This instance of a generic class' : 'Generic call';
            expanding.set(edge.call, `${what} requires an expanding chain of function instances (${cycle} → ${this.name(edge.from.context.fn)}.${edge.from.parameter.name}); a type parameter returns inside a growing type constructor.`);
        }
        return {expanding, unresolved};
    }

    private path(start: Vertex, goal: Vertex, outgoing: ReadonlyMap<Vertex, Edge[]>): Edge[] | undefined {
        const previous = new Map<Vertex, Edge | undefined>([[start, undefined]]);
        const work = [start];
        while (work.length) {
            const current = work.pop()!;
            if (current === goal) {
                const path: Edge[] = [];
                for (let at = current; at !== start;) {
                    const edge = previous.get(at)!;
                    path.unshift(edge);
                    at = edge.from;
                }
                return path;
            }
            for (const edge of outgoing.get(current) ?? []) {
                if (previous.has(edge.to)) continue;
                previous.set(edge.to, edge);
                work.push(edge.to);
            }
        }
        return undefined;
    }

    private name(fn: FlowFunction): string {
        return ast.isFunctionDeclaration(fn) ? fn.name
            : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
    }

    /**
     * Structural type arguments matter only where retained by fields or contracts.
     * Solve declaration summaries to a finite fixed point, including mutually recursive
     * types. A parameter feeding only its own recursion contributes no observable shape.
     */
    private declarationDependencies(decl: ast.TypeDeclaration): Dependencies {
        if (this.typeDependencies.has(decl)) return this.typeDependencies.get(decl)!;
        const summaries = new Map<ast.TypeDeclaration, Dependencies>([[decl, {parameters:new Map(),complete:true}]]);
        let changed = true;
        while (changed) {
            changed = false;
            const size = summaries.size;
            for (const [current, previous] of summaries) {
                const next = this.dependencies(this.provider.getType(current.definition), summaries);
                for (const [p,growth] of next.parameters) {
                    if (!previous.parameters.has(p) || growth && !previous.parameters.get(p)) {
                        previous.parameters.set(p,growth); changed = true;
                    }
                }
                if (previous.complete && !next.complete) { previous.complete = false; changed = true; }
            }
            if (summaries.size !== size) changed = true;
        }
        for (const [current,result] of summaries) this.typeDependencies.set(current,result);
        return summaries.get(decl)!;
    }

    /** Extract symbolic dependencies; reference definitions use the finite summaries above. */
    private dependencies(type: TypeDescription, summaries?: Map<ast.TypeDeclaration, Dependencies>, seen = new Set<TypeDescription>()): Dependencies {
        const parameters = new Map<ast.GenericType, boolean>();
        let complete = true;
        if (seen.has(type)) return {parameters, complete:false};
        const visiting = new Set([...seen,type]);
        const include = (child: TypeDescription, growth: boolean) => {
            const deps = this.dependencies(child, summaries, visiting);
            complete &&= deps.complete;
            for (const [p,g] of deps.parameters) parameters.set(p, (parameters.get(p) ?? false) || growth || g);
        };
        if (isGenericType(type)) {
            if (type.declaration) parameters.set(type.declaration,false); else complete = false;
        } else if (isConstType(type) || isNullableType(type)) include(type.baseType,false);
        else if (isArrayType(type)) include(type.elementType,true);
        else if (isTupleType(type)) type.elementTypes.forEach(t => include(t,true));
        else if (isStructType(type)) type.fields.forEach(f => include(f.type,true));
        else if (isVariantConstructorType(type)) type.genericArgs.forEach(t => include(t,true));
        else if (isVariantType(type)) type.constructors.forEach(c => c.parameters.forEach(p => include(p.type,true)));
        else if (isInterfaceType(type)) {
            type.methods.forEach(m => { m.parameters.forEach(p => include(p.type,true)); include(m.returnType,true); });
            type.superTypes.forEach(t => include(t,false));
        } else if (isCoroutineType(type)) {
            type.parameters.forEach(p => include(p.type,true));
            include(type.yieldType,true);
        }
        else if (isFunctionType(type)) {
            type.parameters.forEach(p => include(p.type,true));
            include(type.returnType,true);
        } else if (isUnionType(type) || isJoinType(type)) type.types.forEach(t => include(t,false));
        else if (isClassType(type)) type.genericArgs.forEach(t => include(t,true));
        else if (isReferenceType(type)) {
            const decl = type.declaration;
            const definition = decl.definition;
            if (ast.isClassType(definition)) {
                type.genericArgs.forEach(t => include(t,true));
            } else {
                let deps = summaries?.get(decl);
                if (!deps && summaries) summaries.set(decl, deps = {parameters:new Map(),complete:true});
                deps ??= this.declarationDependencies(decl);
                complete &&= deps.complete;
                for (const [p,growth] of deps.parameters) {
                    const index = decl.genericParameters.indexOf(p);
                    if (index < 0) parameters.set(p,growth);
                    else if (type.genericArgs[index]) include(type.genericArgs[index],growth);
                    else complete = false;
                }
            }
        } else if ('elementType' in type) include(type.elementType as TypeDescription,true);
        else if ('valueType' in type) include(type.valueType as TypeDescription,true);
        else if (!(isPrimitiveType(type) || isEnumType(type) || isOpaqueType(type) || isStringEnumType(type) ||
            type.kind === TypeKind.Never || type.kind === TypeKind.StringLiteral)) complete = false;
        return {parameters, complete};
    }
}
