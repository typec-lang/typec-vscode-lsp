import { AstNode, AstUtils, ValidationAcceptor } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { FlowDomain, FlowWalker } from "./concurrency-flow.js";

/** On some path: the receive end was passed on, or received from by this process. */
interface EndState {
    passed: boolean;
    claimed: boolean;
}

type InboxState = Map<AstNode, EndState>;

export interface InboxQueries {
    /** Whether a binding holds an inbox receive end. */
    isInbox(binding: AstNode): boolean;
    /** Whether an expression gives an inbox receive end. */
    givesInbox(expr: ast.Expression): boolean;
}

/**
 * The inbox receive end (3.10.5). It is used as a method receiver or a select arm's channel,
 * or passed on (an argument, a return value, a binding), which transfers it; any other use
 * copies, stores, sends or captures it [inbox.invalid-use]. A receive claims it for this
 * process, and a claimed end does not go to another process [inbox.live-receiver]. A claim
 * follows the end through bindings and through calls that give it back.
 */
export class InboxFlow implements FlowDomain<InboxState> {
    private readonly reported = new Set<AstNode>();
    private root: AstNode | undefined;
    private flow: FlowWalker<InboxState> | undefined;

    constructor(private readonly accept: ValidationAcceptor, private readonly queries: InboxQueries) {}

    run(root: AstNode, body: AstNode | undefined): void {
        if (!body || !AstUtils.streamAst(body).some(n => ast.isQualifiedReference(n) && !!n.reference?.ref && this.queries.isInbox(n.reference.ref))) return;
        this.root = root;
        this.flow = new FlowWalker(this);
        this.flow.body(body, new Map());
    }

    copy(s: InboxState): InboxState {
        return new Map([...s].map(([k, v]) => [k, { ...v }]));
    }

    join(a: InboxState, b: InboxState): InboxState {
        const out = this.copy(a);
        for (const [k, v] of b) {
            const prev = out.get(k);
            out.set(k, { passed: v.passed || !!prev?.passed, claimed: v.claimed || !!prev?.claimed });
        }
        return out;
    }

    same(a: InboxState, b: InboxState): boolean {
        const keys = new Set([...a.keys(), ...b.keys()]);
        for (const k of keys) {
            const x = a.get(k), y = b.get(k);
            if (!!x?.passed !== !!y?.passed || !!x?.claimed !== !!y?.claimed) return false;
        }
        return true;
    }

    private ownRoot(binding: AstNode): boolean {
        const owner = AstUtils.getContainerOfType(binding.$container, n =>
            ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isClassMethod(n) || ast.isImplementationMethodDecl(n));
        return owner === this.root;
    }

    private state(s: InboxState, binding: AstNode): EndState {
        let st = s.get(binding);
        if (!st) {
            st = { passed: false, claimed: false };
            s.set(binding, st);
        }
        return st;
    }

    declare(decl: ast.VariableDeclaration, s: InboxState): void {
        if (ast.isVariableDeclTupleDestructuring(decl)) {
            for (const e of decl.elements) if (e.name && this.queries.isInbox(e)) s.set(e, { passed: false, claimed: false });
            return;
        }
        if (!this.queries.isInbox(decl)) return;
        s.set(decl, { passed: false, claimed: this.claimedIn(decl.initializer, s) });
    }

    assign(node: ast.BinaryExpression, s: InboxState): void {
        const target = ast.isQualifiedReference(node.left) ? node.left.reference?.ref : undefined;
        if (target && this.queries.isInbox(target)) s.set(target, { passed: false, claimed: this.claimedIn(node.right, s) });
    }

    /** Whether the receive end an expression gives may be claimed: a claimed binding, or a call given one. */
    private claimedIn(expr: ast.Expression | undefined, s: InboxState): boolean {
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference?.ref;
            return !!ref && !!s.get(ref)?.claimed;
        }
        if (ast.isFunctionCall(expr) && this.queries.givesInbox(expr)) return expr.args.some(a => this.claimedIn(a, s));
        return false;
    }

    visit(node: AstNode, s: InboxState): void {
        if (!ast.isQualifiedReference(node)) return;
        const binding = node.reference?.ref;
        if (!binding || !this.queries.isInbox(binding) || !this.ownRoot(binding)) return;
        const st = this.state(s, binding);
        const parent = node.$container;
        if (ast.isMemberAccess(parent) && parent.expr === node && ast.isFunctionCall(parent.$container) && parent.$container.expr === parent) {
            const name = parent.element?.$refText;
            this.afterTransfer(node, st);
            if (name === 'recv' || name === 'tryRecv') st.claimed = true;
            return;
        }
        if (ast.isSelectRecvCase(parent) && parent.channel === node) {
            this.afterTransfer(node, st);
            st.claimed = true;
            return;
        }
        if (ast.isFunctionCall(parent) && parent.args.includes(node)) return this.passedAsArgument(node, parent, st);
        // the owner takes the ring of the inbox it is started with (3.10.4)
        if (ast.isProcessStaticCall(parent) && parent.member === 'sharedSpawn' && parent.args.includes(node)) {
            this.afterTransfer(node, st);
            st.passed = true;
            return;
        }
        if ((ast.isReturnStatement(parent) && parent.expr === node) ||
            ((ast.isLambdaExpression(parent) || ast.isFunctionDeclaration(parent) || ast.isClassMethod(parent)) && parent.expr === node) ||
            (ast.isVariableDeclSingle(parent) && parent.initializer === node) ||
            (ast.isBinaryExpression(parent) && parent.op === '=' && parent.right === node)) {
            this.afterTransfer(node, st);
            st.passed = true;
            return;
        }
        this.report(node, ErrorCode.TC_INBOX_INVALID_USE, `An inbox receive end is used by its methods, in a select, or by passing it on: ` +
            `'${node.reference.$refText}' cannot be copied, stored or sent.`);
    }

    private passedAsArgument(node: ast.QualifiedReference, call: ast.FunctionCall, st: EndState): void {
        const name = node.reference.$refText;
        const callee = call.expr;
        if (ast.isMemberAccess(callee) && ast.isBuiltinSymbolFn(callee.element?.ref)) {
            this.report(node, ErrorCode.TC_INBOX_INVALID_USE, `An inbox receive end cannot be sent: '${name}' is used by its methods or passed on.`);
            return;
        }
        const target = ast.isQualifiedReference(callee) ? callee.reference?.ref : ast.isMemberAccess(callee) ? callee.element?.ref : undefined;
        const param = this.parameterFor(target, call.args.indexOf(node));
        if (param && ast.isFunctionDeclaration(target) && this.isTypeParameter(param, target)) {
            this.report(node, ErrorCode.TC_INBOX_INVALID_USE, `An inbox receive end cannot pass through a type parameter: '${name}'.`);
            return;
        }
        this.afterTransfer(node, st);
        const spawned = ast.isSpawnExpression(call.$container) && call.$container.fn === call;
        if (st.claimed && (spawned || (param && target && this.spawnsParameter(target, param)))) {
            this.report(node, ErrorCode.TC_INBOX_LIVE_RECEIVER, spawned
                ? `'${name}' may be claimed by this process: another process cannot receive from it.`
                : `'${name}' may be claimed by this process, and this call gives it to another process.`);
        }
        st.passed = true;
    }

    private afterTransfer(node: ast.QualifiedReference, st: EndState): void {
        if (st.passed) {
            this.report(node, ErrorCode.TC_INBOX_INVALID_USE, `Inbox receive end '${node.reference.$refText}' was passed on, on a path to this use.`);
        }
    }

    private parameterFor(target: AstNode | undefined, index: number): ast.FunctionParameter | undefined {
        const header = ast.isFunctionDeclaration(target) || ast.isLambdaExpression(target) ? target.header
            : ast.isMethodHeader(target) ? target.header : undefined;
        return (header as { args?: ast.FunctionParameter[] } | undefined)?.args?.[index];
    }

    private isTypeParameter(param: ast.FunctionParameter, fn: ast.FunctionDeclaration): boolean {
        const type = param.type;
        return ast.isReferenceType(type) && !type.parent && fn.genericParameters.some(g => g.name === type.field?.$refText);
    }

    /** Whether a function's body spawns a call given this parameter. */
    private spawnsParameter(target: AstNode, param: ast.FunctionParameter): boolean {
        const body = (target as { body?: AstNode; expr?: AstNode }).body ?? (target as { expr?: AstNode }).expr;
        if (!body) return false;
        return AstUtils.streamAst(body).some(n => ast.isSpawnExpression(n) &&
            AstUtils.streamAst(n).some(r => ast.isQualifiedReference(r) && r.reference?.ref === param));
    }

    closure(fn: ast.LambdaExpression | ast.FunctionDeclaration): void {
        const body = fn.body ?? fn.expr;
        if (!body) return;
        for (const n of AstUtils.streamAst(body)) {
            if (!ast.isQualifiedReference(n)) continue;
            const binding = n.reference?.ref;
            if (!binding || !this.queries.isInbox(binding) || AstUtils.hasContainerOfType(binding, c => c === fn)) continue;
            this.report(n, ErrorCode.TC_INBOX_INVALID_USE, `An inbox receive end cannot be captured: pass '${n.reference.$refText}' as an argument.`);
        }
    }

    private report(node: AstNode, code: ErrorCode, message: string): void {
        if (!this.flow?.reporting || this.reported.has(node)) return;
        this.reported.add(node);
        this.accept('error', message, { node, code });
    }
}
