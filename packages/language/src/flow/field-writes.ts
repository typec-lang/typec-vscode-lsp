/**
 * Field-write summaries for path narrowing (spec 3.5.1, 3.5.4): which fields a call may
 * write, by the type holding the field, through the called code and everything it calls.
 * `havoc` means the call may run code that cannot be seen (a function value, an interface
 * method, a foreign function, a channel or process builtin) or suspend.
 *
 * A summary is the union of the direct writes of every function reachable from the call,
 * so recursion needs no fixed point.
 */

import { AstNode, AstUtils } from 'langium';
import * as ast from '../generated/ast.js';
import { isClassType, isConstType, isInterfaceType, isNullableType, isReferenceType, TypeDescription } from '../typing/type-c-types.js';
import type { TypeCTypeProvider } from '../typing/type-c-type-provider.js';
import type { TypeCTypeUtils } from '../typing/type-utils.js';

export interface FieldWrite {
    readonly holder: TypeDescription;
    readonly name: string;
}

export interface WriteSummary {
    readonly havoc: boolean;
    readonly writes: readonly FieldWrite[];
}

type Callable = ast.FunctionDeclaration | ast.ClassMethod | ast.ImplementationMethodDecl;

interface Direct {
    readonly havoc: boolean;
    readonly writes: FieldWrite[];
    readonly callees: Callable[];
}

/** What a site runs: the functions it calls, or code that cannot be seen. */
type Targets = Callable[] | 'havoc';

const HAVOC: WriteSummary = { havoc: true, writes: [] };
const BUILTIN_PURE = new Set(['array', 'string']);
const ASSIGNMENT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const NO_METHOD_OPS = new Set(['==', '!=', '&&', '||', '??', ...ASSIGNMENT_OPS]);

export class FieldWrites {
    private readonly directs = new WeakMap<AstNode, Direct>();
    private readonly summaries = new WeakMap<AstNode, WriteSummary>();
    private readonly inProgress = new Set<AstNode>();

    constructor(private readonly typeProvider: TypeCTypeProvider, private readonly typeUtils: TypeCTypeUtils) {}

    /** What the code a site runs may write: a call, `new`, an operator or a step. */
    ofSite(site: AstNode): WriteSummary {
        const targets = this.targetsOf(site);
        if (targets === 'havoc') return HAVOC;
        return this.union(targets);
    }

    /** Whether a site runs code: a call, `new`, a user operator. */
    runsCode(site: AstNode): boolean {
        return ast.isFunctionCall(site) || ast.isNewExpression(site) || this.operatorName(site) !== undefined;
    }

    /** The type holding the field a write `r.f` targets. */
    holderOf(receiver: ast.Expression): TypeDescription {
        return this.strip(this.typeProvider.getType(receiver));
    }

    // ------------------------------------------------------------------ summaries

    private union(roots: readonly Callable[]): WriteSummary {
        const writes: FieldWrite[] = [];
        const seen = new Set<AstNode>();
        const stack = [...roots];
        while (stack.length > 0) {
            const fn = stack.pop()!;
            if (seen.has(fn)) continue;
            seen.add(fn);
            const cached = this.summaries.get(fn);
            if (cached) {
                if (cached.havoc) return HAVOC;
                writes.push(...cached.writes);
                continue;
            }
            const direct = this.directOf(fn);
            if (!direct || direct.havoc) return HAVOC;
            writes.push(...direct.writes);
            stack.push(...direct.callees);
        }
        return { havoc: false, writes };
    }

    private directOf(fn: Callable): Direct | undefined {
        const cached = this.directs.get(fn);
        if (cached) return cached;
        if (this.inProgress.has(fn)) {
            this.typeProvider.noteCycleCut();
            return undefined;
        }
        this.inProgress.add(fn);
        try {
            const direct: Direct = { havoc: false, writes: [], callees: [] };
            for (const n of this.ownNodes(fn)) {
                if (!this.collect(n, direct)) {
                    const havoc: Direct = { havoc: true, writes: [], callees: [] };
                    this.directs.set(fn, havoc);
                    return havoc;
                }
            }
            this.directs.set(fn, direct);
            return direct;
        } catch {
            this.typeProvider.noteCycleCut();
            return undefined;
        } finally {
            this.inProgress.delete(fn);
        }
    }

    /** Adds what one node does; false when it runs unseen code. */
    private collect(n: AstNode, direct: Direct): boolean {
        if (ast.isYieldExpression(n) || ast.isWhenExpression(n) || ast.isSpawnExpression(n) || ast.isChannelBuilderExpression(n)) return false;
        if (ast.isSelectExpression(n) && n.defaults.length === 0) return false;
        if (ast.isSelectStatement(n) && !n.cases.some(ast.isSelectDefaultCase)) return false;
        if ((ast.isForEachIterator(n) || ast.isForEachTupleIterator(n)) && this.iteratesObject(n.collection)) return false;
        const written = this.writtenField(n);
        if (written) direct.writes.push(written);
        if (this.runsCode(n)) {
            const targets = this.targetsOf(n);
            if (targets === 'havoc') return false;
            direct.callees.push(...targets);
        }
        return true;
    }

    /** `r.f` written by an assignment, a compound assignment or a step. */
    private writtenField(n: AstNode): FieldWrite | undefined {
        let target: AstNode | undefined;
        if (ast.isBinaryExpression(n) && ASSIGNMENT_OPS.has(n.op)) target = n.left;
        else if (ast.isPostfixOp(n) || (ast.isUnaryExpression(n) && (n.op === '++' || n.op === '--'))) target = n.expr;
        if (!ast.isMemberAccess(target)) return undefined;
        const element = target.element?.ref;
        if (ast.isClassAttributeDecl(element) && element.isStatic) return undefined;
        return { holder: this.holderOf(target.expr), name: target.element?.$refText ?? '' };
    }

    // ------------------------------------------------------------------ targets

    private targetsOf(site: AstNode): Targets {
        if (ast.isFunctionCall(site)) return this.callTargets(site);
        if (ast.isNewExpression(site)) {
            if (!site.instanceType) return [];
            const cls = this.classNode(this.typeProvider.getType(site.instanceType));
            return cls ? this.methodsNamed(cls, 'init') : [];
        }
        const op = this.operatorName(site);
        if (op === undefined) return [];
        const operand = ast.isBinaryExpression(site) ? site.left : (site as unknown as { expr: ast.Expression }).expr;
        // An operator on a literal (`-1`) runs no method; typing the literal could need the
        // call it is an argument of, which may be the one being linked.
        if (ast.isLiteralExpression(operand)) return [];
        const raw = this.typeProvider.getType(operand);
        const type = this.strip(raw);
        const cls = this.classNode(type);
        if (cls) return this.methodsNamed(cls, op);
        const proto = this.prototypeOf(raw);
        if (proto) {
            return proto.methods.filter(m => m.names.includes(op)).map(m => m.node?.$container)
                .filter((m): m is ast.ClassMethod => ast.isClassMethod(m));
        }
        if (isInterfaceType(type)) {
            const impure = type.methods.some(m => m.names.includes(op) && !m.isPure);
            return impure ? 'havoc' : [];
        }
        return [];
    }

    private callTargets(call: ast.FunctionCall): Targets {
        const callee = call.expr;
        let target: AstNode | undefined;
        if (ast.isQualifiedReference(callee)) target = callee.reference?.ref;
        else if (ast.isMemberAccess(callee)) target = callee.element?.ref;
        else return 'havoc';
        if (ast.isFunctionDeclaration(target) || ast.isClassMethod(target) || ast.isImplementationMethodDecl(target)) return [target];
        if (ast.isMethodHeader(target)) {
            const owner = target.$container;
            if (ast.isClassMethod(owner) || ast.isImplementationMethodDecl(owner)) return [owner];
            return target.isMut ? 'havoc' : [];
        }
        if (ast.isBuiltinSymbolFn(target)) return BUILTIN_PURE.has(target.$container.name) ? [] : 'havoc';
        if (ast.isVariantConstructor(target) || ast.isTypeDeclaration(target)) return [];
        return 'havoc';
    }

    /** The operator method name a site may call: a binary or unary operator, `[]`, a step. */
    private operatorName(site: AstNode): string | undefined {
        if (ast.isBinaryExpression(site)) {
            if (ASSIGNMENT_OPS.has(site.op) && site.op !== '=') return site.op.slice(0, -1);
            return NO_METHOD_OPS.has(site.op) ? undefined : site.op;
        }
        if (ast.isUnaryExpression(site)) return site.op;
        if (ast.isPostfixOp(site)) return site.op;
        if (ast.isIndexAccess(site)) return '[]';
        if (ast.isIndexSet(site)) return '[]=';
        if (ast.isReverseIndexAccess(site)) return '[-]';
        if (ast.isReverseIndexSet(site)) return '[-]=';
        return undefined;
    }

    private methodsNamed(cls: ast.ClassType, name: string): Callable[] {
        const out: Callable[] = cls.methods.filter(m => m.method?.names?.includes(name));
        for (const adopted of cls.implementations) {
            const decl = adopted.type?.field?.ref;
            if (ast.isTypeDeclaration(decl) && ast.isImplementationType(decl.definition)) {
                out.push(...decl.definition.methods.filter(m => m.method?.names?.includes(name)));
            }
        }
        return out;
    }

    /** The prototype of a named struct type, through `const` and `?`. */
    private prototypeOf(type: TypeDescription) {
        let t = type;
        for (let i = 0; i < 8 && (isConstType(t) || isNullableType(t)); i++) t = t.baseType;
        if (!isReferenceType(t) || !ast.isTypeDeclaration(t.declaration)) return undefined;
        return this.typeProvider.getStructPrototypeMethods(t.declaration);
    }

    private classNode(type: TypeDescription): ast.ClassType | undefined {
        const t = this.strip(type);
        return isClassType(t) && ast.isClassType(t.node) ? t.node : undefined;
    }

    iteratesObject(collection: ast.Expression): boolean {
        try {
            const t = this.strip(this.typeProvider.getType(collection));
            return isClassType(t) || isInterfaceType(t);
        } catch {
            return true;
        }
    }

    /** The type without aliases, `const` and `?`. */
    strip(type: TypeDescription): TypeDescription {
        let t = this.typeUtils.resolveDeepIfReference(type);
        for (let i = 0; i < 8 && (isConstType(t) || isNullableType(t)); i++) t = this.typeUtils.resolveDeepIfReference(t.baseType);
        return t;
    }

    /** Nodes of a function's own body: nested functions and lambdas are not run by it. */
    private *ownNodes(fn: Callable): Generator<AstNode> {
        const stack: AstNode[] = [];
        if (fn.body) stack.push(fn.body);
        if (fn.expr) stack.push(fn.expr);
        while (stack.length > 0) {
            const n = stack.pop()!;
            yield n;
            if (ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n)) continue;
            for (const c of AstUtils.streamContents(n)) stack.push(c);
        }
    }
}
