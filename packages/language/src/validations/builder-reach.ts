import { AstNode, AstUtils } from "langium";
import * as ast from "../generated/ast.js";
import {
    containsGenericType,
    isArrayType,
    isClassType,
    isConstType,
    isEnumType,
    isFloatType,
    isFunctionType,
    isGenericType,
    isIntegerType,
    isInterfaceType,
    isNullableType,
    isStructType,
    isVariantConstructorType,
    isVariantType,
    TypeDescription,
    TypeKind
} from "../typing/type-c-types.js";
import { isNeverReassigned } from "../typing/operator-utils.js";

export interface ReachQueries {
    typeOf(node: AstNode): TypeDescription;
    resolve(type: TypeDescription): TypeDescription;
}

export type ReachKind = 'capture' | 'unproved' | 'outside';

export interface ReachFinding {
    node: AstNode;
    message: string;
    kind: ReachKind;
}

/** Why the reach of a builder cannot be followed; `global` when it is a use of a module-level object. */
interface Reason {
    text: string;
    global?: boolean;
}

const unknown = (text: string): Reason => ({ text });

type Body = { body?: ast.BlockStatement; expr?: ast.Expression };

/**
 * What a channel builder may capture and run (3.10.3). A captured outer binding is copied
 * into the message, so it must be lightweight [builder.ineligible-capture]. Everything the
 * body runs, through every call, constructor, default value, operator and iterator, must be
 * followed when compiling: a method picked at run time, an unknown function value, a
 * module-level object or a process operation cannot be [builder.unproved-safety], whether
 * the method is `pure` or not. A module-level object given as the message, whole or a part
 * that is not a number, bool or enum, is a reference kept outside the message
 * [builder.outside-reference].
 */
export class BuilderReach {
    private readonly summaries = new Map<AstNode, Reason | null>();
    /** The lambdas the parameters of the functions being followed are given at the call followed. */
    private bound = new Map<AstNode, ast.LambdaExpression>();

    constructor(private readonly q: ReachQueries) {}

    check(builder: ast.ChannelBuilderExpression): ReachFinding[] {
        const body = builder.block ?? builder.expr;
        if (!body) return [];
        const findings: ReachFinding[] = [];
        const captured = new Set<AstNode>();
        for (const n of AstUtils.streamAst(body)) {
            const capture = this.capture(n, builder);
            if (capture && !captured.has(capture.binding)) {
                captured.add(capture.binding);
                findings.push({ node: n, message: capture.message, kind: 'capture' });
            }
        }
        const visiting = new Set<AstNode>();
        for (const n of AstUtils.streamAst(body)) {
            const reason = this.direct(n, visiting);
            if (!reason) continue;
            const outside = reason.global && ast.isQualifiedReference(n) ? this.outside(n, builder) : undefined;
            findings.push(outside
                ? { node: n, kind: 'outside', message: `A channel builder's message keeps no reference outside the message: ${outside}.` }
                : { node: n, kind: 'unproved', message: `A channel builder runs only code known when compiling: ${reason.text}.` });
        }
        return findings;
    }

    private capture(n: AstNode, builder: ast.ChannelBuilderExpression): { binding: AstNode; message: string } | undefined {
        if (ast.isThisExpression(n)) {
            return { binding: builder, message: `A channel builder cannot capture 'this': copy the value it needs into a local first.` };
        }
        if (!ast.isQualifiedReference(n)) return undefined;
        const target = n.reference?.ref;
        if (!target || !this.isOuterLocal(target, builder)) return undefined;
        const type = this.q.typeOf(n);
        // a value of a type parameter is judged in each instance of the generic code (2.6.5)
        if (this.isLightweight(type) || containsGenericType(type)) return undefined;
        return {
            binding: target,
            message: `A channel builder copies its captures into the message: '${n.reference.$refText}' of type '${type.toString()}' ` +
                `is not a number, bool, enum, string, or flat struct or variant of those.`
        };
    }

    /** A module-level object, or a part of one, that is the builder's message: the reference it is shown to keep, or undefined. */
    private outside(n: ast.QualifiedReference, builder: ast.ChannelBuilderExpression): string | undefined {
        let value: ast.Expression = n;
        while ((ast.isMemberAccess(value.$container) || ast.isIndexAccess(value.$container)) && value.$container.expr === value) {
            value = value.$container;
        }
        if (this.isBasicGlobal(this.q.typeOf(value))) return undefined;
        const parent = value.$container;
        const returned = ast.isReturnStatement(parent) && !!builder.block && AstUtils.getContainerOfType(parent, c =>
            ast.isDoExpression(c) || ast.isLambdaExpression(c) || ast.isFunctionDeclaration(c)) === builder.block;
        if (builder.expr !== value && !returned) return undefined;
        return value === n ? `the message is the module-level object '${n.reference.$refText}'`
            : `the message is a part of the module-level object '${n.reference.$refText}'`;
    }

    private isOuterLocal(target: AstNode, builder: ast.ChannelBuilderExpression): boolean {
        if (AstUtils.hasContainerOfType(target, c => c === builder)) return false;
        if (ast.isFunctionParameter(target) || ast.isDestructuringElement(target) || ast.isIteratorVar(target) ||
            ast.isVariablePattern(target) || ast.isSelectRecvVar(target) || ast.isWhenBinder(target)) return true;
        return ast.isVariableDeclaration(target) && this.ownerOf(target) !== undefined;
    }

    private ownerOf(node: AstNode): AstNode | undefined {
        return AstUtils.getContainerOfType(node.$container, n =>
            ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isClassMethod(n) || ast.isImplementationMethodDecl(n) ||
            ast.isClassAttributeDecl(n));
    }

    /** Numbers, bool, enums and strings; flat structs and variants of those; nullable forms. */
    isLightweight(type: TypeDescription): boolean {
        let t = this.unwrapNullable(type);
        if (this.isScalar(t)) return true;
        if (isStructType(t)) return t.fields.every(f => this.isScalar(this.unwrapNullable(f.type)));
        if (isVariantConstructorType(t)) t = t.baseVariant;
        if (isVariantType(t)) return t.constructors.every(c => c.parameters.every(p => this.isScalar(this.unwrapNullable(p.type))));
        return false;
    }

    /**
     * A type that is not lightweight whatever its type parameters stand for: an array, a class,
     * a function, or a struct or variant with a part that is none of a scalar and a type parameter.
     */
    neverLightweight(type: TypeDescription): boolean {
        let t = this.unwrapNullable(type);
        if (isGenericType(t) || this.isScalar(t)) return false;
        const part = (p: TypeDescription) => {
            const inner = this.unwrapNullable(p);
            return !isGenericType(inner) && !this.isScalar(inner);
        };
        if (isStructType(t)) return t.fields.some(f => part(f.type));
        if (isVariantConstructorType(t)) t = t.baseVariant;
        if (isVariantType(t)) return t.constructors.some(c => c.parameters.some(p => part(p.type)));
        return true;
    }

    /** The type under `?` and under a const qualification: neither changes what a copy holds. */
    private unwrapNullable(type: TypeDescription): TypeDescription {
        let t = this.q.resolve(type);
        while (isNullableType(t) || isConstType(t)) t = this.q.resolve(t.baseType);
        return t;
    }

    private isScalar(type: TypeDescription): boolean {
        const t = this.q.resolve(type);
        return isIntegerType(t) || isFloatType(t) || t.kind === TypeKind.Bool || isEnumType(t) ||
            t.kind === TypeKind.String || t.kind === TypeKind.StringLiteral || t.kind === TypeKind.StringEnum;
    }

    private isBasicGlobal(type: TypeDescription): boolean {
        const t = this.unwrapNullable(type);
        return isIntegerType(t) || isFloatType(t) || t.kind === TypeKind.Bool || isEnumType(t);
    }

    /** Why running this node may reach unknown code, or undefined. */
    private direct(n: AstNode, visiting: Set<AstNode>): Reason | undefined {
        if (ast.isSpawnExpression(n)) return unknown(`'spawn' starts another process`);
        if (ast.isProcessPidExpression(n) || ast.isProcessStaticCall(n)) return unknown(`'process' reads the running process`);
        if (ast.isQualifiedReference(n)) {
            const target = n.reference?.ref;
            if (ast.isVariableDeclaration(target) && !this.ownerOf(target) && !this.isBasicGlobal(this.q.typeOf(n))) {
                return { text: `'${n.reference.$refText}' is a module-level object`, global: true };
            }
            return undefined;
        }
        if (ast.isFunctionCall(n)) return this.call(n, visiting);
        if (ast.isIndexAccess(n) || ast.isReverseIndexAccess(n)) return this.operator(n.expr, '[]', visiting);
        if (ast.isBinaryExpression(n) && (!n.op.endsWith('=') || ['==', '!=', '<=', '>='].includes(n.op))) return this.operator(n.left, n.op, visiting);
        if (ast.isNewExpression(n)) return this.construct(n, visiting);
        if (ast.isForEachIterator(n) || ast.isForEachTupleIterator(n)) return this.iterate(n.collection, visiting);
        return undefined;
    }

    private call(call: ast.FunctionCall, visiting: Set<AstNode>): Reason | undefined {
        const callee = call.expr;
        if (ast.isLambdaExpression(callee)) return this.body(callee, visiting);
        if (ast.isMemberAccess(callee)) {
            const target = callee.element?.ref;
            if (ast.isBuiltinSymbolFn(target) || ast.isFFIMethodHeader(target)) return undefined;
            if (ast.isExternFFIDecl(target?.$container)) return undefined;
            const receiver = this.q.resolve(this.q.typeOf(callee.expr));
            const name = callee.element?.$refText ?? '';
            if (this.dispatches(receiver)) return unknown(`'${name}' is picked at run time`);
            if (ast.isFunctionDeclaration(target)) return this.function(target, call, visiting);
            const method = ast.isClassMethod(target) ? target : ast.isMethodHeader(target) && ast.isClassMethod(target.$container) ? target.$container : undefined;
            if (method) return this.methods(this.overloads(method, name, call), visiting);
            if (ast.isMethodHeader(target)) return unknown(`'${name}' is picked at run time`);
            if (ast.isVariantConstructor(target)) return undefined;
            return this.callable(this.q.typeOf(callee), name, visiting);
        }
        if (ast.isQualifiedReference(callee)) {
            const target = callee.reference?.ref;
            const name = callee.reference.$refText;
            if (ast.isFunctionDeclaration(target)) return this.function(target, call, visiting);
            if (ast.isVariantConstructor(target) || ast.isTypeDeclaration(target)) return undefined;
            const lambda = this.knownLambda(callee);
            if (lambda) return this.body(lambda, visiting);
            return this.callable(this.q.typeOf(callee), name, visiting);
        }
        return this.callable(this.q.typeOf(callee), 'this call', visiting);
    }

    /**
     * The lambda a name holds when its code is known: a local initialized with a lambda and
     * never assigned again (`let` or `let const`), or a parameter of a function being followed
     * whose call gives it one.
     */
    private knownLambda(expr: ast.Expression): ast.LambdaExpression | undefined {
        if (ast.isLambdaExpression(expr)) return expr;
        if (!ast.isQualifiedReference(expr)) return undefined;
        const target = expr.reference?.ref;
        if (ast.isVariableDeclSingle(target) && ast.isLambdaExpression(target.initializer) && isNeverReassigned(target)) return target.initializer;
        return target ? this.bound.get(target) : undefined;
    }

    /** A call of a value: a class instance's `()` is known; a function value or an interface is not. */
    private callable(type: TypeDescription, name: string, visiting: Set<AstNode>): Reason | undefined {
        const t = this.unwrapNullable(type);
        if (isClassType(t)) return this.classMethods(t, '()', visiting);
        if (this.dispatches(t)) return unknown(`'${name}' is picked at run time`);
        if (isFunctionType(t)) return unknown(`'${name}' is a function value whose code is not known`);
        return undefined;
    }

    private dispatches(type: TypeDescription): boolean {
        const t = this.unwrapNullable(type);
        return isInterfaceType(t) || isGenericType(t);
    }

    private operator(left: ast.Expression, op: string, visiting: Set<AstNode>): Reason | undefined {
        const t = this.unwrapNullable(this.q.typeOf(left));
        if (this.dispatches(t)) return unknown(`'${op}' is picked at run time`);
        if (isClassType(t)) return this.classMethods(t, op, visiting);
        return undefined;
    }

    private construct(node: ast.NewExpression, visiting: Set<AstNode>): Reason | undefined {
        const t = this.unwrapNullable(this.q.typeOf(node));
        if (!isClassType(t) || !ast.isClassType(t.node)) return undefined;
        for (const attribute of t.node.attributes) {
            if (attribute.initializer) {
                const reason = this.walk(attribute.initializer, visiting);
                if (reason) return reason;
            }
        }
        return this.classMethods(t, 'init', visiting);
    }

    private iterate(collection: ast.Expression, visiting: Set<AstNode>): Reason | undefined {
        const t = this.unwrapNullable(this.q.typeOf(collection));
        if (isArrayType(t) || t.kind === TypeKind.String) return undefined;
        if (this.dispatches(t)) return unknown(`the iterator of '${collection.$cstNode?.text ?? 'this value'}' is picked at run time`);
        if (!isClassType(t) || !ast.isClassType(t.node)) return undefined;
        const getters = t.node.methods.filter(m => m.method.names.includes('getIterator'));
        for (const getter of getters) {
            const result = getter.method.header?.returnType;
            if (result && this.dispatches(this.q.typeOf(result))) return unknown(`the iterator 'getIterator' gives is picked at run time`);
        }
        return this.methods(getters, visiting) ?? this.iteratorMethods(getters, visiting);
    }

    private iteratorMethods(getters: ast.ClassMethod[], visiting: Set<AstNode>): Reason | undefined {
        for (const getter of getters) {
            const result = getter.method.header?.returnType;
            const t = result ? this.unwrapNullable(this.q.typeOf(result)) : undefined;
            if (t && isClassType(t)) {
                const reason = this.classMethods(t, 'hasNext', visiting) ?? this.classMethods(t, 'next', visiting);
                if (reason) return reason;
            }
        }
        return undefined;
    }

    private classMethods(type: TypeDescription, name: string, visiting: Set<AstNode>): Reason | undefined {
        const t = this.q.resolve(type);
        if (!isClassType(t) || !ast.isClassType(t.node)) return undefined;
        return this.methods(t.node.methods.filter(m => m.method.names.includes(name)), visiting);
    }

    /** Every overload a call may pick: all of them when an argument's type is a type parameter. */
    private overloads(method: ast.ClassMethod, name: string, call: ast.FunctionCall): ast.ClassMethod[] {
        if (!this.hasGenericArgument(call) || !ast.isClassType(method.$container)) return [method];
        return method.$container.methods.filter(m => m.method.names.includes(name));
    }

    private hasGenericArgument(call: ast.FunctionCall): boolean {
        return call.args.some(a => isGenericType(this.unwrapNullable(this.q.typeOf(a))));
    }

    private function(fn: ast.FunctionDeclaration, call: ast.FunctionCall, visiting: Set<AstNode>): Reason | undefined {
        const candidates = this.hasGenericArgument(call)
            ? (fn.$container as { definitions?: AstNode[] } | undefined)?.definitions?.filter((d): d is ast.FunctionDeclaration =>
                ast.isFunctionDeclaration(d) && d.name === fn.name) ?? [fn]
            : [fn];
        for (const candidate of candidates) {
            const params = candidate.header?.args ?? [];
            for (let i = call.args.length; i < params.length; i++) {
                const value = params[i].defaultValue;
                const reason = value ? this.walk(value, visiting) : undefined;
                if (reason) return reason;
            }
            const reason = this.followed(candidate, call, visiting);
            if (reason) return reason;
        }
        return undefined;
    }

    /**
     * A function's body as one call runs it: a parameter the call gives a lambda whose code is
     * known runs that lambda's code (3.10.3: the code is known when compiling).
     */
    private followed(fn: ast.FunctionDeclaration, call: ast.FunctionCall, visiting: Set<AstNode>): Reason | undefined {
        const params = fn.header?.args ?? [];
        const given = new Map<AstNode, ast.LambdaExpression>();
        call.args.forEach((arg, i) => {
            const lambda = params[i] && this.knownLambda(arg);
            if (lambda) given.set(params[i], lambda);
        });
        if (given.size === 0) return this.body(fn, visiting);
        const outer = this.bound;
        this.bound = new Map([...outer, ...given]);
        try {
            return this.body(fn, visiting);
        } finally {
            this.bound = outer;
        }
    }

    private methods(methods: ast.ClassMethod[], visiting: Set<AstNode>): Reason | undefined {
        for (const m of methods) {
            const reason = this.body(m, visiting);
            if (reason) return reason;
        }
        return undefined;
    }

    /** The first reason a function's body reaches unknown code, memoized. */
    private body(fn: AstNode & Body, visiting: Set<AstNode>): Reason | undefined {
        // a body followed with lambdas given to parameters is its own case: it is not kept
        const kept = this.bound.size === 0;
        const known = kept ? this.summaries.get(fn) : undefined;
        if (known !== undefined) return known ?? undefined;
        if (visiting.has(fn)) return undefined;
        visiting.add(fn);
        const reason = this.walk(fn.body ?? fn.expr, visiting);
        visiting.delete(fn);
        if (kept && (visiting.size === 0 || reason)) this.summaries.set(fn, reason ?? null);
        return reason;
    }

    private walk(root: AstNode | undefined, visiting: Set<AstNode>): Reason | undefined {
        if (!root) return undefined;
        for (const n of AstUtils.streamAst(root)) {
            const reason = this.direct(n, visiting);
            if (reason) return reason;
        }
        return undefined;
    }
}
