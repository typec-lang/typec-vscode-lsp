/**
 * A forward walk over one body in evaluation order (spec 3.5.3, 3.6). The state is the set of
 * names established on every path to a point; `undefined` means no path reaches it. Branches
 * join by intersection. A loop body is walked once from the loop entry: names are only added
 * along a path, so the entry is already the loop header's state.
 */

import { AstNode, AstUtils } from 'langium';
import * as ast from '../generated/ast.js';

export type PathState = ReadonlySet<string> | undefined;

export const EMPTY_PATH: PathState = new Set<string>();

export function joinPaths(...states: PathState[]): PathState {
    const live = states.filter((s): s is ReadonlySet<string> => s !== undefined);
    if (live.length === 0) return undefined;
    if (live.length === 1) return live[0];
    return new Set([...live[0]].filter(name => live.every(s => s.has(name))));
}

export function addPath(state: PathState, name: string): PathState {
    if (!state || state.has(name)) return state;
    const next = new Set(state);
    next.add(name);
    return next;
}

export interface PathFacts {
    /** A call whose result type is never. */
    neverCall(call: ast.FunctionCall): boolean;
    /** The value of a condition known when compiling, or undefined. */
    knownCondition(e: ast.Expression): boolean | undefined;
    /** A `!` that calls an operator method: it does not exchange its operand's outcomes. */
    customNot(e: ast.UnaryExpression): boolean;
    /** A match whose arms cover every value of its target. */
    exhaustive(match: ast.MatchStatement | ast.MatchExpression): boolean;
}

interface LoopFrame {
    readonly node: AstNode;
    readonly body: number;
    readonly breaks: PathState[];
    readonly continues: PathState[];
    left: boolean;
}

interface BodyFrame {
    readonly returns: PathState[];
}

function isNestedFunction(node: AstNode): boolean {
    return ast.isLambdaExpression(node) || ast.isFunctionDeclaration(node) || ast.isFunctionDeclarationStatement(node);
}

function optionalChain(callee: ast.Expression): boolean {
    let current: ast.Expression | undefined = callee;
    while (current) {
        if (ast.isMemberAccess(current)) {
            if (current.isNullable) return true;
            current = current.expr;
        } else if (ast.isFunctionCall(current)) {
            if (current.isNullable) return true;
            current = current.expr;
        } else if (ast.isIndexAccess(current)) {
            current = current.expr;
        } else {
            return false;
        }
    }
    return false;
}

export class PathWalk {
    private readonly loops: LoopFrame[] = [];
    private readonly bodies: BodyFrame[] = [];

    constructor(protected readonly facts: PathFacts) {}

    /** A function body: its state where control falls off the end, and at each `return`. */
    body(block: ast.BlockStatement | undefined, expr: ast.Expression | undefined, entry: PathState): { end: PathState; returns: PathState[] } {
        const frame: BodyFrame = { returns: [] };
        this.bodies.push(frame);
        const end = block ? this.statements(block.statements, entry) : this.expression(expr, entry);
        this.bodies.pop();
        return { end, returns: frame.returns };
    }

    /** A statement in a reachable position that no path reaches. */
    protected unreachable(_stmt: ast.Statement): void {}

    /** A loop whose condition is always true and which nothing leaves. */
    protected loopNeverExits(_loop: ast.Statement): void {}

    /** A lambda or nested function value, created at `state`. */
    protected nested(_node: AstNode, state: PathState): PathState {
        return state;
    }

    statements(list: readonly ast.Statement[], entry: PathState): PathState {
        let state = entry;
        for (const stmt of list) {
            if (state === undefined) {
                if (!ast.isFunctionDeclarationStatement(stmt)) this.unreachable(stmt);
                return undefined;
            }
            state = this.statement(stmt, state);
        }
        return state;
    }

    private block(block: ast.BlockStatement | undefined, entry: PathState, reached: PathState): PathState {
        if (!block) return entry;
        if (entry === undefined) {
            const first = block.statements.find(s => !ast.isFunctionDeclarationStatement(s));
            if (reached !== undefined && first) this.unreachable(first);
            return undefined;
        }
        return this.statements(block.statements, entry);
    }

    statement(stmt: ast.Statement, state: PathState): PathState {
        if (state === undefined) return undefined;
        if (ast.isBlockStatement(stmt)) return this.statements(stmt.statements, state);
        if (ast.isExpressionStatement(stmt)) return this.expression(stmt.expr, state);
        if (ast.isReturnStatement(stmt)) {
            const after = this.expression(stmt.expr, state);
            if (after !== undefined) {
                this.bodies[this.bodies.length - 1]?.returns.push(after);
                const depth = this.bodies.length;
                this.loops.filter(l => l.body === depth).forEach(l => { l.left = true; });
            }
            return undefined;
        }
        if (ast.isBreakStatement(stmt)) {
            const loop = this.loops[this.loops.length - 1];
            if (loop) { loop.breaks.push(state); loop.left = true; }
            return undefined;
        }
        if (ast.isContinueStatement(stmt)) {
            this.loops[this.loops.length - 1]?.continues.push(state);
            return undefined;
        }
        if (ast.isIfStatement(stmt)) return this.ifStatement(stmt, state);
        if (ast.isMatchStatement(stmt)) {
            const after = this.expression(stmt.target, state);
            const arms = stmt.cases.map(c => {
                const entry = c.guard ? this.condition(c.guard, after)[0] : after;
                return this.block(c.body, entry, after);
            });
            return this.facts.exhaustive(stmt) ? joinPaths(...arms) : joinPaths(after, ...arms);
        }
        if (ast.isSelectStatement(stmt)) {
            let offers: PathState = state;
            for (const c of stmt.cases) {
                if (ast.isSelectRecvCase(c)) offers = this.expression(c.channel, offers);
                else if (ast.isSelectSendCase(c)) offers = this.expression(c.value, this.expression(c.channel, offers));
            }
            const arms = stmt.cases.map(c => this.block(c.bodyBlock, offers, offers));
            return stmt.cases.some(c => ast.isSelectDefaultCase(c)) ? joinPaths(...arms) : joinPaths(offers, ...arms);
        }
        if (ast.isWhileStatement(stmt)) {
            const [whenTrue, whenFalse] = this.condition(stmt.condition, state);
            const loop = this.loop(stmt, () => this.block(stmt.body, whenTrue, state));
            if (whenFalse === undefined && !loop.left) this.loopNeverExits(stmt);
            return joinPaths(whenFalse, ...loop.breaks);
        }
        if (ast.isDoWhileStatement(stmt)) {
            let whenFalse: PathState;
            const loop = this.loop(stmt, frame => {
                const end = this.statements(stmt.body.statements, state);
                const atCondition = joinPaths(end, ...frame.continues);
                whenFalse = atCondition === undefined ? undefined : this.condition(stmt.condition, atCondition)[1];
                return end;
            });
            if (whenFalse === undefined && this.facts.knownCondition(stmt.condition) === true && !loop.left) this.loopNeverExits(stmt);
            return joinPaths(whenFalse, ...loop.breaks);
        }
        if (ast.isForStatement(stmt)) {
            // An initializer that is not a declaration or an expression is refused (2.10.6) and takes no part in the paths
            const validInit = stmt.init && (ast.isVariableDeclarationStatement(stmt.init) || ast.isExpressionStatement(stmt.init));
            const start = validInit ? this.statement(stmt.init!, state) : state;
            const [whenTrue, whenFalse]: [PathState, PathState] = stmt.condition ? this.condition(stmt.condition, start) : [start, undefined];
            const loop = this.loop(stmt, frame => {
                const end = this.block(stmt.body, whenTrue, start);
                const atUpdate = joinPaths(end, ...frame.continues);
                if (stmt.update && atUpdate !== undefined) this.expression(stmt.update, atUpdate);
                return end;
            });
            if (whenFalse === undefined && start !== undefined && !loop.left) this.loopNeverExits(stmt);
            return joinPaths(whenFalse, ...loop.breaks);
        }
        if (ast.isForRangeIterator(stmt) || ast.isForEachIterator(stmt) || ast.isForEachTupleIterator(stmt)) {
            const parts = ast.isForRangeIterator(stmt) ? [stmt.start, stmt.end, stmt.step] : [stmt.collection];
            let start: PathState = state;
            for (const part of parts) start = this.expression(part, start);
            const loop = this.loop(stmt, () => this.block(stmt.body, start, start));
            return joinPaths(start, ...loop.breaks);
        }
        if (ast.isFunctionDeclarationStatement(stmt)) return this.nested(stmt, state);
        return this.children(stmt, state);
    }

    private loop(node: ast.Statement, run: (frame: LoopFrame) => PathState): LoopFrame {
        const frame: LoopFrame = { node, body: this.bodies.length, breaks: [], continues: [], left: false };
        this.loops.push(frame);
        run(frame);
        this.loops.pop();
        return frame;
    }

    private ifStatement(stmt: ast.IfStatement, state: PathState): PathState {
        const [whenTrue, whenFalse] = this.condition(stmt.condition, state);
        const results = [this.block(stmt.body, whenTrue, state)];
        if (stmt.elseIf.length > 0) {
            results.push(this.statement(stmt.elseIf[0], whenFalse));
        } else if (stmt.elseBody) {
            results.push(this.block(stmt.elseBody, whenFalse, state));
        } else {
            results.push(whenFalse);
        }
        return joinPaths(...results);
    }

    /** The states where a condition is true and where it is false. */
    condition(e: ast.Expression | undefined, state: PathState): [PathState, PathState] {
        if (state === undefined || !e) return [state, state];
        if (ast.isBinaryExpression(e) && e.op === '&&') {
            const [leftTrue, leftFalse] = this.condition(e.left, state);
            const [rightTrue, rightFalse] = this.condition(e.right, leftTrue);
            return [rightTrue, joinPaths(leftFalse, rightFalse)];
        }
        if (ast.isBinaryExpression(e) && e.op === '||') {
            const [leftTrue, leftFalse] = this.condition(e.left, state);
            const [rightTrue, rightFalse] = this.condition(e.right, leftFalse);
            return [joinPaths(leftTrue, rightTrue), rightFalse];
        }
        if (ast.isUnaryExpression(e) && e.op === '!' && !this.facts.customNot(e)) {
            const [t, f] = this.condition(e.expr, state);
            return [f, t];
        }
        const after = this.expression(e, state);
        const known = this.facts.knownCondition(e);
        if (known === true) return [after, undefined];
        if (known === false) return [undefined, after];
        return [after, after];
    }

    expression(e: AstNode | undefined, state: PathState): PathState {
        if (!e || state === undefined) return state;
        if (isNestedFunction(e)) return this.nested(e, state);
        if (ast.isThrowExpression(e)) {
            const after = this.expression(e.expr, state);
            if (after !== undefined) this.loops.forEach(l => { l.left = true; });
            return undefined;
        }
        if (ast.isUnreachableExpression(e)) return undefined;
        // `process.exit(code)` never returns (3.1.23)
        if (ast.isProcessStaticCall(e) && e.member === 'exit') {
            let after: PathState = state;
            for (const arg of e.args) after = this.expression(arg, after);
            if (after !== undefined) this.loops.forEach(l => { l.left = true; });
            return undefined;
        }
        if (ast.isFunctionCall(e)) {
            const callee = this.expression(e.expr, state);
            let after = callee;
            for (const arg of e.args) after = this.expression(arg, after);
            if (optionalChain(e.expr) || e.isNullable) after = joinPaths(callee, after);
            if (after !== undefined && this.facts.neverCall(e)) {
                this.loops.forEach(l => { l.left = true; });
                return undefined;
            }
            return after;
        }
        if (ast.isBinaryExpression(e) && (e.op === '&&' || e.op === '||')) {
            const [t, f] = this.condition(e, state);
            return joinPaths(t, f);
        }
        if (ast.isBinaryExpression(e) && e.op === '??') {
            const left = this.expression(e.left, state);
            return joinPaths(left, this.expression(e.right, left));
        }
        if (ast.isConditionalExpression(e)) {
            const results: PathState[] = [];
            let rest: PathState = state;
            e.conditions.forEach((condition, i) => {
                const [t, f] = this.condition(condition, rest);
                results.push(this.expression(e.thens[i], t));
                rest = f;
            });
            results.push(e.elseExpr ? this.expression(e.elseExpr, rest) : rest);
            return joinPaths(...results);
        }
        if (ast.isMatchExpression(e)) {
            const after = this.expression(e.target, state);
            const arms = e.cases.map(c => this.expression(c.body, c.guard ? this.condition(c.guard, after)[0] : after));
            if (e.defaultExpr) arms.push(this.expression(e.defaultExpr, after));
            return e.defaultExpr || this.facts.exhaustive(e) ? joinPaths(...arms) : joinPaths(after, ...arms);
        }
        if (ast.isDoExpression(e)) {
            const { end, returns } = this.body(e.body, undefined, state);
            return joinPaths(end, ...returns);
        }
        if (ast.isChannelBuilderExpression(e)) {
            const target = this.expression(e.target, state);
            if (e.block) return this.expression(e.block, target);
            return this.expression(e.expr, target);
        }
        if (ast.isWhenExpression(e)) {
            const handle = this.expression(e.handle, state);
            return this.nested(e, handle);
        }
        if (ast.isSelectExpression(e)) {
            let offers: PathState = state;
            for (const c of e.cases) {
                if (ast.isSelectRecvCase(c)) offers = this.expression(c.channel, offers);
                else if (ast.isSelectSendCase(c)) offers = this.expression(c.value, this.expression(c.channel, offers));
            }
            const arms = e.cases.map(c => this.expression(c.body, offers));
            e.defaults.forEach(d => arms.push(this.expression(d, offers)));
            return e.defaults.length > 0 ? joinPaths(...arms) : joinPaths(offers, ...arms);
        }
        return this.children(e, state);
    }

    protected children(node: AstNode, state: PathState): PathState {
        let current = state;
        for (const child of AstUtils.streamContents(node)) {
            if (ast.isDataType(child)) continue;
            current = this.expression(child, current);
        }
        return current;
    }
}
