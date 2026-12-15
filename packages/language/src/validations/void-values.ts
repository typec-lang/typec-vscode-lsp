import { AstNode, AstUtils } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import type { FlowFunction } from '../flow/call-targets.js';
import { isAssignmentOperator } from '../typing/operator-utils.js';
import { containsGenericType, isArrayType, isNullableType, TypeDescription, TypeKind } from '../typing/type-c-types.js';

type Bindings = ReadonlyMap<ast.GenericType, TypeDescription>;

/** The array methods that read an element. */
const ELEMENT_READS = new Set(['pop', 'remove', 'indexOf', 'contains']);

/** A void value used where it is read, inside one instance of generic code. */
export interface InstanceVoidRead {
    /** The instance, named with its type arguments. */
    readonly instance: string;
    /** The line of the read in the generic code. */
    readonly line: number;
    /** What the read is: `it cannot be read`, `a 'void[]' has no element to read`, ... */
    readonly reason: string;
}

/**
 * expr.void-value (2.9, 3.1.5): `void` has no value. A name, a field or an array element of
 * type `void` is not read, except as the target of `=`; an element of a `void[]` is not read
 * by `pop`, `remove`, `indexOf`, `contains` or a foreach. These are the read forms: where one
 * of them stands as an operand, an argument or a bound value, the read itself is reported.
 */
export class VoidValues {
    constructor(private readonly services: TypeCServices) {}
    private get provider() { return this.services.typing.TypeProvider; }
    private get utils() { return this.services.typing.TypeUtils; }
    private get instances() { return this.services.flow.GenericInstances; }

    /** A name, a member or an element of an array: the expressions whose void value is a read. */
    isReadForm(node: AstNode, typeOf: (n: AstNode) => TypeDescription = n => this.provider.getType(n)): boolean {
        if (ast.isQualifiedReference(node) || ast.isMemberAccess(node)) return true;
        if (!ast.isIndexAccess(node) && !ast.isReverseIndexAccess(node)) return false;
        return isArrayType(this.resolve(typeOf(node.expr)));
    }

    /** The target of `=`: written, not read. */
    isWritten(node: AstNode): boolean {
        const parent = node.$container;
        return ast.isBinaryExpression(parent) && parent.op === '=' && parent.left === node;
    }

    isVoid(type: TypeDescription): boolean {
        return this.resolve(type).kind === TypeKind.Void;
    }

    /** Whether a type is `void[]`. */
    isVoidArray(type: TypeDescription): boolean {
        const resolved = this.resolve(type);
        return isArrayType(resolved) && this.isVoid(resolved.elementType);
    }

    private resolve(type: TypeDescription): TypeDescription {
        let resolved = this.utils.resolveDeepIfReference(this.utils.accessType(type));
        if (isNullableType(resolved)) resolved = this.utils.resolveDeepIfReference(resolved.baseType);
        return resolved;
    }

    /**
     * Why `node` reads a void value, given the type of each expression, or undefined. Only the
     * read forms and the element reads of a `void[]` are asked here; the positions a void value
     * takes as an operand, an argument or a tuple element are asked by `voidPosition`.
     */
    readReason(node: AstNode, typeOf: (n: AstNode) => TypeDescription): string | undefined {
        if ((ast.isQualifiedReference(node) || ast.isMemberAccess(node) || ast.isIndexAccess(node) || ast.isReverseIndexAccess(node)) &&
            !this.isWritten(node) && this.isReadForm(node, typeOf) && this.isVoid(typeOf(node))) {
            return ast.isIndexAccess(node) || ast.isReverseIndexAccess(node) ? "a 'void[]' has no element to read" : 'it cannot be read';
        }
        if (ast.isFunctionCall(node) && ast.isMemberAccess(node.expr) && ELEMENT_READS.has(node.expr.element?.$refText ?? '') &&
            this.isVoidArray(typeOf(node.expr.expr))) {
            return "a 'void[]' has no element to read";
        }
        if (ast.isForEachIterator(node) && this.isVoidArray(typeOf(node.collection))) return "a 'void[]' has no element to read";
        return undefined;
    }

    /**
     * Inside an instance, a void value that is not a read form, where it is an operand, an
     * argument or a tuple element. A void array's methods take void values.
     */
    private voidPosition(node: AstNode, typeOf: (n: AstNode) => TypeDescription): { at: AstNode; reason: string } | undefined {
        const isVoidValue = (e: AstNode | undefined) => !!e && !this.isReadForm(e, typeOf) && this.isVoid(typeOf(e));
        if (ast.isBinaryExpression(node) && !isAssignmentOperator(node.op)) {
            const operand = [node.left, node.right].find(isVoidValue);
            return operand ? { at: operand, reason: 'it cannot be an operand' } : undefined;
        }
        if (ast.isUnaryExpression(node) && isVoidValue(node.expr)) return { at: node.expr, reason: 'it cannot be an operand' };
        if (ast.isTupleExpression(node)) {
            const element = node.expressions.find(isVoidValue);
            return element ? { at: element, reason: 'it cannot be a tuple element' } : undefined;
        }
        if (ast.isFunctionCall(node)) {
            if (ast.isMemberAccess(node.expr) && this.isVoidArray(typeOf(node.expr.expr))) return undefined;
            const argument = node.args.find(isVoidValue);
            return argument ? { at: argument, reason: 'it cannot be an argument' } : undefined;
        }
        return undefined;
    }

    /**
     * The first void value read in an instance this call or `new` creates (2.6.5), with
     * `void` as a type argument: in its body, or in an instance it creates in turn. A read
     * already wrong in the generic code is reported there, not here.
     */
    instanceRead(node: ast.FunctionCall | ast.NewExpression): InstanceVoidRead | undefined {
        const seen = new Set<string>();
        const visit = (fn: FlowFunction, bindings: Bindings, path: readonly FlowFunction[]): InstanceVoidRead | undefined => {
            const body = fn.body ?? fn.expr;
            // an instance with no void type argument creates none in turn: its generic code would name void itself
            if (!body || path.includes(fn) || ![...bindings.values()].some(type => this.isVoid(type))) return undefined;
            if ([...bindings.values()].some(type => containsGenericType(type))) return undefined;
            const name = ast.isFunctionDeclaration(fn) ? fn.name : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
            const instance = `${name}<${[...bindings.values()].map(t => t.toString()).join(', ')}>`;
            if (seen.has(instance)) return undefined;
            seen.add(instance);
            const found = this.readIn(body, bindings);
            if (found) return { instance, ...found };
            const events = this.instances.reachableEvents(fn, bindings);
            for (const call of [...events.calls, ...events.news]) {
                const targets = ast.isNewExpression(call) ? this.instances.instanceMethods(call) : this.instances.specializedTargets(call);
                for (const target of targets.targets) {
                    const inner = new Map([...target.bindings].map(([p, type]) => [p, this.utils.substituteGenericBindings(type, bindings)] as const));
                    const found = visit(target.fn, inner, [...path, fn]);
                    if (found) return found;
                }
            }
            return undefined;
        };
        const roots = ast.isNewExpression(node) ? this.instances.instanceMethods(node) : this.instances.specializedTargets(node);
        for (const { fn, bindings } of roots.targets) {
            const found = visit(fn, bindings, []);
            if (found) return found;
        }
        return undefined;
    }

    /**
     * The first read of a void value in a body, once the bindings are put in, that the generic
     * code itself does not have. A value of `T?` is no void value with `T = void`: the instance
     * makes `void?`, which is type.nullable-void where the instance is created.
     */
    private readIn(body: AstNode, bindings: Bindings): { line: number; reason: string } | undefined {
        const raw = (n: AstNode) => this.provider.getType(n);
        const concrete = (n: AstNode) => isNullableType(this.utils.accessType(raw(n))) ? raw(n) : this.utils.substituteGenericBindings(raw(n), bindings);
        for (const node of AstUtils.streamAst(body)) {
            const reason = this.readReason(node, concrete);
            if (reason && !this.readReason(node, raw)) return { line: this.line(node), reason };
            const position = this.voidPosition(node, concrete);
            if (position && !this.isVoid(raw(position.at))) return { line: this.line(position.at), reason: position.reason };
        }
        return undefined;
    }

    private line(node: AstNode): number {
        return (node.$cstNode?.range.start.line ?? 0) + 1;
    }
}
