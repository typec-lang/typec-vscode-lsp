/**
 * Control-flow narrowing for Type-C (spec 3.5).
 *
 * A read of a binding asks what is known about it at that point. The answer is computed
 * forward along the one path of containers that leads from the body's entry to the read:
 * each statement before the read changes what is known (an assignment or a declaration
 * replaces it, a branch narrows it, a merge joins its continuing paths, a loop header joins
 * its entry with its back edges until nothing changes), and each container on the way adds
 * its own facts (the true branch of an `if`, the arm of a `match`, the right operand of
 * `&&`).
 *
 * The state also carries a version: a new one at every assignment, the same one through
 * narrowing, a merged one where paths with different versions join.
 */

import { AstNode, AstUtils, DocumentState, RefResolving, type DefaultReference } from 'langium';
import * as ast from '../generated/ast.js';
import {
    TypeDescription,
    TypeKind,
    isNullableType,
    isErrorType,
    isNeverType,
    isFunctionType,
    isTypeGuardType,
    isReferenceType,
    isVariantType,
    isVariantConstructorType,
    isConstType,
    isGenericType,
    isUnionType,
    isClassType,
    isStructType,
    isInterfaceType,
    isImplementationType,
    isArrayType,
    isStringType,
    VariantConstructorTypeDescription,
} from './type-c-types.js';
import type { TypeCTypeFactory } from './type-factory.js';
import type { TypeCTypeProvider } from './type-c-type-provider.js';
import type { TypeCTypeUtils } from './type-utils.js';
import { FieldWrites } from '../flow/field-writes.js';
import { rethrowPending } from './pending-type.js';
import { MatchArm, MatchCoverage } from '../flow/match-coverage.js';

/** What the analysis follows: a binding, or a field path below a binding or `this`. */
export interface FlowTarget {
    /** The binding (local, parameter, pattern or iterator variable), or the type `this` belongs to. */
    readonly root: AstNode;
    /** The binding's name, `this` for a path on `this`. */
    readonly rootName: string;
    /** Field names below the root, outermost first: `o.inner.s` is `inner`, `s`. */
    readonly names: readonly string[];
    /** The type holding the i-th of those fields, computed when a write asks for it. */
    readonly holder: (i: number) => TypeDescription;
    /** The declared type: what the target holds when nothing more is known. */
    readonly declared: TypeDescription;
}

interface FlowState {
    readonly t: TypeDescription;
    readonly v: string;
}

/** `undefined`: no path reaches this point. */
type State = FlowState | undefined;

interface LoopFrame {
    readonly loop: AstNode;
    readonly breaks: State[];
    readonly continues: State[];
}

/** Where a condition is tested: the target's version there, and how deep saved conditions go. */
interface FactSite {
    readonly v: string;
    readonly depth: number;
}

/** One query: the target, and the loops and `do` bodies being run. */
class Walk {
    readonly loops: LoopFrame[] = [];
    readonly dos: State[][] = [];
    /** Whether the states entering statements may be kept for later queries. */
    keep = false;
    constructor(readonly target: FlowTarget, readonly key: string) {}
}

/** A node's place in its document: its preorder number, the last number below it, and the flow names of the document. */
interface Span {
    readonly pre: number;
    readonly post: number;
    readonly names: Map<string, number[]>;
}

/** The state entering a statement, kept for one binding and its declared type. */
interface KeptState {
    readonly declared: TypeDescription;
    readonly s: State;
}

const ASSIGNMENT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const FLOW_OPS = new Set(['==', '!=', '&&', '||', '??']);

/**
 * Context for computing narrowed types at reference sites.
 * Owned by TypeCTypeProvider, not a separate DI service.
 */
export class NarrowingContext {
    private readonly typeProvider: TypeCTypeProvider;
    private readonly typeFactory: TypeCTypeFactory;
    private readonly typeUtils: TypeCTypeUtils;

    private readonly ids = new WeakMap<AstNode, number>();
    private nextId = 0;
    /** Queries and loop headers being computed, to answer a re-entrant question with nothing known. */
    private readonly inProgress = new Set<string>();
    /** Per node: where it lies in its document, and where the names tested, assigned or declared there occur. */
    private readonly spans = new WeakMap<AstNode, Span>();
    /** Per statement and binding: the state entering it, as a query that reached it found it. */
    private readonly kept = new WeakMap<AstNode, Map<string, KeptState>>();
    private readonly parts = new WeakMap<AstNode, AstNode[]>();
    /** Per statement: whether a `return`, `break` or `continue` in it leaves it. */
    private readonly jumps = new WeakMap<AstNode, boolean>();
    /** Per loop and target: whether the loop may assign the target. */
    private readonly loopAssigns = new Map<string, boolean>();
    /** Per node: whether it may write a field or run code (paths answer to both). */
    private readonly effects = new WeakMap<AstNode, boolean>();
    /** Per binding: whether any assignment targets it. */
    private readonly reassigned = new WeakMap<AstNode, boolean>();
    private readonly fieldWrites: FieldWrites;

    constructor(
        typeProvider: TypeCTypeProvider,
        typeFactory: TypeCTypeFactory,
        typeUtils: TypeCTypeUtils,
    ) {
        this.typeProvider = typeProvider;
        this.typeFactory = typeFactory;
        this.typeUtils = typeUtils;
        this.fieldWrites = new FieldWrites(typeProvider, typeUtils);
    }

    /**
     * Compute the narrowed type for a reference at a specific site.
     * Returns undefined if no narrowing applies.
     */
    getNarrowedType(
        refSiteNode: ast.QualifiedReference,
        declNode: AstNode,
        declType: TypeDescription
    ): TypeDescription | undefined {
        if (isErrorType(declType) || isNeverType(declType)) return undefined;
        const rootName = (declNode as { name?: string }).name;
        if (!rootName) return undefined;
        const target: FlowTarget = { root: declNode, rootName, names: [], holder: () => declType, declared: declType };
        const state = this.stateAt(refSiteNode, target);
        return state && state.t !== declType ? state.t : undefined;
    }

    /**
     * The narrowed type of a field read `r.f` or `this.f.g` (3.5.1: an explicitly named field
     * path is a stable reference), or undefined when the read is not such a path or nothing
     * more than the declared field type is known.
     */
    getNarrowedPathType(node: ast.MemberAccess, declType: TypeDescription,
        typeOf: (e: ast.Expression) => TypeDescription): TypeDescription | undefined {
        if (isErrorType(declType) || isNeverType(declType)) return undefined;
        const names: string[] = [];
        const prefixes: ast.Expression[] = [];
        let cur: ast.Expression = node;
        while (ast.isMemberAccess(cur)) {
            // A member whose own name is being linked has no target yet: no path through it.
            if (this.isResolving(cur.element)) {
                this.typeProvider.noteCycleCut();
                return undefined;
            }
            if (cur.isNullable || !this.isField(cur.element?.ref)) return undefined;
            names.unshift(cur.element!.$refText);
            prefixes.unshift(cur.expr);
            cur = cur.expr;
        }
        let root: AstNode | undefined;
        let rootName: string;
        if (ast.isThisExpression(cur)) {
            root = this.thisOwner(cur);
            rootName = 'this';
        } else if (ast.isQualifiedReference(cur)) {
            root = cur.reference?.ref;
            rootName = cur.reference?.$refText ?? '';
            if (!(ast.isVariableDeclaration(root) || ast.isDestructuringElement(root) || ast.isFunctionParameter(root) ||
                ast.isVariablePattern(root) || ast.isIteratorVar(root) || ast.isSelectRecvVar(root))) return undefined;
        } else {
            return undefined;
        }
        if (!root) return undefined;
        const holders = new Map<number, TypeDescription>();
        const holder = (i: number): TypeDescription => {
            let t = holders.get(i);
            if (!t) {
                t = this.fieldWrites.strip(typeOf(prefixes[i]));
                holders.set(i, t);
            }
            return t;
        };
        const target: FlowTarget = { root, rootName, names, holder, declared: declType };
        const state = this.stateAt(node, target);
        return state && state.t !== declType ? state.t : undefined;
    }

    /** Whether a reference is in the middle of its own resolution (reading `ref` would be a cycle). */
    private isResolving(reference: unknown): boolean {
        const r = reference as { _ref?: unknown } | undefined;
        return typeof r?._ref === 'symbol';
    }

    private isField(element: AstNode | undefined): boolean {
        if (ast.isClassAttributeDecl(element) || ast.isImplementationAttributeDecl(element)) return !element.isStatic;
        return ast.isStructField(element) || element?.$type === 'VariantConstructorField';
    }

    /** The class, implementation or prototype a `this` belongs to. */
    private thisOwner(node: AstNode): AstNode | undefined {
        return AstUtils.getContainerOfType(node, n => ast.isClassType(n) || ast.isImplementationType(n) || ast.isStructPrototypeDeclaration(n));
    }

    // ------------------------------------------------------------------ the walk

    /**
     * What is known about `target` just before `use` runs. The walk starts at the body's entry,
     * at the statement declaring a local the read follows in the same block, or at the
     * nearest statement whose entry state an earlier query kept.
     */
    private stateAt(use: AstNode, target: FlowTarget): State {
        const key = [this.id(target.root), ...target.names].join('.');
        const local = target.names.length === 0 ? this.declaringStatement(target.root) : undefined;
        const keepable = target.names.length === 0 && this.inProgress.size === 0 &&
            AstUtils.getDocument(use).state >= DocumentState.Linked;
        const chain: [AstNode, AstNode][] = [];
        let node = use;
        let boundary: AstNode | undefined;
        let start: KeptState | undefined;
        let lambdaAt = -1;
        let fromDeclaration = false;
        for (let c = node.$container; c; node = c, c = c.$container) {
            if (this.isBoundary(c, target)) { boundary = c; break; }
            if (keepable) {
                start = this.keptState(node, key, target.declared);
                if (start) { boundary = c; break; }
            }
            chain.push([node, c]);
            if (ast.isLambdaExpression(c)) lambdaAt = chain.length - 1;
            if (local && c === local.$container && this.follows(c as ast.BlockStatement, node, local)) {
                fromDeclaration = true;
                boundary = c;
                break;
            }
        }
        boundary ??= node;
        if (!start && !fromDeclaration && !this.isRelevant(boundary, target)) return this.quickState(target, boundary);
        const query = `q${this.id(use)}:${key}`;
        if (this.inProgress.has(query)) {
            this.typeProvider.noteCycleCut();
            return undefined;
        }
        this.inProgress.add(query);
        try {
            const w = new Walk(target, key);
            let s: State = start ? start.s : { t: target.declared, v: `e${this.id(boundary)}` };
            for (let i = chain.length - 1; i >= 0; i--) {
                const [child, container] = chain[i];
                w.keep = keepable && i > lambdaAt;
                const next = fromDeclaration && i === chain.length - 1
                    ? this.runBlock(w, container as ast.BlockStatement, local!, child, s)
                    : this.enter(w, container, child, s);
                // Unreachable code is checked as if the last reachable state went on.
                if (next) s = next;
                if (w.keep && ast.isIfStatement(container)) this.keepState(child, w, s);
            }
            return s;
        } finally {
            this.inProgress.delete(query);
            if (this.inProgress.size === 0) this.typeProvider.narrowingQueriesEnded();
        }
    }

    /** The statement declaring a local directly in a block: a name of its own, or one of a destructuring. */
    private declaringStatement(root: AstNode): ast.VariableDeclarationStatement | undefined {
        const decl = ast.isDestructuringElement(root) ? root.$container : root;
        const statement = ast.isVariableDeclaration(decl) ? decl.$container?.$container : undefined;
        return ast.isVariableDeclarationStatement(statement) && ast.isBlockStatement(statement.$container) ? statement : undefined;
    }

    /** Whether `child` of `block` comes after `statement`. */
    private follows(block: ast.BlockStatement, child: AstNode, statement: AstNode): boolean {
        const i = block.statements.indexOf(statement as ast.Statement);
        return i >= 0 && block.statements.indexOf(child as ast.Statement) > i;
    }

    private keptState(node: AstNode, key: string, declared: TypeDescription): KeptState | undefined {
        const k = this.kept.get(node)?.get(key);
        return k && k.declared === declared ? k : undefined;
    }

    private keepState(node: AstNode, w: Walk, s: State): void {
        let byKey = this.kept.get(node);
        if (!byKey) {
            byKey = new Map();
            this.kept.set(node, byKey);
        }
        byKey.set(w.key, { declared: w.target.declared, s });
    }

    /**
     * The state entering `child` of a block: the statements before it run in order, from
     * `from` on, or from the nearest one whose entry state is kept.
     */
    private runBlock(w: Walk, block: ast.BlockStatement, from: AstNode | undefined, child: AstNode, s: State): State {
        const statements = block.statements;
        const end = statements.indexOf(child as ast.Statement);
        let i = from ? statements.indexOf(from as ast.Statement) : 0;
        if (end < 0) {
            for (const st of statements) {
                if (st === child) break;
                const next = this.stmt(w, st, s);
                if (next) s = next;
            }
            return s;
        }
        if (w.keep) {
            for (let j = end; j > i; j--) {
                const k = this.keptState(statements[j], w.key, w.target.declared);
                if (k) {
                    s = k.s;
                    i = j;
                    break;
                }
            }
        }
        for (; i < end; i++) {
            const next = this.stmt(w, statements[i], s);
            if (next) s = next;
            if (w.keep) this.keepState(statements[i + 1], w, s);
        }
        return s;
    }

    /**
     * Where the walk starts. A lambda captures a binding's value when it is made, so the
     * binding's facts there hold inside it; a field path is not captured (3.5.4), so its
     * facts end at the lambda.
     */
    private isBoundary(node: AstNode, target: FlowTarget): boolean {
        if (ast.isLambdaExpression(node)) return target.names.length > 0 || this.isInside(target.root, node);
        return ast.isFunctionDeclaration(node) || ast.isCoroutineExpression(node) ||
            ast.isClassMethod(node) || ast.isImplementationMethodDecl(node);
    }

    /** A target whose name never meets a test or an assignment: only its declaration counts. */
    private quickState(target: FlowTarget, boundary: AstNode): State {
        const decl = target.root;
        if (target.names.length > 0 || !ast.isVariableDeclSingle(decl) || !decl.initializer || !this.isInside(decl, boundary)) return undefined;
        return { t: this.assignedType(decl.initializer, target.declared), v: `k${this.id(decl)}` };
    }

    /** The state on entering `child` of `container`, given the state on entering `container`. */
    private enter(w: Walk, container: AstNode, child: AstNode, s: State): State {
        if (!s) return s;
        if (ast.isBlockStatement(container)) return this.runBlock(w, container, undefined, child, s);
        if (ast.isIfStatement(container)) {
            if (child === container.condition) return s;
            const b = this.branch(w, container.condition, s);
            if (child === container.body) return b.t;
            let f = b.f;
            for (const ei of container.elseIf) {
                if (ei === child) return f;
                f = this.branch(w, ei.condition, f).f;
            }
            return f;
        }
        if (this.isLoop(container)) return this.enterLoop(w, container, child, s);
        if (ast.isMatchStatement(container) || ast.isMatchExpression(container)) {
            if (child === container.target) return s;
            const subject = this.expr(w, container.target, s);
            const rest = this.restBefore(w, container, child, subject);
            if (ast.isMatchExpression(container) && child === container.defaultExpr) return rest;
            return this.armEntry(w, container, child as ast.MatchCaseStatement | ast.MatchCaseExpression, rest);
        }
        if (ast.isMatchCaseStatement(container) || ast.isMatchCaseExpression(container)) {
            if (child === container.body && container.guard) return this.branch(w, container.guard, s).t;
            return s;
        }
        if (ast.isConditionalExpression(container)) {
            // The state entering each condition is kept, as a block keeps the state entering
            // each statement: a query from a later arm starts at the nearest condition an
            // earlier query reached, so an `else if` chain of n arms costs n, not n².
            const conditions = container.conditions;
            const index = conditions.indexOf(child as ast.Expression) >= 0 ? conditions.indexOf(child as ast.Expression)
                : container.thens.indexOf(child as ast.Expression) >= 0 ? container.thens.indexOf(child as ast.Expression)
                : conditions.length - 1;
            let cur: State = s;
            let i = 0;
            if (w.keep) {
                for (let j = index; j > 0; j--) {
                    const k = this.keptState(conditions[j], w.key, w.target.declared);
                    if (k) {
                        cur = k.s;
                        i = j;
                        break;
                    }
                }
            }
            for (; i < conditions.length; i++) {
                const condition = conditions[i];
                if (w.keep && i > 0) this.keepState(condition, w, cur);
                if (child === condition) return cur;
                const b = this.branch(w, condition, cur);
                if (child === container.thens[i]) return b.t;
                cur = b.f;
            }
            return cur;
        }
        if (ast.isBinaryExpression(container) && child === container.right) {
            if (container.op === '&&') return this.branch(w, container.left, s).t;
            if (container.op === '||') return this.branch(w, container.left, s).f;
            const left = this.expr(w, container.left, s);
            if (container.op === '??' && this.matches(container.left, w.target)) {
                return left && { t: this.typeFactory.createNullType(), v: left.v };
            }
            return left;
        }
        if ((ast.isFunctionCall(container) || ast.isIndexAccess(container)) && child !== container.expr) {
            const parts = this.partsOf(container, container.expr);
            const kept = this.nearestKept(w, parts, child);
            if (kept) return this.runParts(w, parts, kept.at, child, kept.s);
            let r = this.expr(w, container.expr, s);
            const receiver = this.optionalReceiver(container);
            if (receiver && this.matches(receiver, w.target)) r = this.nonNull(r);
            return this.runParts(w, parts, 0, child, r);
        }
        if (ast.isSelectExpression(container) || ast.isSelectStatement(container)) return this.selectHeaders(w, container, s);
        if (ast.isLambdaExpression(container) || ast.isDoExpression(container) || ast.isSelectRecvCase(container) ||
            ast.isSelectSendCase(container) || ast.isSelectDefaultCase(container)) {
            return s;
        }
        // Anything else: the parts evaluated before `child`, in order.
        const parts = this.partsOf(container);
        const kept = this.nearestKept(w, parts, child);
        return kept ? this.runParts(w, parts, kept.at, child, kept.s) : this.runParts(w, parts, 0, child, s);
    }

    /** The parts of a node in order, without `left` (a call's callee); kept, as a node's parts do not change. */
    private partsOf(container: AstNode, left?: AstNode): AstNode[] {
        let parts = this.parts.get(container);
        if (!parts) {
            parts = AstUtils.streamContents(container).filter(c => c !== left).toArray();
            this.parts.set(container, parts);
        }
        return parts;
    }

    /** The nearest part at or before `child` whose entry state an earlier query kept. */
    private nearestKept(w: Walk, parts: AstNode[], child: AstNode): { at: number, s: State } | undefined {
        if (!w.keep) return undefined;
        for (let j = parts.indexOf(child); j > 0; j--) {
            const k = this.keptState(parts[j], w.key, w.target.declared);
            if (k) return { at: j, s: k.s };
        }
        return undefined;
    }

    /**
     * The state entering `child`: the parts from `from` on run in order until `child`. The state
     * entering each part is kept, as a block keeps the state entering each statement, so the
     * reads of one name in the n elements of an array cost n, not n².
     */
    private runParts(w: Walk, parts: AstNode[], from: number, child: AstNode, s: State): State {
        for (let i = from; i < parts.length && parts[i] !== child; i++) {
            s = this.expr(w, parts[i], s);
            if (w.keep && s && i + 1 < parts.length) this.keepState(parts[i + 1], w, s);
        }
        return s;
    }

    private isLoop(node: AstNode): node is ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement |
        ast.ForEachIterator | ast.ForRangeIterator | ast.ForEachTupleIterator {
        return ast.isWhileStatement(node) || ast.isDoWhileStatement(node) || ast.isForStatement(node) ||
            ast.isForEachIterator(node) || ast.isForRangeIterator(node) || ast.isForEachTupleIterator(node);
    }

    private enterLoop(w: Walk, loop: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement |
        ast.ForEachIterator | ast.ForRangeIterator | ast.ForEachTupleIterator, child: AstNode, s: State): State {
        if (ast.isForStatement(loop) && child === loop.init) return s;
        if ((ast.isForEachIterator(loop) || ast.isForEachTupleIterator(loop)) && child === loop.collection) return s;
        if (ast.isForRangeIterator(loop) && child !== loop.body) return s;
        const head = this.loopHead(w, loop, this.loopEntry(w, loop, s));
        if (child === loop.body) return this.bodyEntry(w, loop, head);
        return head;
    }

    /** A narrowing query (or a loop fixpoint) is being answered. */
    get inQuery(): boolean {
        return this.inProgress.size > 0;
    }

    // ------------------------------------------------------------------ statements

    private stmt(w: Walk, st: AstNode, s: State): State {
        if (!s) return s;
        if (!ast.isReturnStatement(st) && !ast.isBreakStatement(st) && !ast.isContinueStatement(st) &&
            !this.touches(st, w.target) && !this.jumpsOut(st)) {
            return this.stops(st) ? undefined : s;
        }
        if (ast.isExpressionStatement(st)) return this.expr(w, st.expr, s);
        if (ast.isVariableDeclarationStatement(st)) {
            for (const v of st.declarations?.variables ?? []) s = this.declare(w, v, s);
            return s;
        }
        if (ast.isBlockStatement(st)) {
            for (const inner of st.statements) {
                s = this.stmt(w, inner, s);
                if (!s) return s;
            }
            return s;
        }
        if (ast.isReturnStatement(st)) {
            s = this.expr(w, st.expr, s);
            if (w.dos.length > 0) w.dos[w.dos.length - 1].push(s);
            return undefined;
        }
        if (ast.isBreakStatement(st)) {
            w.loops[w.loops.length - 1]?.breaks.push(s);
            return undefined;
        }
        if (ast.isContinueStatement(st)) {
            w.loops[w.loops.length - 1]?.continues.push(s);
            return undefined;
        }
        if (ast.isIfStatement(st)) {
            const outs: State[] = [];
            const b = this.branch(w, st.condition, s);
            outs.push(this.stmt(w, st.body, b.t));
            this.elsePart(w, st, b.f, outs);
            return this.joinAll(w, st, outs);
        }
        if (this.isLoop(st)) return this.loop(w, st, s);
        if (ast.isMatchStatement(st)) return this.match(w, st, s);
        if (ast.isSelectStatement(st)) {
            const offered = this.selectHeaders(w, st, s);
            return this.joinAll(w, st, st.cases.map(c => this.stmt(w, c.bodyBlock!, offered)));
        }
        if (ast.isFunctionDeclarationStatement(st)) return s;
        return this.expr(w, st, s);
    }

    /** The else part of an `if`: `else if` chains in either nesting, then `else`. */
    private elsePart(w: Walk, st: ast.IfStatement, f: State, outs: State[]): void {
        for (const ei of st.elseIf) {
            const b = this.branch(w, ei.condition, f);
            outs.push(this.stmt(w, ei.body, b.t));
            f = b.f;
            if (ei.elseIf.length > 0 || ei.elseBody) {
                this.elsePart(w, ei, f, outs);
                return;
            }
        }
        outs.push(st.elseBody ? this.stmt(w, st.elseBody, f) : f);
    }

    private declare(w: Walk, v: ast.VariableDeclaration, s: State): State {
        const init = (v as { initializer?: ast.Expression }).initializer;
        s = this.expr(w, init, s);
        if (!s) return s;
        if (v === w.target.root) {
            const t = ast.isVariableDeclSingle(v) && init && w.target.names.length === 0
                ? this.assignedType(init, w.target.declared) : w.target.declared;
            return { t, v: `k${this.id(v)}` };
        }
        const elements = (v as { elements?: AstNode[] }).elements;
        if (elements?.includes(w.target.root)) return { t: w.target.declared, v: `k${this.id(v)}` };
        return s;
    }

    // ------------------------------------------------------------------ loops

    private loop(w: Walk, st: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement |
        ast.ForEachIterator | ast.ForRangeIterator | ast.ForEachTupleIterator, s: State): State {
        const entry = this.loopEntry(w, st, s);
        if (!entry) return entry;
        const head = this.loopHead(w, st, entry);
        const run = this.runBody(w, st, head);
        const exits: State[] = [...run.breaks];
        if (ast.isWhileStatement(st) || ast.isForStatement(st)) {
            const condition = st.condition;
            if (condition && !ast.isTrueBooleanLiteral(condition)) {
                exits.push(this.branch(w, condition, head).f);
            }
        } else if (ast.isDoWhileStatement(st)) {
            const back = this.joinAll(w, st, [run.end, ...run.continues]);
            if (!ast.isTrueBooleanLiteral(st.condition)) {
                exits.push(this.branch(w, st.condition, back).f);
            }
        } else {
            exits.push(head);
        }
        return this.joinAll(w, st, exits);
    }

    private loopEntry(w: Walk, st: AstNode, s: State): State {
        if (ast.isForStatement(st) && st.init) return this.stmt(w, st.init, s);
        if (ast.isForEachIterator(st) || ast.isForEachTupleIterator(st)) {
            s = this.expr(w, st.collection, s);
            return w.target.names.length > 0 && this.siteAnswer(() => this.fieldWrites.iteratesObject(st.collection), true) ? this.killPath(w, st, s) : s;
        }
        if (ast.isForRangeIterator(st)) return this.expr(w, st.step, this.expr(w, st.end, this.expr(w, st.start, s)));
        return s;
    }

    private bodyEntry(w: Walk, st: AstNode, head: State): State {
        if ((ast.isWhileStatement(st) || ast.isForStatement(st)) && st.condition) {
            return this.branch(w, st.condition, head).t;
        }
        return head;
    }

    private runBody(w: Walk, st: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement |
        ast.ForEachIterator | ast.ForRangeIterator | ast.ForEachTupleIterator, head: State): LoopFrame & { end: State } {
        const frame: LoopFrame = { loop: st, breaks: [], continues: [] };
        w.loops.push(frame);
        try {
            const end = this.stmt(w, st.body, this.bodyEntry(w, st, head));
            return { ...frame, end };
        } finally {
            w.loops.pop();
        }
    }

    /**
     * The state at a loop's header: its entry joined with every back edge, repeated until it
     * no longer changes. A loop that never assigns the target keeps its entry state.
     */
    private loopHead(w: Walk, st: ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement |
        ast.ForEachIterator | ast.ForRangeIterator | ast.ForEachTupleIterator, entry: State): State {
        if (!entry || !this.loopChanges(w, st)) return entry;
        const unknown: FlowState = { t: w.target.declared, v: `j${this.id(st)}` };
        const key = `l${this.id(st)}:${w.key}`;
        if (this.inProgress.has(key)) {
            this.typeProvider.noteCycleCut();
            return unknown;
        }
        this.inProgress.add(key);
        try {
            let head: State = entry;
            for (let i = 0; i < 4; i++) {
                const run = this.runBody(w, st, head);
                let back = this.joinAll(w, st, [run.end, ...run.continues]);
                if (ast.isForStatement(st)) back = this.expr(w, st.update, back);
                if (ast.isDoWhileStatement(st)) back = this.branch(w, st.condition, back).t;
                const next = this.join(w, st, entry, back);
                if (this.sameState(next, head)) return head;
                head = next;
            }
            return unknown;
        } finally {
            this.inProgress.delete(key);
            if (this.inProgress.size === 0) this.typeProvider.narrowingQueriesEnded();
        }
    }

    /** Whether the loop may assign the target. */
    private loopChanges(w: Walk, loop: AstNode): boolean {
        if (!this.touches(loop, w.target)) return false;
        if (w.target.names.length > 0) return true;
        const key = `${this.id(loop)}:${w.key}`;
        let changes = this.loopAssigns.get(key);
        if (changes === undefined) {
            changes = false;
            for (const n of this.ownNodes(loop)) {
                if (this.assignedTargets(n).some(t => this.matches(t, w.target)) || n === w.target.root) {
                    changes = true;
                    break;
                }
            }
            this.loopAssigns.set(key, changes);
        }
        return changes;
    }

    // ------------------------------------------------------------------ match

    private match(w: Walk, st: ast.MatchStatement | ast.MatchExpression, s: State): State {
        const subject = this.expr(w, st.target, s);
        const outs: State[] = [];
        let rest = subject;
        for (const c of st.cases) {
            const entry = this.armEntry(w, st, c, rest);
            const guarded = c.guard ? this.branch(w, c.guard, entry).t : entry;
            outs.push(ast.isMatchCaseStatement(c) ? this.stmt(w, c.body, guarded) : this.expr(w, c.body, guarded));
            rest = this.excludeArm(w, st, c, rest);
        }
        if (ast.isMatchExpression(st)) {
            if (st.defaultExpr) outs.push(this.expr(w, st.defaultExpr, rest));
        } else if (!this.isExhaustive(st)) {
            outs.push(rest);
        }
        return this.joinAll(w, st, outs);
    }

    /** The state entering an arm: what earlier arms left, refined by the arm's pattern. */
    private armEntry(w: Walk, st: ast.MatchStatement | ast.MatchExpression,
        arm: ast.MatchCaseStatement | ast.MatchCaseExpression, rest: State): State {
        if (!rest || arm.morePatterns.length > 0) return rest;
        const t = this.narrowFromMatchPattern(st.target, arm.pattern, w.target, rest.t);
        return t ? { t, v: rest.v } : rest;
    }

    /** What earlier arms leave for `arm` (3.5.2: a failed pattern passes on what it could not match). */
    private restBefore(w: Walk, st: ast.MatchStatement | ast.MatchExpression,
        arm: AstNode | undefined, subject: State): State {
        let rest = subject;
        for (const c of st.cases) {
            if (c === arm) break;
            rest = this.excludeArm(w, st, c, rest);
        }
        return rest;
    }

    /**
     * The subject after an arm failed: an unguarded `null` pattern removes null; an unguarded
     * type or constructor pattern whose payload is not restricted removes that type.
     */
    private excludeArm(w: Walk, st: ast.MatchStatement | ast.MatchExpression,
        arm: ast.MatchCaseStatement | ast.MatchCaseExpression, s: State): State {
        if (!s || arm.guard || !this.matches(st.target, w.target)) return s;
        let t = s.t;
        for (const p of [arm.pattern, ...arm.morePatterns]) {
            if (ast.isNullLiteral(p)) {
                t = this.withoutNull(t);
            } else if (ast.isTypeInstancePattern(p) && p.params.every(q => ast.isWildCardPattern(q) ||
                (ast.isVariablePattern(q) && !this.typeProvider.isTypePattern(q)))) {
                const excluded = this.typeProvider.getType(p.type);
                if (!isErrorType(excluded)) t = this.excludeFromType(t, excluded);
            } else if (ast.isVariablePattern(p) && this.typeProvider.isTypePattern(p)) {
                const excluded = this.typeProvider.getType(p);
                if (!isErrorType(excluded)) t = this.excludeFromType(t, excluded);
            }
        }
        return t === s.t ? s : { t, v: s.v };
    }

    private isExhaustive(st: ast.MatchStatement): boolean {
        return this.siteAnswer(() => matchCovers(st, { typeProvider: this.typeProvider, typeUtils: this.typeUtils }), false);
    }

    // ------------------------------------------------------------------ expressions

    /** The state after evaluating `e` (its own effects; its value is not tested). */
    private expr(w: Walk, e: AstNode | undefined, s: State): State {
        if (!s || !e) return s;
        if (ast.isLambdaExpression(e) || ast.isFunctionDeclaration(e) || ast.isDataType(e)) return s;
        if (!this.touches(e, w.target)) {
            return ast.isThrowExpression(e) || (ast.isFunctionCall(e) && this.neverReturns(e)) || this.isExit(e) ? undefined : s;
        }
        if (ast.isBinaryExpression(e)) {
            if (e.op === '&&' || e.op === '||') {
                const b = this.branch(w, e, s);
                return this.join(w, e, b.t, b.f);
            }
            if (e.op === '??') {
                const left = this.expr(w, e.left, s);
                const isTarget = this.matches(e.left, w.target);
                if (!left || !this.mayBeNull(e.left)) return left;
                const onNull: FlowState = isTarget ? { t: this.typeFactory.createNullType(), v: left.v } : left;
                const right = this.expr(w, e.right, onNull);
                if (ast.isNullLiteralExpression(e.left)) return right;
                return this.join(w, e, isTarget ? this.nonNull(left) : left, right);
            }
            if (ASSIGNMENT_OPS.has(e.op)) {
                const targets = ast.isTupleExpression(e.left) ? e.left.expressions : [e.left];
                for (const t of targets) s = this.targetParts(w, t, s);
                s = this.expr(w, e.right, s);
                if (!s) return s;
                const before = s;
                for (const t of targets) {
                    const covered = this.prefixLength(t, w.target);
                    if (covered === w.target.names.length) {
                        const value = ast.isTupleExpression(e.left) ? w.target.declared
                            : e.op === '=' ? this.assignedType(e.right, w.target.declared)
                            : this.compoundType(e, before.t, w.target.declared);
                        s = { t: value, v: `k${this.id(e)}` };
                    } else if (covered >= 0 || this.writesAlias(w, t)) {
                        s = this.killed(w, e);
                    }
                }
                return e.op === '=' ? s : this.killPathBy(w, e, s);
            }
            return this.killPathBy(w, e, this.expr(w, e.right, this.expr(w, e.left, s)));
        }
        if (ast.isPostfixOp(e) || (ast.isUnaryExpression(e) && (e.op === '++' || e.op === '--'))) {
            s = this.expr(w, e.expr, s);
            if (!s) return s;
            const target = e.expr as ast.Expression;
            const covered = this.prefixLength(target, w.target);
            if (covered === w.target.names.length) return { t: this.steppedType(s.t, w.target.declared), v: `k${this.id(e)}` };
            if (covered >= 0 || this.writesAlias(w, target)) return this.killed(w, e);
            return this.killPathBy(w, e, s);
        }
        if (ast.isUnaryExpression(e)) return this.killPathBy(w, e, this.expr(w, e.expr, s));
        if (ast.isNewExpression(e) || ast.isYieldExpression(e) || ast.isWhenExpression(e) || ast.isSpawnExpression(e) ||
            ast.isChannelBuilderExpression(e)) {
            for (const c of AstUtils.streamContents(e)) s = this.expr(w, c, s);
            return this.killPath(w, e, s);
        }
        if (ast.isSelectExpression(e)) {
            const offered = this.selectHeaders(w, e, s);
            const outs: State[] = e.cases.map(c => this.expr(w, c.body, offered));
            outs.push(...e.defaults.map(d => this.expr(w, d, offered)));
            return this.joinAll(w, e, outs);
        }
        if (ast.isThrowExpression(e)) {
            this.expr(w, e.expr, s);
            return undefined;
        }
        if (ast.isConditionalExpression(e)) {
            const outs: State[] = [];
            let cur: State = s;
            for (let i = 0; i < e.conditions.length; i++) {
                const b = this.branch(w, e.conditions[i], cur);
                outs.push(this.expr(w, e.thens[i], b.t));
                cur = b.f;
            }
            outs.push(e.elseExpr ? this.expr(w, e.elseExpr, cur) : cur);
            return this.joinAll(w, e, outs);
        }
        if (ast.isMatchExpression(e)) return this.match(w, e, s);
        if (ast.isDoExpression(e)) {
            const exits: State[] = [];
            w.dos.push(exits);
            try {
                const end = this.stmt(w, e.body, s);
                return this.joinAll(w, e, [end, ...exits]);
            } finally {
                w.dos.pop();
            }
        }
        if (ast.isFunctionCall(e) || ast.isIndexAccess(e)) {
            const callee = this.expr(w, e.expr, s);
            const receiver = this.optionalReceiver(e);
            let r = receiver && this.matches(receiver, w.target) ? this.nonNull(callee) : callee;
            for (const c of AstUtils.streamContents(e)) {
                if (c !== e.expr) r = this.expr(w, c, r);
            }
            if (ast.isFunctionCall(e) && r && this.neverReturns(e)) r = undefined;
            r = this.killPathBy(w, e, r);
            if (!receiver) return r;
            return this.join(w, e, callee, r);
        }
        if (ast.isVariableDeclaration(e)) return this.declare(w, e, s);
        for (const c of AstUtils.streamContents(e)) s = this.expr(w, c, s);
        return this.isExit(e) ? undefined : this.killPathBy(w, e, s);
    }

    /**
     * Every offer of a `select` is evaluated before any body runs; a `select` without a
     * default waits, and waiting ends path facts (2.9.27, 3.5.4).
     */
    private selectHeaders(w: Walk, st: ast.SelectStatement | ast.SelectExpression, s: State): State {
        for (const c of st.cases) {
            if (ast.isSelectRecvCase(c)) s = this.expr(w, c.channel, s);
            else if (ast.isSelectSendCase(c)) s = this.expr(w, c.value, this.expr(w, c.channel, s));
        }
        const waits = ast.isSelectStatement(st) ? !st.cases.some(ast.isSelectDefaultCase) : st.defaults.length === 0;
        return waits ? this.killPath(w, st, s) : s;
    }

    /** The state of a path after something that may have changed it: nothing more than declared. */
    private killed(w: Walk, at: AstNode): FlowState {
        return { t: w.target.declared, v: `k${this.id(at)}` };
    }

    /** A path fact ends at `at` (unseen code, suspension, `new`); a binding's does not. */
    private killPath(w: Walk, at: AstNode, s: State): State {
        return s && w.target.names.length > 0 ? this.killed(w, at) : s;
    }

    /** A path fact ends when the code `site` runs may write one of the path's fields. */
    private killPathBy(w: Walk, site: AstNode, s: State): State {
        if (!s || w.target.names.length === 0 || !this.fieldWrites.runsCode(site)) return s;
        const ends = this.siteAnswer(() => {
            const summary = this.fieldWrites.ofSite(site);
            return summary.havoc || summary.writes.some(f => this.mayWriteLink(w, f.name, f.holder));
        }, true);
        return ends ? this.killed(w, site) : s;
    }

    /** `r.f = …` where `f` is a field of the path and `r` may be the object holding it. */
    private writesAlias(w: Walk, written: ast.Expression): boolean {
        if (w.target.names.length === 0 || !ast.isMemberAccess(written)) return false;
        // Only a field of the path's names can end it; a field being linked is read by name alone.
        const name = written.element?.$refText ?? '';
        if (!w.target.names.includes(name)) return false;
        if (this.isResolving(written.element)) {
            this.typeProvider.noteCycleCut();
            return true;
        }
        const element = written.element?.ref;
        if ((ast.isClassAttributeDecl(element) || ast.isImplementationAttributeDecl(element)) && element.isStatic) return false;
        return this.siteAnswer(() => this.mayWriteLink(w, name, this.fieldWrites.holderOf(written.expr)), true);
    }

    /**
     * A question the walk asks about code it passes (what a site may write, whether a match
     * covers its subject), answered with the types known without waiting for one being
     * computed (`PendingType`); `unknown` when it cannot be answered, as the compiler answers
     * for code not typed yet: a path fact ends, a match is not covered.
     */
    private siteAnswer(question: () => boolean, unknown: boolean): boolean {
        try {
            return this.typeProvider.whilePending(question);
        } catch {
            this.typeProvider.noteCycleCut();
            return unknown;
        }
    }

    private mayWriteLink(w: Walk, name: string, holder: TypeDescription): boolean {
        return w.target.names.some((n, i) => n === name && this.mayAlias(holder, w.target.holder(i)));
    }

    /**
     * Whether two holder types can be one object: the same class; structs one of whose
     * field names are within the other's; anything involving an interface, an
     * implementation or a type parameter. Two different classes cannot.
     */
    private mayAlias(a: TypeDescription, b: TypeDescription): boolean {
        const x = this.fieldWrites.strip(a);
        const y = this.fieldWrites.strip(b);
        if (isErrorType(x) || isErrorType(y) || isGenericType(x) || isGenericType(y) || isInterfaceType(x) || isInterfaceType(y) ||
            isImplementationType(x) || isImplementationType(y) || x.kind === TypeKind.Self || y.kind === TypeKind.Self) return true;
        if (isClassType(x) && isClassType(y)) return x.node === y.node;
        if (isStructType(x) && isStructType(y)) {
            if (x.node && x.node === y.node) return true;
            const fx = new Set(x.fields.map(f => f.name));
            const fy = new Set(y.fields.map(f => f.name));
            return [...fx].every(n => fy.has(n)) || [...fy].every(n => fx.has(n));
        }
        if (isClassType(x) || isClassType(y) || isStructType(x) || isStructType(y) || isArrayType(x) || isArrayType(y) ||
            isStringType(x) || isStringType(y)) return false;
        try {
            return this.typeUtils.areTypesEqual(x, y).success;
        } catch (error) {
            rethrowPending(error);
            return true;
        }
    }

    /** The parts of an assignment target evaluated before the value: `a` and `i` in `a[i] = v`. */
    private targetParts(w: Walk, target: ast.Expression, s: State): State {
        if (ast.isMemberAccess(target)) return this.expr(w, target.expr, s);
        if (ast.isIndexAccess(target)) {
            s = this.expr(w, target.expr, s);
            for (const i of target.indexes) s = this.expr(w, i, s);
            return s;
        }
        return s;
    }

    /** `r` in `r?.m(…)`, `r?.f[…]`, `f?(…)`: the value whose absence skips the rest of the chain. */
    private optionalReceiver(e: ast.FunctionCall | ast.IndexAccess): ast.Expression | undefined {
        if (ast.isFunctionCall(e) && e.isNullable) return e.expr;
        let cur: ast.Expression = e.expr;
        for (;;) {
            if (ast.isMemberAccess(cur)) {
                if (cur.isNullable) return cur.expr;
                cur = cur.expr;
            } else if (ast.isFunctionCall(cur)) {
                if (cur.isNullable) return cur.expr;
                cur = cur.expr;
            } else if (ast.isIndexAccess(cur) || ast.isDenullExpression(cur)) {
                cur = cur.expr;
            } else {
                return undefined;
            }
        }
    }

    /** `process.exit(code)`, which never returns (3.1.23). */
    private isExit(e: AstNode): boolean {
        return ast.isProcessStaticCall(e) && e.member === 'exit';
    }

    /** A call to a function declared to return `never`. */
    private neverReturns(call: ast.FunctionCall): boolean {
        if (!ast.isQualifiedReference(call.expr)) return false;
        const fn = this.peek(call.expr);
        if (!ast.isFunctionDeclaration(fn)) return false;
        const result = fn.header?.returnType;
        return !!result && ast.isPrimitiveType(result) && result.neverType === 'never';
    }

    /** Whether the left operand of `??` may be null, so that its right operand may run. */
    private mayBeNull(e: ast.Expression): boolean {
        if (ast.isNullLiteralExpression(e)) return true;
        if (ast.isLiteralExpression(e) || ast.isNewExpression(e) || ast.isArrayConstructionExpression(e) ||
            ast.isLambdaExpression(e) || ast.isAnonymousStructConstructionExpression(e) ||
            ast.isNamedStructConstructionExpression(e)) return false;
        try {
            return this.valueMayBeNull(this.typeProvider.getType(e));
        } catch (error) {
            rethrowPending(error);
            return true;
        }
    }

    // ------------------------------------------------------------------ states

    /**
     * The states after a condition is evaluated, on its true and its false outcome. `b` in
     * `a && b` runs on `a`'s true path, so its effects come after `a`'s facts (3.5.1).
     */
    private branch(w: Walk, condition: ast.Expression, s: State): { t: State; f: State } {
        if (!s) return { t: s, f: s };
        if (ast.isBinaryExpression(condition) && (condition.op === '&&' || condition.op === '||')) {
            const a = this.branch(w, condition.left, s);
            if (condition.op === '&&') {
                const b = this.branch(w, condition.right, a.t);
                return { t: b.t, f: this.join(w, condition, a.f, b.f) };
            }
            const b = this.branch(w, condition.right, a.f);
            return { t: this.join(w, condition, a.t, b.t), f: b.f };
        }
        if (ast.isUnaryExpression(condition) && condition.op === '!') {
            const inner = this.branch(w, condition.expr as ast.Expression, s);
            // An operand that tells nothing about a binding needs no look at its operator:
            // typing the operand here may need the binding itself (a cycle).
            if ((inner.t === inner.f && w.target.names.length === 0) || !this.isCustomNot(condition)) return { t: inner.f, f: inner.t };
        }
        const after = this.expr(w, condition, s);
        // A literal condition takes one side only (3.5.3)
        if (ast.isTrueBooleanLiteral(condition)) return { t: after, f: undefined };
        if (ast.isFalseBooleanLiteral(condition)) return { t: undefined, f: after };
        return { t: this.cond(w, condition, true, after), f: this.cond(w, condition, false, after) };
    }

    /** A `!` that calls an operator method: its operand's facts are not exchanged (3.5.1). */
    private isCustomNot(node: ast.UnaryExpression): boolean {
        // `!s.isEmpty()` while `isEmpty` is being linked: typing the operand would be a cycle
        if (beingLinked(node.expr as ast.Expression)) return false;
        try {
            const type = this.fieldWrites.strip(this.typeProvider.getType(node.expr as ast.Expression));
            return isClassType(type) || isInterfaceType(type);
        } catch (error) {
            rethrowPending(error);
            return false;
        }
    }

    private cond(w: Walk, condition: ast.Expression, branch: boolean, s: State): State {
        if (!s) return s;
        const t = this.extractFactFromCondition(w, condition, s.t, branch, { v: s.v, depth: 0 });
        return t && t !== s.t ? { t, v: s.v } : s;
    }

    private nonNull(s: State): State {
        if (!s) return s;
        const t = this.withoutNull(s.t);
        return t === s.t ? s : { t, v: s.v };
    }

    private join(w: Walk, at: AstNode, a: State, b: State): State {
        if (!a) return b;
        if (!b) return a;
        return { t: this.joinTypes(a.t, b.t, w.target.declared), v: a.v === b.v ? a.v : `j${this.id(at)}` };
    }

    private joinAll(w: Walk, at: AstNode, states: State[]): State {
        let r: State = undefined;
        for (const s of states) r = this.join(w, at, r, s);
        return r;
    }

    private joinTypes(a: TypeDescription, b: TypeDescription, declared: TypeDescription): TypeDescription {
        if (a === b) return a;
        try {
            if (this.typeUtils.areTypesEqual(a, b).success) return a;
            if (this.typeUtils.isAssignable(a, b).success) return b;
            if (this.typeUtils.isAssignable(b, a).success) return a;
        } catch (error) {
            rethrowPending(error);
            return declared;
        }
        return declared;
    }

    private sameState(a: State, b: State): boolean {
        if (!a || !b) return a === b;
        if (a.v !== b.v) return false;
        if (a.t === b.t) return true;
        try {
            return this.typeUtils.areTypesEqual(a.t, b.t).success;
        } catch (error) {
            rethrowPending(error);
            return false;
        }
    }

    /**
     * What an assignment of `value` leaves known about a target declared `declared` (3.5.4):
     * a value that cannot be null gives the declared type without null; anything else gives
     * the declared type.
     */
    private assignedType(value: ast.Expression, declared: TypeDescription): TypeDescription {
        const stripped = this.withoutNull(declared);
        if (stripped === declared) return declared;
        let t: TypeDescription;
        try {
            t = this.possibleType(value);
        } catch (error) {
            rethrowPending(error);
            return declared;
        }
        return this.valueMayBeNull(t) ? declared : stripped;
    }

    /**
     * The possible type of a value. An assignment's value is the stored value: it has the
     * target's declared type, and what is known about it is what the assignment itself
     * leaves known about its target (2.9.24, 3.5.4).
     */
    private possibleType(value: ast.Expression): TypeDescription {
        // A `do` holds what its `return`s give, whatever its context gives it (3.5.4).
        if (ast.isDoExpression(value)) {
            const results = this.typeProvider.doReturnValues(value).map(r => this.possibleType(r));
            if (results.length > 0 && results.every(t => !this.valueMayBeNull(t))) return results[0];
        }
        const type = this.typeProvider.getType(value);
        if (!ast.isBinaryExpression(value) || !ASSIGNMENT_OPS.has(value.op) || ast.isTupleExpression(value.left)) return type;
        if (value.op === '=') return this.assignedType(value.right, type);
        return this.compoundType(value, this.typeProvider.getType(value.left), type);
    }

    /**
     * `x op= y` is `x = x op y` (2.9.19): its value is the operator's result, which is not
     * null when `x` was not; a nullable `x` is refused by the operator itself.
     */
    private steppedType(current: TypeDescription, declared: TypeDescription): TypeDescription {
        return this.valueMayBeNull(current) ? declared : this.withoutNull(declared);
    }

    /** `x op= y` with an operator method whose result is nullable stores a value that may be null (3.5.4). */
    private compoundType(e: ast.BinaryExpression, current: TypeDescription, declared: TypeDescription): TypeDescription {
        const stepped = this.steppedType(current, declared);
        if (stepped === declared) return declared;
        try {
            const result = this.typeProvider.resolveOperatorResultType(e.op.slice(0, -1), current, this.typeProvider.getType(e.right), e);
            if (!result || isErrorType(result)) return stepped;
            const stored = this.typeFactory.qualifierBase(this.typeUtils.resolveDeepIfReference(result));
            return isNullableType(stored) || stored.kind === TypeKind.Null ? declared : stepped;
        } catch (error) {
            rethrowPending(error);
            return stepped;
        }
    }

    private valueMayBeNull(type: TypeDescription): boolean {
        const t = this.typeFactory.qualifierBase(type);
        if (isErrorType(t) || isNeverType(t)) return true;
        if (isConstType(t)) return this.valueMayBeNull(t.baseType);
        if (isNullableType(t) || isGenericType(t) || isUnionType(t)) return true;
        return t.kind === TypeKind.Null || t.kind === TypeKind.Any || t.kind === TypeKind.Unset;
    }

    /** `T` for a nullable `T?` (through aliases and const), the type itself otherwise. */
    private withoutNull(type: TypeDescription): TypeDescription {
        if (isNullableType(type)) return type.baseType;
        const resolved = this.typeUtils.resolveDeepIfReference(type);
        if (isNullableType(resolved)) return resolved.baseType;
        if (isConstType(resolved)) {
            const inner = this.withoutNull(resolved.baseType);
            return inner === resolved.baseType ? type : this.typeFactory.createConstType(inner);
        }
        return type;
    }

    // ------------------------------------------------------------------ targets

    /** Whether `expr` denotes the target. Names are compared before any reference is resolved. */
    private matches(expr: ast.Expression | undefined, target: FlowTarget): boolean {
        return !!expr && this.prefixLength(expr, target) === target.names.length;
    }

    /**
     * How many of the target's field names `expr` names when it is the target or one of its
     * prefixes (the root alone is 0); -1 when it is neither.
     */
    private prefixLength(expr: ast.Expression, target: FlowTarget): number {
        const names: string[] = [];
        let cur: ast.Expression = expr;
        while (ast.isMemberAccess(cur)) {
            if (cur.isNullable) return -1;
            names.unshift(cur.element?.$refText ?? '');
            cur = cur.expr;
        }
        if (names.length > target.names.length) return -1;
        for (let i = 0; i < names.length; i++) if (names[i] !== target.names[i]) return -1;
        if (ast.isThisExpression(cur)) return target.rootName === 'this' && this.thisOwner(cur) === target.root ? names.length : -1;
        if (!ast.isQualifiedReference(cur) || cur.reference?.$refText !== target.rootName) return -1;
        return cur.reference.ref === target.root ? names.length : -1;
    }

    /** `x`, `this.f`, `o.a.b`: the text a stable reference is known by, before resolution. */
    private pathText(expr: ast.Expression): string | undefined {
        const names: string[] = [];
        let cur: ast.Expression = expr;
        while (ast.isMemberAccess(cur)) {
            if (cur.isNullable) return undefined;
            names.unshift(cur.element?.$refText ?? '');
            cur = cur.expr;
        }
        const root = ast.isThisExpression(cur) ? 'this' : ast.isQualifiedReference(cur) ? cur.reference?.$refText : undefined;
        return root === undefined ? undefined : [root, ...names].join('.');
    }

    private keyText(target: FlowTarget): string {
        return [target.rootName, ...target.names].join('.');
    }

    /** The expressions an assignment, compound assignment or step writes. */
    private assignedTargets(n: AstNode): ast.Expression[] {
        if (ast.isBinaryExpression(n) && ASSIGNMENT_OPS.has(n.op)) {
            return ast.isTupleExpression(n.left) ? n.left.expressions : [n.left];
        }
        if (ast.isPostfixOp(n) || (ast.isUnaryExpression(n) && (n.op === '++' || n.op === '--'))) {
            return [n.expr as ast.Expression];
        }
        return [];
    }

    /**
     * Whether the body can change or test the target at all. A name never used in a test,
     * a coalescing, an optional access, a match or an assignment keeps its declaration's value.
     */
    private isRelevant(boundary: AstNode, target: FlowTarget): boolean {
        return this.mentions(boundary, this.keyText(target));
    }

    /**
     * Whether `node` may change what is known about the target: it tests, assigns or declares
     * its name; for a field path also anything that may write a field or run code.
     */
    private touches(node: AstNode, target: FlowTarget): boolean {
        if (target.names.length === 0) return this.mentions(node, target.rootName);
        return this.mentions(node, this.keyText(target)) || this.mentions(node, target.rootName) || this.hasEffects(node);
    }

    /** Whether a node below `node` tests, assigns or declares `text`, nested functions included. */
    private mentions(node: AstNode, text: string): boolean {
        const span = this.spanOf(node);
        const at = span.names.get(text);
        if (!at) return false;
        let lo = 0;
        let hi = at.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (at[mid] <= span.pre) lo = mid + 1;
            else hi = mid;
        }
        return lo < at.length && at[lo] <= span.post;
    }

    /** The node's span; the first request in a document numbers all of its nodes once. */
    private spanOf(node: AstNode): Span {
        const known = this.spans.get(node);
        if (known) return known;
        let root = node;
        while (root.$container) root = root.$container;
        const names = new Map<string, number[]>();
        const order: AstNode[] = [];
        const parents: number[] = [];
        const pending: [AstNode, number][] = [[root, -1]];
        while (pending.length > 0) {
            const [n, parent] = pending.pop()!;
            const text = this.flowName(n);
            if (text !== undefined) {
                let at = names.get(text);
                if (!at) names.set(text, at = []);
                at.push(order.length);
            }
            const self = order.length;
            order.push(n);
            parents.push(parent);
            const children = [...AstUtils.streamContents(n)];
            for (let i = children.length - 1; i >= 0; i--) pending.push([children[i], self]);
        }
        const posts = order.map((_, i) => i);
        for (let i = order.length - 1; i > 0; i--) {
            if (posts[i] > posts[parents[i]]) posts[parents[i]] = posts[i];
        }
        order.forEach((n, i) => this.spans.set(n, { pre: i, post: posts[i], names }));
        return this.spans.get(node)!;
    }

    /** The name a node tests, assigns or declares, if any. */
    private flowName(n: AstNode): string | undefined {
        if ((ast.isQualifiedReference(n) || ast.isMemberAccess(n)) && this.inFlowPosition(n)) return this.pathText(n);
        if (ast.isVariableDeclaration(n) || ast.isDestructuringElement(n)) return (n as { name?: string }).name || undefined;
        return undefined;
    }

    /** Whether `node` may write a field or run code, lambdas and nested functions left out. */
    private hasEffects(node: AstNode): boolean {
        let found = this.effects.get(node);
        if (found !== undefined) return found;
        found = false;
        for (const n of this.ownNodes(node)) {
            if (ast.isFunctionCall(n) || ast.isNewExpression(n) || ast.isYieldExpression(n) || ast.isWhenExpression(n) ||
                ast.isSpawnExpression(n) || ast.isChannelBuilderExpression(n) || ast.isSelectExpression(n) || ast.isSelectStatement(n) ||
                ast.isForEachIterator(n) || ast.isForEachTupleIterator(n) || ast.isPostfixOp(n) || ast.isIndexAccess(n) ||
                ast.isIndexSet(n) || ast.isReverseIndexAccess(n) || ast.isReverseIndexSet(n) ||
                (ast.isBinaryExpression(n) && !['==', '!=', '&&', '||', '??'].includes(n.op)) ||
                ast.isUnaryExpression(n)) {
                found = true;
                break;
            }
        }
        this.effects.set(node, found);
        return found;
    }

    /** A `return` outside any `do`, or a `break` or `continue` outside any loop, of `st`. */
    private jumpsOut(st: AstNode): boolean {
        let found = this.jumps.get(st);
        if (found !== undefined) return found;
        found = false;
        const visit = (n: AstNode, inDo: boolean, inLoop: boolean): void => {
            if (found || ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n)) return;
            if (ast.isReturnStatement(n) && !inDo) found = true;
            if ((ast.isBreakStatement(n) || ast.isContinueStatement(n)) && !inLoop) found = true;
            const doNow = inDo || ast.isDoExpression(n);
            const loopNow = inLoop || (n !== st && this.isLoop(n));
            for (const c of AstUtils.streamContents(n)) visit(c, doNow, loopNow);
        };
        visit(st, false, false);
        this.jumps.set(st, found);
        return found;
    }

    /** A statement after which nothing runs: a jump, a throw, or a call that never returns. */
    private stops(st: AstNode): boolean {
        if (ast.isBlockStatement(st)) return st.statements.some(x => this.stops(x));
        if (ast.isExpressionStatement(st) && ast.isFunctionCall(st.expr)) return this.neverReturns(st.expr);
        if (ast.isIfStatement(st)) {
            return this.stops(st.body) && (st.elseIf.length > 0 ? st.elseIf.every(e => this.stops(e)) : !!st.elseBody && this.stops(st.elseBody));
        }
        return statementDefinitelyTerminates(st as ast.Statement, this.typeProvider);
    }

    private inFlowPosition(n: ast.Expression): boolean {
        const child: AstNode = ast.isTupleExpression(n.$container) ? n.$container : n;
        const parent = child.$container;
        if (ast.isBinaryExpression(parent)) return ASSIGNMENT_OPS.has(parent.op) ? parent.left === child : FLOW_OPS.has(parent.op);
        if (ast.isInstanceCheckExpression(parent) || ast.isPostfixOp(parent) || ast.isUnaryExpression(parent)) return true;
        if (ast.isMemberAccess(parent)) return parent.isNullable;
        if (ast.isFunctionCall(parent)) return parent.isNullable || parent.expr !== n;
        if (ast.isIfStatement(parent) || ast.isWhileStatement(parent) || ast.isDoWhileStatement(parent) ||
            ast.isForStatement(parent) || ast.isConditionalExpression(parent)) return n.$containerProperty !== 'body';
        if (ast.isMatchStatement(parent) || ast.isMatchExpression(parent)) return n.$containerProperty === 'target';
        if (ast.isMatchCaseStatement(parent) || ast.isMatchCaseExpression(parent)) return n.$containerProperty === 'guard';
        return false;
    }

    /** Nodes of a statement or loop, nested functions left out. */
    private *ownNodes(node: AstNode): Generator<AstNode> {
        const stack: AstNode[] = [node];
        while (stack.length > 0) {
            const n = stack.pop()!;
            yield n;
            if (n !== node && (ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n))) continue;
            for (const c of AstUtils.streamContents(n)) stack.push(c);
        }
    }

    /** The node a reference names, if it is already linked; never starts a resolution. */
    private peek(ref: ast.QualifiedReference): AstNode | undefined {
        const r = ref.reference as unknown as { _ref?: unknown } | undefined;
        if (!r) return undefined;
        const linked = r._ref;
        if (linked === undefined) return ref.reference.ref;
        return linked && typeof linked === 'object' && '$type' in linked ? linked as AstNode : undefined;
    }

    private isInside(node: AstNode, container: AstNode): boolean {
        for (let cur: AstNode | undefined = node; cur; cur = cur.$container) if (cur === container) return true;
        return false;
    }

    private id(node: AstNode): number {
        let id = this.ids.get(node);
        if (id === undefined) {
            id = this.nextId++;
            this.ids.set(node, id);
        }
        return id;
    }

    // ------------------------------------------------------------------ conditions

    /**
     * Narrow based on match pattern. If the match target is the flow target and the pattern
     * is a type pattern, narrow to that type.
     */
    private narrowFromMatchPattern(
        matchTarget: ast.Expression,
        pattern: ast.MatchCasePattern,
        target: FlowTarget,
        currentType: TypeDescription
    ): TypeDescription | undefined {
        if (!this.matches(matchTarget, target)) return undefined;

        if (ast.isTypeInstancePattern(pattern)) {
            const patternType = this.typeProvider.getType(pattern.type);
            if (!isErrorType(patternType)) {
                return patternType;
            }
        } else if (ast.isVariablePattern(pattern) && this.typeProvider.isTypePattern(pattern)) {
            // getType(pattern) resolves to the raw class type; we need the
            // named reference type so that toString() returns the type name.
            const patternType = this.typeProvider.getType(pattern);
            if (!isErrorType(patternType)) {
                const typeNode = patternType.node;
                if (typeNode && ast.isTypeDeclaration(typeNode.$container)) {
                    return this.typeFactory.createReferenceType(
                        typeNode.$container, [], pattern
                    );
                }
                return patternType;
            }
        }

        return undefined;
    }

    /**
     * Extract narrowing fact from a condition expression.
     * Returns the narrowed type for the given branch (true or false).
     */
    private extractFactFromCondition(
        w: Walk,
        condition: ast.Expression,
        currentType: TypeDescription,
        trueBranch: boolean,
        at: FactSite
    ): TypeDescription | undefined {
        const target = w.target;
        // `x is Type`
        if (ast.isInstanceCheckExpression(condition)) {
            return this.narrowFromIsCheck(condition, target, currentType, trueBranch);
        }

        // Binary expressions: `x == null`, `x != null`, `&&`, `||`
        if (ast.isBinaryExpression(condition)) {
            return this.narrowFromBinaryCondition(w, condition, currentType, trueBranch, at);
        }

        // `!expr` — swap true/false
        if (ast.isUnaryExpression(condition) && condition.op === '!') {
            return this.extractFactFromCondition(w, condition.expr as ast.Expression, currentType, !trueBranch, at);
        }

        // Type guard call site: `if (isDog(animal))`; a call that names no part of the target
        // narrows nothing and is not typed here (typing it may need the target: a cycle)
        if (ast.isFunctionCall(condition)) {
            return this.touches(condition, target) ? this.narrowFromTypeGuardCall(condition, target, currentType, trueBranch) : undefined;
        }

        // Truthiness: `if (x)` where x: T? → true branch: T
        if (ast.isQualifiedReference(condition)) {
            return this.narrowFromTruthiness(condition, target, currentType, trueBranch)
                ?? this.narrowFromSavedCondition(w, condition, currentType, trueBranch, at);
        }

        return undefined;
    }

    /**
     * `let ok = x != null … if ok`: a saved Boolean carries the facts of its initializer while
     * the target is unchanged from just before the initializer ran to the test (3.5.1): the
     * version there is the version at the test. The Boolean itself is never assigned, and a
     * chain of saved Booleans is followed five deep.
     */
    private narrowFromSavedCondition(
        w: Walk,
        ref: ast.QualifiedReference,
        currentType: TypeDescription,
        trueBranch: boolean,
        at: FactSite
    ): TypeDescription | undefined {
        if (at.depth >= 5) return undefined;
        const decl = ref.reference?.ref;
        if (!ast.isVariableDeclSingle(decl) || !decl.initializer || decl === w.target.root || this.isReassigned(decl)) return undefined;
        const fact = this.extractFactFromCondition(w, decl.initializer, currentType, trueBranch, { v: at.v, depth: at.depth + 1 });
        if (fact === undefined) return undefined;
        const statement = AstUtils.getContainerOfType(decl, ast.isVariableDeclarationStatement);
        if (!statement) return undefined;
        const before = this.stateAt(statement, w.target);
        return before && before.v === at.v ? fact : undefined;
    }

    /** Whether any assignment in the binding's function targets it. */
    private isReassigned(decl: ast.VariableDeclSingle): boolean {
        let found = this.reassigned.get(decl);
        if (found !== undefined) return found;
        let owner: AstNode = decl;
        while (owner.$container && !(ast.isFunctionDeclaration(owner) || ast.isLambdaExpression(owner) ||
            ast.isClassMethod(owner) || ast.isImplementationMethodDecl(owner))) owner = owner.$container;
        const any = this.typeFactory.createAnyType();
        const target: FlowTarget = { root: decl, rootName: decl.name, names: [], holder: () => any, declared: any };
        found = false;
        for (const n of AstUtils.streamAllContents(owner)) {
            if (this.assignedTargets(n).some(t => this.matches(t, target))) {
                found = true;
                break;
            }
        }
        this.reassigned.set(decl, found);
        return found;
    }

    /**
     * Narrow from `x is Type` check.
     */
    private narrowFromIsCheck(
        expr: ast.InstanceCheckExpression,
        target: FlowTarget,
        currentType: TypeDescription,
        trueBranch: boolean
    ): TypeDescription | undefined {
        if (!this.matches(expr.left, target)) return undefined;

        const checkedType = this.typeProvider.getType(expr.destType);
        if (isErrorType(checkedType)) return undefined;
        // `x is null` is `x == null` (2.9.17)
        if (this.typeUtils.resolveIfReference(checkedType).kind === TypeKind.Null) {
            if (!isNullableType(currentType)) return undefined;
            return trueBranch ? this.typeFactory.createNullType() : currentType.baseType;
        }

        if (trueBranch) {
            // `is` narrows to the part of the target that fits the current type (3.5.1): a
            // value whose present type already fits the target keeps that type.
            const present = isNullableType(currentType) ? currentType.baseType : currentType;
            if (!isVariantConstructorType(this.typeUtils.resolveIfReference(checkedType)) &&
                !isErrorType(present) && this.typeUtils.isAssignable(this.typeUtils.accessType(present), checkedType).success) {
                return present;
            }
            return this.typeUtils.contextualizeConstructorType(currentType, checkedType);
        } else {
            // a value known to be null stays null: the test fails for it
            if (currentType.kind === TypeKind.Null) return currentType;
            return this.excludeFromType(currentType, checkedType);
        }
    }

    /**
     * Exclude a type for the FALSE branch of an `is`/type-guard check.
     *
     * The case plain `excludeType` can't handle is subtracting one constructor
     * from a variant: `if x is V.A {…} else {…}` must narrow `x` in the else to
     * "V minus A". When exactly one constructor remains we narrow to it (so its
     * payload members resolve); when several remain we return a variant
     * restricted to them so a following `else if` can keep whittling the set
     * down — that's what makes if / else-if / else chains narrow correctly.
     */
    private excludeFromType(
        original: TypeDescription,
        excluded: TypeDescription
    ): TypeDescription {
        const complement = this.tryVariantComplement(original, excluded);
        if (complement !== undefined) return complement;
        // `x is T` fails for every value of a `B?` whose `B` is always a `T`: only null is left (3.5.1)
        if (isNullableType(original)) {
            const test = this.typeUtils.decideTypeTest(original.baseType, excluded);
            if (test.kind === 'decided' && test.value) return this.typeFactory.createNullType();
        }
        return excludeType(original, excluded, this.typeFactory);
    }

    /**
     * Compute "variant minus constructor" for a false branch. Returns undefined
     * when there's nothing to subtract (excluded isn't a variant constructor,
     * isn't in the live set, or removing it leaves nothing).
     */
    private tryVariantComplement(
        original: TypeDescription,
        excluded: TypeDescription
    ): TypeDescription | undefined {
        if (!isVariantConstructorType(excluded)) return undefined;
        const baseVariant = excluded.baseVariant;
        if (!baseVariant || baseVariant.constructors.length === 0) return undefined;

        // Constructors still live *before* this exclusion. After a prior
        // `else if`, `original` is already a narrowed variant/constructor and
        // tells us what survived; otherwise it's the full variant.
        const resolved = this.typeUtils.resolveDeepIfReference(original);
        let liveNames: string[];
        if (isVariantType(resolved)) {
            liveNames = resolved.constructors.map(c => c.name);
        } else if (isVariantConstructorType(resolved)) {
            liveNames = [resolved.constructorName];
        } else {
            liveNames = baseVariant.constructors.map(c => c.name);
        }

        if (!liveNames.includes(excluded.constructorName)) return undefined;
        const remainingNames = liveNames.filter(n => n !== excluded.constructorName);
        if (remainingNames.length === 0) return undefined; // excluded the last one — stay conservative

        // The lightweight `baseVariant.constructors` lack the AST node needed to
        // build a full constructor type; recover it from the excluded
        // constructor's declaration, which holds every sibling.
        const variantAst = excluded.parentConstructor.$container;
        const astByName = new Map<string, ast.VariantConstructor>(
            variantAst.constructors.map(c => [c.name, c]));

        // Carry bound generic args (e.g. Maybe<uint> → `uint`) onto the
        // survivors, mirroring narrowFromIsCheck's true branch so payload fields
        // resolve to concrete types instead of unbound type params.
        const srcArgs = this.carriedGenericArgs(original);

        if (remainingNames.length === 1) {
            const pc = astByName.get(remainingNames[0]);
            if (!pc) return undefined;
            const narrowed: VariantConstructorTypeDescription =
                this.typeFactory.createVariantConstructorType(
                    baseVariant, remainingNames[0], pc,
                    srcArgs as TypeDescription[], pc, excluded.variantDeclaration);
            return narrowed;
        }

        // More than one survivor: a variant restricted to the live set so the
        // next negation in the chain can narrow further. (Generic args aren't
        // re-bound through this intermediate set — a rare case for >2-arm
        // generic variants; the terminal single-constructor narrowing above
        // re-binds from the full declaration regardless.)
        const remainingCtors = baseVariant.constructors.filter(
            c => remainingNames.includes(c.name));
        return this.typeFactory.createVariantType(remainingCtors, baseVariant.node);
    }

    /** Generic args to propagate onto a narrowed variant constructor, if any. */
    private carriedGenericArgs(original: TypeDescription): readonly TypeDescription[] {
        if (isReferenceType(original) && original.genericArgs?.length) {
            return original.genericArgs;
        }
        if (isVariantConstructorType(original) && original.genericArgs.length) {
            return original.genericArgs;
        }
        return [];
    }

    /**
     * Narrow from binary condition: `x == null`, `x != null`, `&&`, `||`.
     */
    private narrowFromBinaryCondition(
        w: Walk,
        expr: ast.BinaryExpression,
        currentType: TypeDescription,
        trueBranch: boolean,
        at: FactSite
    ): TypeDescription | undefined {
        if (expr.op === '&&' || expr.op === '||') {
            return this.narrowFromLogical(w, expr, currentType, trueBranch, at);
        }

        if (expr.op !== '==' && expr.op !== '!=') return undefined;

        // Determine which side is null and which is the variable
        let varSide: ast.Expression | undefined;
        if (ast.isNullLiteralExpression(expr.right)) {
            varSide = expr.left;
        } else if (ast.isNullLiteralExpression(expr.left)) {
            varSide = expr.right;
        }
        if (!varSide || !this.matches(varSide, w.target)) return undefined;

        // `x == null` → true: null, false: non-null
        // `x != null` → true: non-null, false: null
        const isEqNull = expr.op === '==';
        if (isNullableType(currentType)) {
            if (isEqNull !== trueBranch) {
                return currentType.baseType;
            }
            return this.typeFactory.createNullType();
        }
        return undefined;
    }

    /**
     * `a && b`: true needs both; false is a-false or a-true then b-false. `a || b` is the
     * mirror image (3.5.1).
     */
    private narrowFromLogical(
        w: Walk,
        expr: ast.BinaryExpression,
        currentType: TypeDescription,
        trueBranch: boolean,
        at: FactSite
    ): TypeDescription | undefined {
        const both = (expr.op === '&&') === trueBranch;
        const leftSame = this.extractFactFromCondition(w, expr.left, currentType, trueBranch, at);
        if (both) {
            const afterLeft = leftSame ?? currentType;
            const right = this.extractFactFromCondition(w, expr.right, afterLeft, trueBranch, at);
            return right ?? leftSame;
        }
        const leftOther = this.extractFactFromCondition(w, expr.left, currentType, !trueBranch, at) ?? currentType;
        const viaRight = this.extractFactFromCondition(w, expr.right, leftOther, trueBranch, at) ?? leftOther;
        const joined = this.joinTypes(leftSame ?? currentType, viaRight, w.target.declared);
        return joined === currentType ? undefined : joined;
    }

    /**
     * Narrow from a type guard call site: `if (isDog(animal))`.
     */
    private narrowFromTypeGuardCall(
        call: ast.FunctionCall,
        target: FlowTarget,
        currentType: TypeDescription,
        trueBranch: boolean
    ): TypeDescription | undefined {
        // A call whose name is being linked now (its overload is chosen by argument types that
        // this narrowing computes) is not read as a type guard here: reading it would be a cycle.
        if (beingLinked(call)) return undefined;
        // Get the callee type to check for type guard return
        const calleeType = this.typeProvider.getType(call.expr);
        if (!isFunctionType(calleeType)) return undefined;

        const returnType = calleeType.returnType;
        if (!isTypeGuardType(returnType)) return undefined;

        // Find the argument at the guarded parameter index
        const paramIndex = returnType.parameterIndex;
        if (paramIndex < 0 || paramIndex >= call.args.length) return undefined;

        if (!this.matches(call.args[paramIndex], target)) return undefined;

        const guardedType = returnType.guardedType;
        if (isErrorType(guardedType)) return undefined;
        return trueBranch ? guardedType : this.excludeFromType(currentType, guardedType);
    }

    /**
     * Narrow from truthiness: `if (x)` where `x: T?` → true: `T`, false: `null`.
     */
    private narrowFromTruthiness(
        ref: ast.QualifiedReference,
        target: FlowTarget,
        currentType: TypeDescription,
        trueBranch: boolean
    ): TypeDescription | undefined {
        if (!this.matches(ref, target)) return undefined;

        if (isNullableType(currentType)) {
            if (trueBranch) {
                return currentType.baseType;
            } else {
                return this.typeFactory.createNullType();
            }
        }

        return undefined;
    }
}


/**
 * Exclude a type from another type (for false branches of `is` checks).
 *
 * - `T?` minus `null` → `T`
 * - `T?` minus `T` → `null`
 * - Variant minus VariantConstructor → variant (conservative, return original)
 * - Otherwise → original (conservative)
 */
export function excludeType(
    original: TypeDescription,
    excluded: TypeDescription,
    typeFactory: TypeCTypeFactory
): TypeDescription {
    // T? minus null → T
    if (isNullableType(original) && excluded.kind === TypeKind.Null) {
        return original.baseType;
    }

    // T? minus T → null
    if (isNullableType(original) && !isNullableType(excluded) && excluded.kind !== TypeKind.Null) {
        // If the excluded type matches the base type, narrow to null
        // This is conservative — we'd need full type equality check
        // For now, just return original (conservative)
        return original;
    }

    // Conservative: return original
    return original;
}

/**
 * Check if a block statement definitely terminates (return, throw, break, continue).
 */
export function blockDefinitelyTerminates(block: ast.BlockStatement, patterns?: PatternClassifier): boolean {
    const stmts = block.statements;
    if (stmts.length === 0) return false;

    const last = stmts[stmts.length - 1];
    return statementDefinitelyTerminates(last, patterns);
}

/**
 * Check if a single statement definitely terminates.
 */
export function statementDefinitelyTerminates(stmt: ast.Statement, patterns?: PatternClassifier): boolean {
    if (ast.isReturnStatement(stmt)) return true;
    if (ast.isBreakStatement(stmt)) return true;
    if (ast.isContinueStatement(stmt)) return true;

    // ExpressionStatement with throw/unreachable
    if (ast.isExpressionStatement(stmt)) {
        if (ast.isThrowExpression(stmt.expr)) return true;
        if (ast.isUnreachableExpression(stmt.expr)) return true;
    }

    // IfStatement where all branches definitely terminate
    if (ast.isIfStatement(stmt)) {
        return ifStatementDefinitelyTerminates(stmt, patterns);
    }

    // MatchStatement where all arms return/throw (exhaustiveness checked separately)
    if (ast.isMatchStatement(stmt)) {
        return matchStatementDefinitelyTerminates(stmt, patterns);
    }

    return false;
}

/**
 * Check if an if-statement definitely terminates on all branches.
 */
function ifStatementDefinitelyTerminates(stmt: ast.IfStatement, patterns?: PatternClassifier): boolean {
    if (!blockDefinitelyTerminates(stmt.body, patterns)) return false;

    if (stmt.elseIf.length > 0) {
        for (const elseIf of stmt.elseIf) {
            if (!ifStatementDefinitelyTerminates(elseIf, patterns)) return false;
        }
        return true;
    }

    if (stmt.elseBody) {
        return blockDefinitelyTerminates(stmt.elseBody, patterns);
    }

    return false;
}

/**
 * Check if a match statement definitely terminates (has wildcard + all arms terminate).
 */
function matchStatementDefinitelyTerminates(stmt: ast.MatchStatement, patterns?: PatternClassifier): boolean {
    if (stmt.cases.length === 0) return false;
    const hasWildcard = stmt.cases.some(c => isWildcardOrCatchAllPattern(c.pattern, patterns));
    if (!hasWildcard) return false;
    return stmt.cases.every(c => blockDefinitelyTerminates(c.body, patterns));
}

/**
 * Optional type-aware context for return path analysis.
 * When provided, enables exhaustive enum/variant match detection.
 */
export interface ReturnPathContext {
    typeProvider: TypeCTypeProvider;
    typeUtils: TypeCTypeUtils;
}

/**
 * Check if all code paths in a block return a value (return or throw/unreachable).
 * Unlike blockDefinitelyTerminates, this does NOT count break/continue as termination
 * (since those don't satisfy a function return requirement).
 *
 * When `ctx` is provided, exhaustive enum/variant matches (without a wildcard)
 * are recognized as covering all paths.
 */
export function allPathsReturn(block: ast.BlockStatement, ctx?: ReturnPathContext): boolean {
    const stmts = block.statements;
    if (stmts.length === 0) return false;

    // Check if the last statement covers all paths
    const last = stmts[stmts.length - 1];
    if (statementReturnsOnAllPaths(last, ctx)) return true;

    // Early exit pattern: scan for if-without-else that definitely returns.
    // If found, the remaining statements act as the "else" path.
    for (let i = 0; i < stmts.length - 1; i++) {
        const stmt = stmts[i];
        if (ast.isIfStatement(stmt) && !stmt.elseBody && stmt.elseIf.length === 0) {
            if (blockAllPathsReturn(stmt.body, ctx)) {
                // The if body always returns. The remaining statements are the "else" path.
                // Check if the remaining statements also return.
                const remainingBlock = { statements: stmts.slice(i + 1) } as ast.BlockStatement;
                if (allPathsReturn(remainingBlock, ctx)) return true;
            }
        }
    }

    return false;
}

/**
 * Helper: check if a block's all paths return.
 */
function blockAllPathsReturn(block: ast.BlockStatement, ctx?: ReturnPathContext): boolean {
    return allPathsReturn(block, ctx);
}

/**
 * Check if a statement returns on all code paths (return/throw/unreachable, NOT break/continue).
 */
function statementReturnsOnAllPaths(stmt: ast.Statement, ctx?: ReturnPathContext): boolean {
    if (ast.isReturnStatement(stmt)) return true;

    // ExpressionStatement with throw/unreachable, or a call to a never function
    if (ast.isExpressionStatement(stmt)) {
        if (ast.isThrowExpression(stmt.expr)) return true;
        if (ast.isUnreachableExpression(stmt.expr)) return true;
        if (ctx && ast.isFunctionCall(stmt.expr)
            && isNeverType(ctx.typeUtils.resolveIfReference(ctx.typeProvider.getType(stmt.expr)))) return true;
    }

    if (loopNeverEnds(stmt)) return true;

    // IfStatement where all branches return
    if (ast.isIfStatement(stmt)) {
        return ifStatementAllPathsReturn(stmt, ctx);
    }

    // MatchStatement where all arms return
    if (ast.isMatchStatement(stmt)) {
        return matchStatementAllPathsReturn(stmt, ctx);
    }

    return false;
}

/** A loop whose condition is absent or the literal `true` and whose body has no `break` of its own. */
function loopNeverEnds(stmt: ast.Statement): boolean {
    let condition: ast.Expression | undefined;
    if (ast.isWhileStatement(stmt) || ast.isDoWhileStatement(stmt)) condition = stmt.condition;
    else if (!ast.isForStatement(stmt)) return false;
    else condition = stmt.condition;
    if (condition && !ast.isTrueBooleanLiteral(condition)) return false;
    const breaks = (node: AstNode): boolean => {
        if (ast.isBreakStatement(node)) return true;
        if (ast.isWhileStatement(node) || ast.isDoWhileStatement(node) || ast.isForStatement(node) || ast.isForeachStatement(node)
            || ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isDoExpression(node)) return false;
        return AstUtils.streamContents(node).some(breaks);
    };
    return !AstUtils.streamContents(stmt.body).some(breaks);
}

/**
 * Check if an if-statement returns on all code paths.
 * Handles if/else-if/else chains properly.
 *
 * In the AST, `if A {} else if B {} else {}` is:
 * - Outer: body=A, elseIf=[inner], elseBody=undefined
 * - Inner: body=B, elseIf=[], elseBody=else-block
 *
 * So the final else belongs to the innermost elseIf, not the outer if.
 */
function ifStatementAllPathsReturn(stmt: ast.IfStatement, ctx?: ReturnPathContext): boolean {
    // Main body must return
    if (!blockAllPathsReturn(stmt.body, ctx)) return false;

    // If there are elseIf branches, the last one's coverage determines the "else" path
    if (stmt.elseIf.length > 0) {
        // Each elseIf is itself an IfStatement — recurse
        for (const elseIf of stmt.elseIf) {
            if (!ifStatementAllPathsReturn(elseIf, ctx)) return false;
        }
        return true;
    }

    // No elseIf — check direct elseBody
    if (stmt.elseBody) {
        return blockAllPathsReturn(stmt.elseBody, ctx);
    }

    // No else and no else-if → not all paths covered
    return false;
}

/**
 * Check if all code paths in a cfn (coroutine) body explicitly terminate via
 * `yield!`, `throw`, or `unreachable`. Falling off the end of a cfn body is a
 * runtime error (the codegen emits a throw), so the validator catches it at
 * compile time.
 *
 * Mirrors `allPathsReturn` but with a different statement-level criterion:
 *   - `yield!` (YieldExpression with style === 'yield!') counts as terminator
 *   - `throw`, `unreachable` count as terminator
 *   - plain `yield` (no `!`) does NOT — control returns to the body and may fall off
 *   - `return` does NOT — cfn cannot use return (already a separate diagnostic)
 *   - `break`/`continue` do NOT — they only exit a loop, not the cfn
 */
export function allPathsTerminateCfn(block: ast.BlockStatement, ctx?: ReturnPathContext): boolean {
    const stmts = block.statements;
    if (stmts.length === 0) return false;

    // Check if the last statement covers all paths
    const last = stmts[stmts.length - 1];
    if (statementTerminatesCfn(last, ctx)) return true;

    // Early-exit pattern: scan for if-without-else that terminates. The
    // remaining statements act as the implicit "else" path.
    for (let i = 0; i < stmts.length - 1; i++) {
        const stmt = stmts[i];
        if (ast.isIfStatement(stmt) && !stmt.elseBody && stmt.elseIf.length === 0) {
            if (allPathsTerminateCfn(stmt.body, ctx)) {
                const remainingBlock = { statements: stmts.slice(i + 1) } as ast.BlockStatement;
                if (allPathsTerminateCfn(remainingBlock, ctx)) return true;
            }
        }
    }

    return false;
}

function statementTerminatesCfn(stmt: ast.Statement, ctx?: ReturnPathContext): boolean {
    if (ast.isExpressionStatement(stmt)) {
        if (ast.isThrowExpression(stmt.expr)) return true;
        if (ast.isUnreachableExpression(stmt.expr)) return true;
        // `yield! expr` is an ExpressionStatement wrapping a YieldExpression
        // whose style is the literal `'yield!'`.
        if (ast.isYieldExpression(stmt.expr) && stmt.expr.style === 'yield!') return true;
    }
    if (ast.isIfStatement(stmt)) {
        return ifStatementTerminatesCfn(stmt, ctx);
    }
    if (ast.isMatchStatement(stmt)) {
        return matchStatementTerminatesCfn(stmt, ctx);
    }
    return false;
}

function ifStatementTerminatesCfn(stmt: ast.IfStatement, ctx?: ReturnPathContext): boolean {
    if (!allPathsTerminateCfn(stmt.body, ctx)) return false;
    if (stmt.elseIf.length > 0) {
        for (const elseIf of stmt.elseIf) {
            if (!ifStatementTerminatesCfn(elseIf, ctx)) return false;
        }
        return true;
    }
    if (stmt.elseBody) {
        return allPathsTerminateCfn(stmt.elseBody, ctx);
    }
    return false;
}

function matchStatementTerminatesCfn(stmt: ast.MatchStatement, ctx?: ReturnPathContext): boolean {
    if (stmt.cases.length === 0) return false;
    for (const c of stmt.cases) {
        if (!allPathsTerminateCfn(c.body, ctx)) return false;
    }
    return matchCovers(stmt, ctx);
}

/**
 * Check if a match statement covers all paths and each arm returns.
 * For this to be true: must have wildcard/default OR be exhaustive,
 * AND all arms must return on all paths.
 */
function matchStatementAllPathsReturn(stmt: ast.MatchStatement, ctx?: ReturnPathContext): boolean {
    if (stmt.cases.length === 0) return false;
    for (const c of stmt.cases) {
        if (!blockAllPathsReturn(c.body, ctx)) return false;
    }
    return matchCovers(stmt, ctx);
}

/**
 * Whether the arms of a match statement cover every value of the subject (2.11.6): an
 * unguarded catch-all arm, or the coverage check over the subject's constructors.
 */
function matchCovers(stmt: ast.MatchStatement, ctx?: ReturnPathContext): boolean {
    if (stmt.cases.some(c => !c.guard && [c.pattern, ...c.morePatterns].some(p => isWildcardOrCatchAllPattern(p, ctx?.typeProvider)))) return true;
    if (!ctx) return false;
    try {
        const arms: MatchArm[] = stmt.cases.map(c => ({ patterns: [c.pattern, ...c.morePatterns], guard: c.guard }));
        return new MatchCoverage(ctx.typeProvider, ctx.typeUtils).check(stmt.target, arms, false)?.exhaustive ?? false;
    } catch (error) {
        rethrowPending(error);
        return false;
    }
}

/** Tells a bare pattern name that denotes a type from one that binds (2.11.2). */
export interface PatternClassifier {
    isTypePattern(pattern: ast.VariablePattern): boolean;
}

/**
 * A wildcard, or a bare name that binds the whole value (a type pattern does not). Without
 * a classifier every bare name counts as a binding.
 */
function isWildcardOrCatchAllPattern(pattern: ast.MatchCasePattern, patterns?: PatternClassifier): boolean {
    if (ast.isWildCardPattern(pattern)) return true;
    return ast.isVariablePattern(pattern) && !(patterns?.isTypePattern(pattern) ?? false);
}

/** A call or member read whose name is being linked now: typing it from here would be a cycle. */
function beingLinked(expr: ast.Expression): boolean {
    const target = ast.isFunctionCall(expr) ? expr.expr : expr;
    const reference = ast.isQualifiedReference(target) ? target.reference : ast.isMemberAccess(target) ? target.element : undefined;
    return !!reference && (reference as DefaultReference)._ref === RefResolving;
}
