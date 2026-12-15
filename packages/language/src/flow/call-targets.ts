/**
 * The targets of a call (spec 3.7.2): the bodies a call may run, as far as they are known. Used
 * by the checked copies of generic code (`generic-instances.ts`), which judge each body a call
 * reaches with the type arguments of that call.
 */

import { AstNode, AstUtils } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import { isClassType, isCoroutineType, isNullableType, isStructType, TypeDescription } from '../typing/type-c-types.js';

/** A body a call may run. */
export type FlowFunction = ast.FunctionDeclaration | ast.ClassMethod | ast.ImplementationMethodDecl | ast.LambdaExpression;

export function isFlowFunction(node: AstNode | undefined): node is FlowFunction {
    return ast.isFunctionDeclaration(node) || ast.isClassMethod(node) || ast.isImplementationMethodDecl(node) || ast.isLambdaExpression(node);
}

/**
 * What a call runs, with the receiver of a method: one body (`direct`), one of a known set (`set`), a built-in method
 * (`builtin`), nothing but a new value (`fresh`), or code known only by its signature
 * (`opaque`: an extern function, an interface method, a function value of unknown origin).
 */
export type Targets =
    | { kind: 'direct'; fn: FlowFunction; receiver?: ast.Expression }
    | { kind: 'set'; fns: readonly FlowFunction[]; receiver?: ast.Expression }
    | { kind: 'builtin' }
    | { kind: 'fresh' }
    | { kind: 'opaque' }
    | { kind: 'unknown' };

export class CallTargets {
    constructor(private readonly services: TypeCServices) {}

    private get typeUtils() { return this.services.typing.TypeUtils; }

    private typeOf(node: AstNode): TypeDescription | undefined {
        try { return this.services.typing.TypeProvider.getType(node); } catch { return undefined; }
    }

    /** The function whose body evaluates `node`, if any. */
    private enclosingFunction(node: AstNode): FlowFunction | undefined {
        for (let cur = node.$container; cur; cur = cur.$container) {
            if (isFlowFunction(cur)) return cur;
        }
        return undefined;
    }

    private isGlobal(node: AstNode): boolean {
        return ast.isVariableDeclaration(node) && !this.enclosingFunction(node);
    }

    /** The targets of a call, as precise as is provably complete. */
    targets(call: ast.FunctionCall): Targets {
        const callee = call.expr;
        const calleeType = this.typeOf(callee);
        // resuming a coroutine instance runs a body known here only by its signature
        if (calleeType && isCoroutineType(this.typeUtils.resolveIfReference(calleeType))) return { kind: 'opaque' };
        if (ast.isLambdaExpression(callee)) return callee.fnType === 'fn' ? { kind: 'direct', fn: callee } : { kind: 'opaque' };
        if (ast.isQualifiedReference(callee)) {
            const ref = callee.reference?.ref;
            if (!ref) return { kind: 'unknown' };
            if (ast.isFunctionDeclaration(ref)) return ref.fnType === 'fn' && (ref.body || ref.expr) ? { kind: 'direct', fn: ref } : { kind: 'opaque' };
            if (ast.isVariantConstructor(ref) || ast.isTypeDeclaration(ref)) return { kind: 'fresh' };
            if (ast.isFFIMethodHeader(ref)) return { kind: 'opaque' };
            const operator = this.callOperatorTargets(callee);
            if (operator) return operator;
            return ast.isVariableDeclaration(ref) ? this.valueTargets(callee) : { kind: 'opaque' };
        }
        if (ast.isMemberAccess(callee)) {
            const ref = callee.element?.ref;
            if (!ref) return { kind: 'unknown' };
            const method = ast.isMethodHeader(ref) && (ast.isClassMethod(ref.$container) || ast.isImplementationMethodDecl(ref.$container)) ? ref.$container : ref;
            if (ast.isClassMethod(method) || ast.isImplementationMethodDecl(method)) {
                return method.body || method.expr ? { kind: 'direct', fn: method, receiver: method.isStatic ? undefined : callee.expr } : { kind: 'opaque' };
            }
            if (ast.isMethodHeader(ref)) {
                // a local that only ever holds objects made here by `new`: their classes' methods are every target
                const methods = this.instanceMethods(callee.expr, callee.element?.$refText ?? '', call.args?.length ?? 0);
                return methods ? { kind: 'set', fns: methods, receiver: callee.expr } : { kind: 'opaque' };
            }
            if (ast.isFunctionDeclaration(ref)) return ref.fnType === 'fn' && (ref.body || ref.expr) ? { kind: 'direct', fn: ref } : { kind: 'opaque' };
            if (ast.isFFIMethodHeader(ref)) return { kind: 'opaque' };
            if (ast.isBuiltinSymbolFn(ref)) return { kind: 'builtin' };
            if (ast.isVariantConstructor(ref)) return { kind: 'fresh' };
            if (ast.isStructField(ref)) {
                const targets = this.valueTargets(callee);
                if (targets.kind === 'set') return targets;
            }
            return this.callOperatorTargets(callee) ?? { kind: 'opaque' };
        }
        const targets = this.valueTargets(callee);
        return targets.kind === 'set' ? targets : this.callOperatorTargets(callee) ?? { kind: 'opaque' };
    }

    /** The bodies a function value may be, when all its values are known. */
    private valueTargets(callee: ast.Expression): Targets {
        const fns = this.callableValues(callee)?.map(value => ast.isLambdaExpression(value) ? value
            : ast.isQualifiedReference(value) ? value.reference?.ref : undefined);
        return fns?.length && fns.every(isFlowFunction) ? { kind: 'set', fns } : { kind: 'opaque' };
    }

    /**
     * The methods an interface call on `receiver` may run when the receiver is a local whose
     * every value is a `new` of a class (through casts, branches and other such locals): the
     * methods of that name and parameter count of those classes, all with a body here.
     * Undefined for any other receiver.
     */
    private instanceMethods(receiver: ast.Expression, name: string, count: number): FlowFunction[] | undefined {
        const owner = this.enclosingFunction(receiver);
        if (!owner) return undefined;
        const methods: FlowFunction[] = [];
        const seen = new Set<AstNode>();
        const work: (ast.Expression | undefined)[] = [receiver];
        while (work.length) {
            const value = work.pop();
            if (!value) return undefined;
            if (ast.isTypeCastExpression(value) && value.castType === 'as') { work.push(value.left); continue; }
            if (ast.isConditionalExpression(value)) { work.push(...value.thens, value.elseExpr); continue; }
            if (ast.isNewExpression(value)) {
                const declared = value.instanceType ? this.typeOf(value.instanceType) : this.typeOf(value);
                const resolved = declared && this.typeUtils.resolveIfReference(declared);
                if (!resolved || !isClassType(resolved) || !ast.isClassType(resolved.node)) return undefined;
                const found = resolved.node.methods.filter(m => !m.isStatic && m.method?.names?.includes(name) && (m.method.header?.args?.length ?? 0) === count);
                if (found.length === 0 || found.some(m => !(m.body || m.expr))) return undefined;
                for (const m of found) if (!methods.includes(m)) methods.push(m);
                continue;
            }
            if (!ast.isQualifiedReference(value)) return undefined;
            const ref = value.reference?.ref;
            if (!ast.isVariableDeclSingle(ref) || this.enclosingFunction(ref) !== owner) return undefined;
            if (seen.has(ref)) continue;
            seen.add(ref);
            work.push(ref.initializer);
            for (const node of AstUtils.streamAllContents(owner)) {
                if (ast.isBinaryExpression(node) && node.op === '=' && ast.isQualifiedReference(node.left) &&
                    node.left.reference?.ref === ref) work.push(node.right);
            }
        }
        return methods.length ? methods : undefined;
    }

    /**
     * A call of an object's `()` operator: every `()` method of its class, when they all have a
     * body here; a struct or interface value gives only the signature. Undefined when the callee
     * is no such object.
     */
    private callOperatorTargets(callee: ast.Expression): Targets | undefined {
        const type = this.typeOf(callee);
        if (!type) return undefined;
        let resolved = this.typeUtils.resolveIfReference(type);
        if (isNullableType(resolved)) resolved = this.typeUtils.resolveIfReference(resolved.baseType);
        if (isStructType(resolved) || this.typeUtils.asInterfaceType(resolved)) return { kind: 'opaque' };
        if (!isClassType(resolved) || !ast.isClassType(resolved.node)) return undefined;
        const methods = resolved.node.methods.filter(m => !m.isStatic && m.method?.names?.includes('()'));
        if (methods.length === 0) return undefined;
        if (methods.some(m => !(m.body || m.expr))) return { kind: 'opaque' };
        return { kind: 'set', fns: methods, receiver: callee };
    }

    /**
     * Every value a function-typed local may hold, as the expressions that made it (lambdas and
     * names of functions): its initializer and every assignment, through branches, casts, `??`
     * and other such locals and struct fields. Undefined when one of them is not known.
     */
    callableValues(expr: ast.Expression): readonly ast.Expression[] | undefined {
        // Coalescing filters null only from its left contribution. Keep that context
        // through aliases, and revisit a binding if its unfiltered value is also needed.
        const work: { value: ast.Expression | undefined; nonNull: boolean }[] = [{ value: expr, nonNull: false }];
        const seen = new Map<ast.VariableDeclSingle, number>();
        const result = new Set<ast.Expression>();
        while (work.length) {
            const { value, nonNull } = work.pop()!;
            if (!value) return undefined;
            if (nonNull && ast.isNullLiteralExpression(value)) continue;
            if (ast.isConditionalExpression(value)) {
                let reachesElse = true;
                for (let i = 0; i < value.conditions.length; i++) {
                    if (ast.isFalseBooleanLiteral(value.conditions[i])) continue;
                    work.push({ value: value.thens[i], nonNull });
                    if (ast.isTrueBooleanLiteral(value.conditions[i])) { reachesElse = false; break; }
                }
                if (reachesElse) work.push({ value: value.elseExpr, nonNull });
                continue;
            }
            if (ast.isBinaryExpression(value) && value.op === '??') {
                const leftType = this.typeOf(value.left);
                const side = leftType ? this.typeUtils.coalescingSide(leftType) : 'both';
                if (side !== 'right') work.push({ value: value.left, nonNull: true });
                if (side !== 'left') work.push({ value: value.right, nonNull });
                continue;
            }
            if (ast.isLambdaExpression(value) && value.fnType === 'fn') { result.add(value); continue; }
            if (ast.isTypeCastExpression(value) && value.castType === 'as') { work.push({ value: value.left, nonNull }); continue; }
            // a function value read from a struct field: every value the field was given
            if (ast.isMemberAccess(value) && ast.isStructField(value.element?.ref)) {
                const given = this.fieldValues(value);
                if (!given) return undefined;
                for (const v of given) work.push({ value: v, nonNull });
                continue;
            }
            if (!ast.isQualifiedReference(value)) return undefined;
            const ref = value.reference?.ref;
            if (ast.isFunctionDeclaration(ref) && ref.fnType === 'fn' && (ref.body || ref.expr)) {
                result.add(value);
                continue;
            }
            if (!ast.isVariableDeclSingle(ref) || this.isGlobal(ref)) return undefined;
            const context = nonNull ? 1 : 2;
            if ((seen.get(ref) ?? 0) & context) continue;
            seen.set(ref, (seen.get(ref) ?? 0) | context);
            const owner = this.enclosingFunction(ref);
            if (!owner) return undefined;
            work.push({ value: ref.initializer, nonNull });
            for (const node of AstUtils.streamAllContents(owner)) {
                if (ast.isBinaryExpression(node) && node.op === '=' &&
                    ast.isQualifiedReference(node.left) && node.left.reference?.ref === ref) work.push({ value: node.right, nonNull });
            }
        }
        return result.size ? [...result] : undefined;
    }

    /**
     * The values a struct field may hold, read as `base.f`: the field's value in every struct
     * literal the base may be (through locals, branches and casts), provided no assignment of the
     * enclosing function writes a field of that name. Undefined when the base is anything else.
     */
    private fieldValues(access: ast.MemberAccess): ast.Expression[] | undefined {
        const name = access.element?.$refText;
        if (!name) return undefined;
        const owner = this.enclosingFunction(access);
        if (!owner) return undefined;
        for (const node of AstUtils.streamAllContents(owner)) {
            if (ast.isBinaryExpression(node) && node.op === '=' && ast.isMemberAccess(node.left) &&
                node.left.element?.$refText === name) return undefined;
        }
        const literals: ast.NamedStructConstructionExpression[] = [];
        const work: (ast.Expression | undefined)[] = [access.expr];
        const seen = new Set<ast.VariableDeclSingle>();
        while (work.length) {
            const value = work.pop();
            if (!value) return undefined;
            if (ast.isNamedStructConstructionExpression(value)) {
                if (value.fields.some(f => !ast.isStructFieldKeyValuePair(f))) return undefined;
                literals.push(value);
                continue;
            }
            if (ast.isConditionalExpression(value)) { work.push(...value.thens, value.elseExpr); continue; }
            if (ast.isTypeCastExpression(value) && value.castType === 'as') { work.push(value.left); continue; }
            if (ast.isDenullExpression(value)) { work.push(value.expr); continue; }
            if (!ast.isQualifiedReference(value)) return undefined;
            const ref = value.reference?.ref;
            if (!ast.isVariableDeclSingle(ref) || this.isGlobal(ref) || this.enclosingFunction(ref) !== owner) return undefined;
            if (seen.has(ref)) continue;
            seen.add(ref);
            work.push(ref.initializer);
            for (const node of AstUtils.streamAllContents(owner)) {
                if (ast.isBinaryExpression(node) && node.op === '=' &&
                    ast.isQualifiedReference(node.left) && node.left.reference?.ref === ref) work.push(node.right);
            }
        }
        const out: ast.Expression[] = [];
        for (const literal of literals) {
            const field = literal.fields.find(f => ast.isStructFieldKeyValuePair(f) && f.name === name);
            if (!field || !ast.isStructFieldKeyValuePair(field) || !field.expr) return undefined;
            out.push(field.expr);
        }
        return out.length ? out : undefined;
    }
}
