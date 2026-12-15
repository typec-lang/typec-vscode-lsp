import { AstNode, AstUtils, ValidationAcceptor } from "langium";
import { WarningCode } from "../codes/warnings.js";
import * as ast from "../generated/ast.js";
import { FlowDomain, FlowWalker } from "./concurrency-flow.js";

/** An index proven Ok: a literal by its value, or a local by its binding. */
type IndexKey = AstNode | string;

/** For each `let (values, statuses) = process.awaitAll(…)`, the indices whose status is proven Ok on this path. */
type AwaitAllState = Map<ast.VariableDeclTupleDestructuring, Set<IndexKey>>;

/** Where, in source order, the names of one awaitAll stop being followed. */
interface Lost {
    /** The first use of the statuses that is not an element read: the elements are no longer checked. */
    statuses: number;
    /** The first assignment of the results: they are no longer followed. */
    results: number;
}

/**
 * concurrency.unchecked-element (3.1.23): an element of the results of
 * `let (values, statuses) = process.awaitAll(hs)` is read only where the status at the same
 * index is proven Ok: under `statuses[k] == ProcessStatus.Ok` (or after `!= Ok` leaves), with
 * the same literal index or the same local not assigned since. Any other use of the results
 * (passed, bound, iterated, a method other than `length`) is reported where it is written.
 * After a use of the statuses other than an element read or `length`, every element read is
 * reported; after an assignment of the results, nothing is. The check is the compiler's: the
 * order of these last uses is the order of the source.
 */
export class AwaitAllFlow implements FlowDomain<AwaitAllState> {
    private readonly reported = new Set<AstNode>();
    private readonly lost = new Map<ast.VariableDeclTupleDestructuring, Lost>();

    constructor(
        private readonly accept: ValidationAcceptor,
        /** Whether `value` names the case `Ok` of the enum that is the type of `status`. */
        private readonly isOkOf: (value: AstNode, status: ast.Expression) => boolean
    ) {}

    run(body: AstNode | undefined): void {
        if (!body || !AstUtils.streamAst(body).some(n => ast.isQualifiedReference(n) && this.awaitAllOf(n.reference?.ref) !== undefined)) return;
        new FlowWalker(this).body(body, new Map());
    }

    copy(s: AwaitAllState): AwaitAllState {
        return new Map([...s].map(([k, v]) => [k, new Set(v)]));
    }

    join(a: AwaitAllState, b: AwaitAllState): AwaitAllState {
        const out: AwaitAllState = new Map();
        for (const [decl, keys] of a) {
            const other = b.get(decl);
            if (other) out.set(decl, new Set([...keys].filter(k => other.has(k))));
        }
        return out;
    }

    same(a: AwaitAllState, b: AwaitAllState): boolean {
        if (a.size !== b.size) return false;
        for (const [decl, keys] of a) {
            const other = b.get(decl);
            if (!other || other.size !== keys.size || [...keys].some(k => !other.has(k))) return false;
        }
        return true;
    }

    /** The awaitAll destructuring that binds `binding`, as its results or its statuses. */
    private awaitAllOf(binding: AstNode | undefined): ast.VariableDeclTupleDestructuring | undefined {
        const decl = binding?.$container;
        if (!ast.isDestructuringElement(binding) || !ast.isVariableDeclTupleDestructuring(decl)) return undefined;
        const init = decl.initializer;
        if (!ast.isProcessStaticCall(init) || init.member !== 'awaitAll') return undefined;
        return decl.elements.length === 2 && decl.elements.every(e => e.name) ? decl : undefined;
    }

    declare(decl: ast.VariableDeclaration, s: AwaitAllState): void {
        const bindings: AstNode[] = ast.isVariableDeclSingle(decl) ? [decl]
            : ast.isVariableDeclTupleDestructuring(decl) || ast.isVariableDeclArrayDestructuring(decl) || ast.isVariableDeclStructDestructuring(decl)
                ? decl.elements : [];
        for (const binding of bindings) this.forget(binding, s);
        if (ast.isVariableDeclTupleDestructuring(decl) && this.awaitAllOf(decl.elements[0]) === decl) s.set(decl, new Set());
    }

    assign(node: ast.BinaryExpression, s: AwaitAllState): void {
        if (ast.isQualifiedReference(node.left) && node.left.reference?.ref) this.forget(node.left.reference.ref, s);
    }

    /** A local assigned again: an index it was proven with no longer stands for the same element. */
    private forget(binding: AstNode, s: AwaitAllState): void {
        for (const keys of s.values()) keys.delete(binding);
        const decl = this.awaitAllOf(binding);
        if (decl && decl.elements[0] === binding) s.delete(decl);
    }

    refine(cond: ast.Expression, s: AwaitAllState, truth: boolean): void {
        if (ast.isUnaryExpression(cond) && cond.op === '!' && ast.isBinaryExpression(cond.expr) && (cond.expr.op === '&&' || cond.expr.op === '||')) {
            return this.refine(cond.expr, s, !truth);
        }
        if (!ast.isBinaryExpression(cond)) return;
        if ((cond.op === '&&' && truth) || (cond.op === '||' && !truth)) {
            this.refine(cond.left, s, truth);
            this.refine(cond.right, s, truth);
            return;
        }
        if (!((cond.op === '==' && truth) || (cond.op === '!=' && !truth))) return;
        const status = this.isOkOf(cond.right, cond.left) ? cond.left : this.isOkOf(cond.left, cond.right) ? cond.right : undefined;
        const looped = this.loopStatus(status);
        if (looped) {
            s.get(looped.decl)?.add(looped.index);
            return;
        }
        if (!ast.isIndexAccess(status) || status.indexes.length !== 1 || !ast.isQualifiedReference(status.expr)) return;
        const binding = status.expr.reference?.ref;
        const decl = this.awaitAllOf(binding);
        const key = this.indexKey(status.indexes[0]);
        if (!decl || decl.elements[1] !== binding || key === undefined) return;
        s.get(decl)?.add(key);
    }

    /**
     * `st` of `foreach i, st in statuses`: both names of the loop are immutable, so `st` is the
     * status at `i`.
     */
    private loopStatus(status: ast.Expression | undefined): { decl: ast.VariableDeclTupleDestructuring; index: ast.IteratorVar } | undefined {
        const element = ast.isQualifiedReference(status) ? status.reference?.ref : undefined;
        const loop = element?.$container;
        if (!ast.isIteratorVar(element) || !ast.isForEachIterator(loop) || loop.valueVar !== element || !loop.indexVar?.name ||
            !ast.isQualifiedReference(loop.collection)) return undefined;
        const binding = loop.collection.reference?.ref;
        const decl = this.awaitAllOf(binding);
        if (!decl || decl.elements[1] !== binding || this.lostAt(decl).statuses <= this.offset(loop)) return undefined;
        return { decl, index: loop.indexVar };
    }

    /** An index that can be matched with a check: an integer literal, or a local. */
    private indexKey(index: ast.Expression): IndexKey | undefined {
        if (ast.isIntegerLiteral(index)) {
            try {
                return `#${BigInt(index.value.replace(/_/g, '').replace(/[uUiI]$/, ''))}`;
            } catch {
                return undefined;
            }
        }
        if (!ast.isQualifiedReference(index)) return undefined;
        const binding = index.reference?.ref;
        return ast.isVariableDeclaration(binding) || ast.isDestructuringElement(binding) || ast.isFunctionParameter(binding) || ast.isIteratorVar(binding)
            ? binding : undefined;
    }

    visit(node: AstNode, s: AwaitAllState, flow: FlowWalker<AwaitAllState>): void {
        if ((ast.isPostfixOp(node) || (ast.isUnaryExpression(node) && (node.op === '++' || node.op === '--'))) &&
            ast.isQualifiedReference(node.expr) && node.expr.reference?.ref) {
            this.forget(node.expr.reference.ref, s);
        }
        if (!flow.reporting) return;
        if (ast.isQualifiedReference(node)) this.checkWholeUse(node);
        else if (ast.isIndexAccess(node) || ast.isReverseIndexAccess(node)) this.checkElementRead(node, s);
    }

    private checkElementRead(node: ast.IndexAccess | ast.ReverseIndexAccess, s: AwaitAllState): void {
        if (this.isPlainTarget(node)) return;
        const results = this.results(node.expr);
        if (!results || !this.followed(results.decl, node)) return;
        const key = ast.isIndexAccess(node) && node.indexes.length === 1 ? this.indexKey(node.indexes[0]) : undefined;
        const proven = key !== undefined && this.lostAt(results.decl).statuses > this.offset(node) && !!s.get(results.decl)?.has(key);
        if (!proven) this.report(node, results.name);
    }

    /**
     * A use of the results that is not an element read, `length` or the target of `=`; and
     * `foreach v in values`, which reads every element.
     */
    private checkWholeUse(node: ast.QualifiedReference): void {
        const results = this.results(node);
        if (!results || this.isPlainTarget(node) || !this.followed(results.decl, node)) return;
        const iterated = ast.isForEachIterator(node.$container) && node.$container.collection === node;
        if (iterated || !(this.isPart(node) || this.withStatuses(node, results.decl))) this.report(node, results.name);
    }

    /**
     * The results in a tuple with their own statuses (`return (values, statuses)`, in either
     * order): the caller gets each result with its status.
     */
    private withStatuses(node: ast.QualifiedReference, decl: ast.VariableDeclTupleDestructuring): boolean {
        const tuple = node.$container;
        if (!ast.isTupleExpression(tuple) || this.lostAt(decl).statuses <= this.offset(tuple)) return false;
        return tuple.expressions.some(e => ast.isQualifiedReference(e) && e.reference?.ref === decl.elements[1]);
    }

    /** The awaitAll whose results `expr` names, if any. */
    private results(expr: ast.Expression): { decl: ast.VariableDeclTupleDestructuring; name: string } | undefined {
        if (!ast.isQualifiedReference(expr)) return undefined;
        const binding = expr.reference?.ref;
        const decl = this.awaitAllOf(binding);
        return decl && decl.elements[0] === binding ? { decl, name: decl.elements[0].name! } : undefined;
    }

    /** The results are followed until they are assigned. */
    private followed(decl: ast.VariableDeclTupleDestructuring, node: AstNode): boolean {
        return this.offset(node) < this.lostAt(decl).results;
    }

    /** `x[…]`, `x[-…]`, `x[…] = v`, `x.length` or `foreach v in x`: a use of `x` through its elements. */
    private isPart(node: ast.QualifiedReference): boolean {
        const parent = node.$container;
        if ((ast.isIndexAccess(parent) || ast.isIndexSet(parent) || ast.isReverseIndexAccess(parent) || ast.isReverseIndexSet(parent)) && parent.expr === node) return true;
        if (ast.isMemberAccess(parent) && parent.expr === node && parent.element?.$refText === 'length') return true;
        return ast.isForEachIterator(parent) && parent.collection === node;
    }

    private isPlainTarget(node: AstNode): boolean {
        const parent = node.$container;
        return ast.isBinaryExpression(parent) && parent.op === '=' && parent.left === node;
    }

    private lostAt(decl: ast.VariableDeclTupleDestructuring): Lost {
        let lost = this.lost.get(decl);
        if (lost) return lost;
        lost = { statuses: Infinity, results: Infinity };
        const [results, statuses] = decl.elements;
        const scope = AstUtils.getContainerOfType(decl, n => ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) ||
            ast.isClassMethod(n) || ast.isImplementationMethodDecl(n)) ?? AstUtils.findRootNode(decl);
        for (const n of AstUtils.streamAst(scope)) {
            if (!ast.isQualifiedReference(n)) continue;
            const ref = n.reference?.ref;
            if (ref === statuses && !this.isPart(n)) lost.statuses = Math.min(lost.statuses, this.offset(n));
            if (ref === results && this.isPlainTarget(n)) lost.results = Math.min(lost.results, this.offset(n));
        }
        this.lost.set(decl, lost);
        return lost;
    }

    private offset(node: AstNode): number {
        return node.$cstNode?.offset ?? 0;
    }

    private report(node: AstNode, name: string): void {
        if (this.reported.has(node)) return;
        this.reported.add(node);
        this.accept('warning', `An element of '${name}' is read where its status is not known to be Ok: a process that did not end with Ok left no result.`,
            { node, code: WarningCode.TC_UNCHECKED_ELEMENT });
    }
}
