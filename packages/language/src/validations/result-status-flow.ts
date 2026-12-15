import { AstNode, AstUtils, ValidationAcceptor } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { FlowDomain, FlowWalker } from "./concurrency-flow.js";

/** Operations whose result comes with a status (3.10.3). */
const PAIRED_OPERATIONS = new Set(['recv', 'tryRecv', 'await', 'tryAwait']);

/**
 * The status pairs of one function body. An operation is named by the destructuring that
 * receives it; running that destructuring again makes a new operation, so older copies of
 * its status no longer speak for it.
 */
interface StatusState {
    /** Status variable → the operation it reports, or null when no longer known. */
    status: Map<AstNode, AstNode | null>;
    /** Result variable → its operation. */
    results: Map<AstNode, AstNode>;
    /** Operations proven Ok on this path. */
    ok: Set<AstNode>;
}

/**
 * concurrency.unchecked-result (3.10.3): the value slot of `recv`, `tryRecv`, `await` and
 * `tryAwait` is usable only on a path that proves its own status is Ok.
 */
export class ResultStatusFlow implements FlowDomain<StatusState> {
    private readonly reported = new Set<AstNode>();

    constructor(
        private readonly accept: ValidationAcceptor,
        private readonly isPairedReceiver: (expr: ast.Expression) => boolean,
        /** Whether `value` names the case `Ok` of the enum that is the type of `status`. */
        private readonly isOkOf: (value: AstNode, status: ast.Expression) => boolean
    ) {}

    run(body: AstNode | undefined): void {
        if (!body || !AstUtils.streamAst(body).some(n => ast.isVariableDeclTupleDestructuring(n) && this.operationOf(n) !== undefined)) return;
        new FlowWalker(this).body(body, { status: new Map(), results: new Map(), ok: new Set() });
    }

    copy(s: StatusState): StatusState {
        return { status: new Map(s.status), results: new Map(s.results), ok: new Set(s.ok) };
    }

    join(a: StatusState, b: StatusState): StatusState {
        const status = new Map<AstNode, AstNode | null>();
        for (const [k, v] of a.status) status.set(k, b.status.has(k) && b.status.get(k) === v ? v : null);
        for (const k of b.status.keys()) if (!a.status.has(k)) status.set(k, null);
        const results = new Map(a.results);
        for (const [k, v] of b.results) results.set(k, v);
        return { status, results, ok: new Set([...a.ok].filter(o => b.ok.has(o))) };
    }

    same(a: StatusState, b: StatusState): boolean {
        if (a.status.size !== b.status.size || a.results.size !== b.results.size || a.ok.size !== b.ok.size) return false;
        for (const [k, v] of a.status) if (!b.status.has(k) || b.status.get(k) !== v) return false;
        for (const [k, v] of a.results) if (b.results.get(k) !== v) return false;
        return [...a.ok].every(o => b.ok.has(o));
    }

    private operationOf(decl: { initializer?: ast.Expression }): ast.FunctionCall | undefined {
        const init = decl.initializer;
        if (!ast.isFunctionCall(init) || !ast.isMemberAccess(init.expr)) return undefined;
        const name = init.expr.element?.$refText;
        return name && PAIRED_OPERATIONS.has(name) && this.isPairedReceiver(init.expr.expr) ? init : undefined;
    }

    declare(decl: ast.VariableDeclaration, s: StatusState): void {
        if (ast.isVariableDeclTupleDestructuring(decl) && this.operationOf(decl)) {
            for (const [k, v] of s.status) if (v === decl) s.status.set(k, null);
            s.ok.delete(decl);
            const [value, status] = decl.elements;
            if (value?.name) s.results.set(value, decl);
            if (status?.name) s.status.set(status, decl);
            return;
        }
        s.status.delete(decl);
        s.results.delete(decl);
        if (ast.isVariableDeclSingle(decl) && ast.isQualifiedReference(decl.initializer)) {
            const source = decl.initializer.reference?.ref;
            if (source && s.status.has(source)) s.status.set(decl, s.status.get(source) ?? null);
        }
    }

    assign(node: ast.BinaryExpression, s: StatusState): void {
        if (!ast.isQualifiedReference(node.left)) return;
        const target = node.left.reference?.ref;
        if (!target) return;
        s.results.delete(target);
        const source = node.op === '=' && ast.isQualifiedReference(node.right) ? node.right.reference?.ref : undefined;
        if (source && s.status.has(source)) s.status.set(target, s.status.get(source) ?? null);
        else if (s.status.has(target)) s.status.set(target, null);
    }

    refine(cond: ast.Expression, s: StatusState, truth: boolean): void {
        if (ast.isUnaryExpression(cond) && cond.op === '!') return this.refine(cond.expr as ast.Expression, s, !truth);
        if (!ast.isBinaryExpression(cond)) return;
        if ((cond.op === '&&' && truth) || (cond.op === '||' && !truth)) {
            this.refine(cond.left, s, truth);
            this.refine(cond.right, s, truth);
            return;
        }
        if ((cond.op === '==' && truth) || (cond.op === '!=' && !truth)) {
            const op = this.isOkOf(cond.right, cond.left) ? this.operationTested(cond.left, s)
                : this.isOkOf(cond.left, cond.right) ? this.operationTested(cond.right, s) : undefined;
            if (op) s.ok.add(op);
        }
    }

    private operationTested(statusSide: ast.Expression, s: StatusState): AstNode | undefined {
        if (!ast.isQualifiedReference(statusSide)) return undefined;
        const target = statusSide.reference?.ref;
        return target ? s.status.get(target) ?? undefined : undefined;
    }

    matchArm(target: ast.Expression, patterns: ast.MatchCasePattern[], s: StatusState): void {
        if (patterns.length !== 1 || !this.isOkOf(patterns[0], target)) return;
        const op = this.operationTested(target, s);
        if (op) s.ok.add(op);
    }

    visit(node: AstNode, s: StatusState, flow: FlowWalker<StatusState>): void {
        if (ast.isQualifiedReference(node)) this.checkUse(node, s, flow);
    }

    closure(fn: ast.LambdaExpression | ast.FunctionDeclaration, s: StatusState, flow: FlowWalker<StatusState>): void {
        const body = fn.body ?? fn.expr;
        if (!body) return;
        for (const n of AstUtils.streamAst(body)) if (ast.isQualifiedReference(n)) this.checkUse(n, s, flow);
    }

    private checkUse(node: ast.QualifiedReference, s: StatusState, flow: FlowWalker<StatusState>): void {
        const target = node.reference?.ref;
        const op = target ? s.results.get(target) : undefined;
        if (!op || s.ok.has(op) || !flow.reporting || this.reported.has(node)) return;
        this.reported.add(node);
        this.accept('error', `'${node.reference.$refText}' is usable only where its status is proven Ok.`,
            { node, code: ErrorCode.TC_UNCHECKED_RESULT });
    }
}
