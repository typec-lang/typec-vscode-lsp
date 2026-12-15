import { AstNode, AstUtils } from "langium";
import * as ast from "../generated/ast.js";

/**
 * A forward walk over one function body in evaluation order, with states joined where paths
 * meet. A domain gives the state operations and reacts to evaluated nodes; `undefined` is an
 * unreachable state. Loops are walked to a fixed point first, quietly, then once to report.
 */
export interface FlowDomain<S> {
    copy(s: S): S;
    join(a: S, b: S): S;
    same(a: S, b: S): boolean;
    /** After the node's parts are evaluated. Assignment targets are not visited as reads. */
    visit(node: AstNode, s: S, flow: FlowWalker<S>): void;
    /** `target = value` or a compound assignment, after both sides' parts are evaluated. */
    assign?(node: ast.BinaryExpression, s: S, flow: FlowWalker<S>): void;
    /** A local binding after its initializer is evaluated. */
    declare?(decl: ast.VariableDeclaration, s: S, flow: FlowWalker<S>): void;
    /** Narrows `s` to the paths where `cond` is `truth`. */
    refine?(cond: ast.Expression, s: S, truth: boolean, flow: FlowWalker<S>): void;
    /** Narrows `s` to the paths entering a match arm with these patterns. */
    matchArm?(target: ast.Expression, patterns: ast.MatchCasePattern[], s: S, flow: FlowWalker<S>): void;
    /** A path leaves the function through `return` (or reaches the end, with no node). */
    exit?(node: ast.ReturnStatement | undefined, s: S, flow: FlowWalker<S>): void;
    /** A lambda or nested function is made here; its body is not walked as part of this one. */
    closure?(fn: ast.LambdaExpression | ast.FunctionDeclaration, s: S, flow: FlowWalker<S>): void;
}

type State<S> = S | undefined;

interface LoopContext<S> {
    breaks: State<S>[];
    continues: State<S>[];
}

export class FlowWalker<S> {
    /** Greater than zero while a loop is walked to its fixed point: nothing is reported. */
    quiet = 0;
    private loops: LoopContext<S>[] = [];
    private dos: State<S>[][] = [];

    constructor(private readonly domain: FlowDomain<S>) {}

    get reporting(): boolean {
        return this.quiet === 0;
    }

    join(a: State<S>, b: State<S>): State<S> {
        if (a === undefined) return b;
        if (b === undefined) return a;
        return this.domain.join(a, b);
    }

    private copy(s: State<S>): State<S> {
        return s === undefined ? undefined : this.domain.copy(s);
    }

    /** Walks a function's body (a block or an expression) from `s`. */
    body(body: AstNode | undefined, s: S): State<S> {
        if (!body) return s;
        const out = ast.isBlockStatement(body) ? this.block(body, s) : this.expr(body as ast.Expression, s);
        if (out !== undefined) this.domain.exit?.(undefined, out, this);
        return out;
    }

    block(block: ast.BlockStatement | undefined, s: State<S>): State<S> {
        for (const stmt of block?.statements ?? []) {
            if (s === undefined) return undefined;
            s = this.statement(stmt, s);
        }
        return s;
    }

    statement(stmt: ast.Statement, s: State<S>): State<S> {
        if (s === undefined) return undefined;
        if (ast.isBlockStatement(stmt)) return this.block(stmt, s);
        if (ast.isExpressionStatement(stmt)) return this.expr(stmt.expr, s);
        if (ast.isVariableDeclarationStatement(stmt)) {
            for (const decl of stmt.declarations?.variables ?? []) s = this.declaration(decl, s);
            return s;
        }
        if (ast.isIfStatement(stmt)) return this.ifStatement(stmt, s);
        if (ast.isWhileStatement(stmt)) return this.loop(s, stmt.condition, stmt.body, undefined, false);
        if (ast.isDoWhileStatement(stmt)) return this.loop(s, stmt.condition, stmt.body, undefined, true);
        if (ast.isForStatement(stmt)) {
            if (stmt.init) s = this.statement(stmt.init, s);
            return this.loop(s, stmt.condition, stmt.body, stmt.update, false);
        }
        if (ast.isForRangeIterator(stmt)) {
            s = this.expr(stmt.start, s);
            s = this.expr(stmt.end, s);
            if (stmt.step) s = this.expr(stmt.step, s);
            return this.loop(s, undefined, stmt.body, undefined, false, true);
        }
        if (ast.isForEachIterator(stmt) || ast.isForEachTupleIterator(stmt)) {
            s = this.expr(stmt.collection, s);
            return this.loop(s, undefined, stmt.body, undefined, false, true);
        }
        if (ast.isMatchStatement(stmt)) {
            s = this.expr(stmt.target, s);
            let out: State<S> = undefined;
            let total = false;
            for (const c of stmt.cases) {
                const patterns = [c.pattern, ...c.morePatterns];
                if (!c.guard && patterns.some(p => ast.isWildcardPattern(p))) total = true;
                let arm = this.copy(s);
                if (arm !== undefined) this.domain.matchArm?.(stmt.target, patterns, arm, this);
                if (c.guard) arm = this.condition(c.guard, arm, true);
                out = this.join(out, this.block(c.body, arm));
            }
            return total ? out : this.join(out, s);
        }
        if (ast.isSelectStatement(stmt)) {
            let out: State<S> = undefined;
            for (const c of stmt.cases) {
                if (ast.isSelectRecvCase(c)) s = this.expr(c.channel, s);
                else if (ast.isSelectSendCase(c)) s = this.expr(c.value, this.expr(c.channel, s));
            }
            for (const c of stmt.cases) out = this.join(out, this.block(c.bodyBlock, this.copy(s)));
            return stmt.cases.some(c => ast.isSelectDefaultCase(c)) ? out : this.join(out, s);
        }
        if (ast.isReturnStatement(stmt)) {
            if (stmt.expr) s = this.expr(stmt.expr, s);
            const target = this.dos[this.dos.length - 1];
            if (target && this.returnsToDo(stmt)) target.push(s);
            else if (s !== undefined) this.domain.exit?.(stmt, s, this);
            return undefined;
        }
        if (ast.isBreakStatement(stmt)) {
            this.loops[this.loops.length - 1]?.breaks.push(s);
            return undefined;
        }
        if (ast.isContinueStatement(stmt)) {
            this.loops[this.loops.length - 1]?.continues.push(s);
            return undefined;
        }
        if (ast.isFunctionDeclarationStatement(stmt)) {
            if (stmt.fn) this.domain.closure?.(stmt.fn, s, this);
            return s;
        }
        return this.parts(stmt, s);
    }

    private returnsToDo(stmt: ast.ReturnStatement): boolean {
        const owner = AstUtils.getContainerOfType(stmt.$container, n =>
            ast.isDoExpression(n) || ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n) || ast.isClassMethod(n));
        return ast.isDoExpression(owner);
    }

    declaration(decl: ast.VariableDeclaration, s: State<S>): State<S> {
        if (decl.initializer) s = this.expr(decl.initializer, s);
        if (s !== undefined) this.domain.declare?.(decl, s, this);
        return s;
    }

    private ifStatement(stmt: ast.IfStatement, s: State<S>): State<S> {
        s = this.expr(stmt.condition, s);
        const thenOut = this.block(stmt.body, this.condition(stmt.condition, this.copy(s), true));
        let rest = this.condition(stmt.condition, s, false);
        let out = thenOut;
        for (const elseIf of stmt.elseIf) {
            rest = this.expr(elseIf.condition, rest);
            out = this.join(out, this.block(elseIf.body, this.condition(elseIf.condition, this.copy(rest), true)));
            rest = this.condition(elseIf.condition, rest, false);
        }
        return this.join(out, stmt.elseBody ? this.block(stmt.elseBody, rest) : rest);
    }

    /** `s` narrowed to the paths where `cond` (already evaluated) is `truth`. */
    condition(cond: ast.Expression, s: State<S>, truth: boolean): State<S> {
        if (s === undefined) return undefined;
        if ((truth && ast.isFalseBooleanLiteral(cond)) || (!truth && ast.isTrueBooleanLiteral(cond))) return undefined;
        this.domain.refine?.(cond, s, truth, this);
        return s;
    }

    private loop(entry: State<S>, cond: ast.Expression | undefined, body: ast.BlockStatement | undefined,
        update: ast.Expression | undefined, bodyFirst: boolean, iterates = false): State<S> {
        const pass = (head: State<S>): { back: State<S>; exit: State<S> } => {
            const context: LoopContext<S> = { breaks: [], continues: [] };
            this.loops.push(context);
            let s = this.copy(head);
            let exit: State<S> = undefined;
            if (!bodyFirst && cond) {
                s = this.expr(cond, s);
                exit = this.condition(cond, this.copy(s), false);
                s = this.condition(cond, s, true);
            } else if (iterates) {
                exit = this.copy(s);
            }
            s = this.block(body, s);
            for (const c of context.continues) s = this.join(s, c);
            if (update) s = this.expr(update, s);
            if (bodyFirst && cond) {
                s = this.expr(cond, s);
                exit = this.join(exit, this.condition(cond, this.copy(s), false));
                s = this.condition(cond, s, true);
            }
            this.loops.pop();
            for (const b of context.breaks) exit = this.join(exit, b);
            return { back: s, exit };
        };
        let head = entry;
        this.quiet++;
        for (let i = 0; i < 6; i++) {
            const next = this.join(this.copy(entry), pass(head).back);
            if (next !== undefined && head !== undefined && this.domain.same(next, head)) break;
            head = next;
        }
        this.quiet--;
        return pass(head).exit;
    }

    /** Evaluates an expression from `s` and gives the state after it. */
    expr(e: ast.Expression | undefined, s: State<S>): State<S> {
        if (!e || s === undefined) return s;
        if (ast.isStatement(e)) return this.statement(e, s);
        if (ast.isBinaryExpression(e) && (e.op === '&&' || e.op === '||')) {
            s = this.expr(e.left, s);
            const onRight = this.condition(e.left, this.copy(s), e.op === '&&');
            const skip = this.condition(e.left, s, e.op !== '&&');
            const out = this.join(this.expr(e.right, onRight), skip);
            if (out !== undefined) this.domain.visit(e, out, this);
            return out;
        }
        if (ast.isBinaryExpression(e) && this.isAssignment(e.op)) {
            s = this.expr(e.right, s);
            s = this.target(e.left, s);
            if (s !== undefined) this.domain.assign?.(e, s, this);
            return s;
        }
        if (ast.isConditionalExpression(e)) {
            let out: State<S> = undefined;
            let rest: State<S> = s;
            e.conditions.forEach((c, i) => {
                rest = this.expr(c, rest);
                out = this.join(out, this.expr(e.thens[i], this.condition(c, this.copy(rest), true)));
                rest = this.condition(c, rest, false);
            });
            out = this.join(out, e.elseExpr ? this.expr(e.elseExpr, rest) : rest);
            if (out !== undefined) this.domain.visit(e, out, this);
            return out;
        }
        if (ast.isMatchExpression(e)) {
            s = this.expr(e.target, s);
            let out: State<S> = undefined;
            for (const c of e.cases) {
                let arm = this.copy(s);
                if (arm !== undefined) this.domain.matchArm?.(e.target, [c.pattern, ...c.morePatterns], arm, this);
                if (c.guard) arm = this.condition(c.guard, this.expr(c.guard, arm), true);
                out = this.join(out, this.expr(c.body, arm));
            }
            out = this.join(out, e.defaultExpr ? this.expr(e.defaultExpr, this.copy(s)) : undefined);
            if (!e.defaultExpr && !e.cases.some(c => !c.guard && [c.pattern, ...c.morePatterns].some(p => ast.isWildcardPattern(p)))) {
                out = this.join(out, s);
            }
            if (out !== undefined) this.domain.visit(e, out, this);
            return out;
        }
        if (ast.isSelectExpression(e)) {
            for (const c of e.cases) s = ast.isSelectRecvCase(c) ? this.expr(c.channel, s) : this.expr(c.value, this.expr(c.channel, s));
            let out: State<S> = undefined;
            for (const c of e.cases) out = this.join(out, this.expr(c.body, this.copy(s)));
            for (const d of e.defaults) out = this.join(out, this.expr(d, this.copy(s)));
            if (out !== undefined) this.domain.visit(e, out, this);
            return out;
        }
        if (ast.isDoExpression(e)) {
            this.dos.push([]);
            let out = this.block(e.body, s);
            for (const r of this.dos.pop()!) out = this.join(out, r);
            if (out !== undefined) this.domain.visit(e, out, this);
            return out;
        }
        if (ast.isLetInExpression(e)) {
            for (const v of e.vars) s = this.declaration(v, s);
            s = this.expr(e.expr, s);
            if (s !== undefined) this.domain.visit(e, s, this);
            return s;
        }
        if (ast.isLambdaExpression(e)) {
            this.domain.closure?.(e, s, this);
            this.domain.visit(e, s, this);
            return s;
        }
        if (ast.isWhenExpression(e)) {
            s = this.expr(e.handle, s);
            if (s !== undefined) this.domain.visit(e, s, this);
            return s;
        }
        if (ast.isThrowExpression(e)) {
            this.expr(e.expr, s);
            return undefined;
        }
        return this.parts(e, s);
    }

    private parts(node: AstNode, s: State<S>): State<S> {
        for (const child of AstUtils.streamContents(node)) {
            if (s === undefined) return undefined;
            s = this.expr(child as ast.Expression, s);
        }
        if (s !== undefined) this.domain.visit(node, s, this);
        return s;
    }

    /** An assignment target: its base and index parts are read, the name itself is not. */
    private target(e: ast.Expression, s: State<S>): State<S> {
        if (ast.isQualifiedReference(e)) return s;
        if (ast.isMemberAccess(e)) return this.expr(e.expr, s);
        return this.parts(e, s);
    }

    private isAssignment(op: string): boolean {
        return op.endsWith('=') && op !== '==' && op !== '!=' && op !== '<=' && op !== '>=';
    }
}
