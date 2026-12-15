import {AstNode, AstUtils} from 'langium';
import * as ast from '../generated/ast.js';
import {isFlowFunction, type FlowFunction} from './call-targets.js';
import type {TypeCTypeUtils} from '../typing/type-utils.js';
import {TypeKind, type TypeDescription} from '../typing/type-c-types.js';

type Facts = ReadonlyMap<ast.InstanceCheckExpression, boolean>;
interface Paths { normal?: Facts; returns?: Facts; breaks?: Facts; continues?: Facts; }
export interface ReachableInstanceEvents {
    readonly calls: ReadonlySet<ast.FunctionCall>;
    /** The `new` expressions reached: an instance of a generic class has its methods as instances. */
    readonly news: ReadonlySet<ast.NewExpression>;
    readonly casts: ReadonlySet<ast.TypeCastExpression>;
    /** The foreach loops reached, whose sources are checked for each instance (2.10.7). */
    readonly foreachs: ReadonlySet<ast.ForEachIterator>;
    /** The select send arms reached, whose messages are checked for each instance (3.10.3). */
    readonly selectSends: ReadonlySet<ast.SelectSendCase>;
    /** Unsupported constructs retain all possible events and mark the traversal incomplete. */
    readonly complete: boolean;
}
const join = (...states: (Facts | undefined)[]): Facts | undefined => {
    const live = states.filter((state): state is Facts => state !== undefined);
    if (!live.length) return undefined;
    return new Map([...live[0]].filter(([key,value]) => live.every(state => state.get(key) === value)));
};
const merge = (...paths: Paths[]): Paths => ({normal:join(...paths.map(p=>p.normal)),
    returns:join(...paths.map(p=>p.returns)), breaks:join(...paths.map(p=>p.breaks)),
    continues:join(...paths.map(p=>p.continues))});
const same = (a: Facts, b: Facts): boolean => a.size === b.size && [...a].every(([key,value])=>b.get(key)===value);

/**
 * Shared execution reachability for instance obligations and expansion edges.
 * Facts range over source predicates, never growing concrete instantiations. Loop
 * heads monotonically lose facts until stable; no iteration/depth cutoff approves a
 * path. Unknown decisions retain both successors. This does not infer permissions.
 */
export function reachableInstanceEvents(fn: FlowFunction,
    bindings: ReadonlyMap<ast.GenericType, TypeDescription>,
    typeOf: (node: AstNode)=>TypeDescription, utils: TypeCTypeUtils,
    excludesMembership?: (source: TypeDescription, target: TypeDescription)=>boolean): ReachableInstanceEvents {
    const calls = new Set<ast.FunctionCall>(), casts = new Set<ast.TypeCastExpression>(), foreachs = new Set<ast.ForEachIterator>();
    const selectSends = new Set<ast.SelectSendCase>();
    const news = new Set<ast.NewExpression>();
    const body = fn.body ?? fn.expr;
    let complete = true;
    const predicates = body ? [body,...AstUtils.streamAllContents(body)].filter(ast.isInstanceCheckExpression) : [];
    const specialize = (node: AstNode) => utils.substituteGenericBindings(typeOf(node),bindings);
    const declaredSource = (expr: ast.Expression) => ast.isQualifiedReference(expr) && expr.reference?.ref
        ? specialize(expr.reference.ref) : undefined;
    const decide = (expr: ast.Expression, state: Facts): boolean | undefined => {
        if (ast.isTrueBooleanLiteral(expr)) return true;
        if (ast.isFalseBooleanLiteral(expr)) return false;
        if (!ast.isInstanceCheckExpression(expr)) return undefined;
        if (state.has(expr)) return state.get(expr);
        // A declaration's type survives reassignment. Positional provider narrowing
        // alone is not proof that a mutable value still satisfies an earlier test.
        const source = declaredSource(expr.left);
        if (!source) return undefined;
        if (excludesMembership?.(source,specialize(expr.destType))) return false;
        const decision = utils.decideTypeTest(source,specialize(expr.destType));
        if (decision.kind === 'unresolved') complete = false;
        return decision.kind === 'decided' ? decision.value : undefined;
    };
    const assume = (expr: ast.Expression, state: Facts, value: boolean): Facts => {
        if (!ast.isInstanceCheckExpression(expr) || !ast.isQualifiedReference(expr.left)) return state;
        const ref = expr.left.reference?.ref;
        if (!ref) return state;
        const next = new Map(state);
        for (const predicate of predicates) {
            if (!ast.isQualifiedReference(predicate.left) || predicate.left.reference?.ref !== ref) continue;
            const equality = utils.areTypesEqual(specialize(expr.destType),specialize(predicate.destType));
            if (equality.success && !equality.incomplete) next.set(predicate,value);
        }
        return next;
    };
    const sequence = (nodes: readonly (AstNode | undefined)[], state: Facts): Paths => {
        let out: Paths = {normal:state};
        for (const node of nodes) {
            if (!out.normal) break;
            const next = visit(node,out.normal);
            out = merge({...out,normal:undefined},next);
        }
        return out;
    };
    const branch = (expr: ast.Expression, state: Facts): {yes?: Facts; no?: Facts; abrupt: Paths} => {
        if (ast.isUnaryExpression(expr) && expr.op === '!' && ast.isExpression(expr.expr) &&
            utils.resolveDeepIfReference(utils.accessType(specialize(expr.expr))).kind === TypeKind.Bool) {
            const inner = branch(expr.expr,state);
            return {yes:inner.no,no:inner.yes,abrupt:inner.abrupt};
        }
        if (ast.isBinaryExpression(expr) && (expr.op === '&&' || expr.op === '||')) {
            const left = branch(expr.left,state), gate = expr.op === '&&' ? left.yes : left.no;
            const right = gate ? branch(expr.right,gate) : {abrupt:{}};
            return expr.op === '&&'
                ? {yes:right.yes,no:join(left.no,right.no),abrupt:merge(left.abrupt,right.abrupt)}
                : {yes:join(left.yes,right.yes),no:right.no,abrupt:merge(left.abrupt,right.abrupt)};
        }
        const evaluated = ast.isInstanceCheckExpression(expr) ? visit(expr.left,state) : visit(expr,state);
        const live = evaluated.normal;
        const value = live && decide(expr,live);
        return {yes:live && value !== false ? assume(expr,live,true) : undefined,
            no:live && value !== true ? assume(expr,live,false) : undefined,
            abrupt:{...evaluated,normal:undefined}};
    };
    const alternatives = (conditions: readonly ast.Expression[], arms: readonly AstNode[],
        fallback: AstNode | undefined, state: Facts): Paths => {
        let rest: Facts | undefined = state, out: Paths = {};
        for (let i=0; i<conditions.length && rest; i++) {
            const selected = branch(conditions[i],rest);
            out = merge(out,selected.abrupt,selected.yes ? visit(arms[i],selected.yes) : {});
            rest = selected.no;
        }
        return merge(out,rest ? visit(fallback,rest) : {});
    };
    const loop = (entry: Facts, condition: ast.Expression | undefined, block: ast.BlockStatement,
        update?: ast.Expression, bodyFirst=false, mayFinish=false): Paths => {
        let head = entry;
        for (;;) {
            const test = bodyFirst ? {yes:head,no:undefined,abrupt:{}} : condition
                ? branch(condition,head) : {yes:head,no:mayFinish ? head : undefined,abrupt:{}};
            const iteration = test.yes ? visit(block,test.yes) : {};
            const back = join(iteration.normal,iteration.continues);
            const updated = back ? visit(update,back) : {};
            const tail = bodyFirst && updated.normal && condition ? branch(condition,updated.normal)
                : {yes:updated.normal,no:undefined,abrupt:{}};
            const next = join(head,tail.yes)!;
            if (same(head,next)) return {
                normal:join(test.no,tail.no,iteration.breaks),
                returns:join(test.abrupt.returns,iteration.returns,updated.returns,tail.abrupt.returns)
            };
            head = next;
        }
    };
    const visit = (node: AstNode | undefined, state: Facts): Paths => {
        if (!node || isFlowFunction(node) || ast.isFunctionDeclarationStatement(node) || ast.isTypeDeclaration(node)) return {normal:state};
        if (ast.isBlockStatement(node)) return sequence(node.statements,state);
        if (ast.isExpressionStatement(node)) return visit(node.expr,state);
        if (ast.isVariableDeclarationStatement(node)) return sequence(node.declarations.variables,state);
        if (ast.isVariableDeclaration(node)) return visit(node.initializer,state);
        if (ast.isIfStatement(node)) return alternatives([node.condition,...node.elseIf.map(n=>n.condition)],
            [node.body,...node.elseIf.map(n=>n.body)],node.elseBody,state);
        if (ast.isConditionalExpression(node)) return alternatives(node.conditions,node.thens,node.elseExpr,state);
        if (ast.isWhileStatement(node)) return loop(state,node.condition,node.body);
        if (ast.isDoWhileStatement(node)) return loop(state,node.condition,node.body,undefined,true);
        if (ast.isForStatement(node)) {
            const start = visit(node.init,state);
            return merge({...start,normal:undefined},start.normal ? loop(start.normal,node.condition,node.body,node.update) : {});
        }
        if (ast.isForEachIterator(node) || ast.isForRangeIterator(node)) {
            const start = sequence(ast.isForEachIterator(node) ? [node.collection] : [node.start,node.end,node.step],state);
            if (ast.isForEachIterator(node) && start.normal) foreachs.add(node);
            return merge({...start,normal:undefined},start.normal ? loop(start.normal,undefined,node.body,undefined,false,true) : {});
        }
        if (ast.isReturnStatement(node)) {
            const value = visit(node.expr,state);
            return {...value,normal:undefined,returns:join(value.normal,value.returns)};
        }
        if (ast.isBreakStatement(node)) return {breaks:state};
        if (ast.isContinueStatement(node)) return {continues:state};
        if (ast.isDoExpression(node)) {
            const value = visit(node.body,state);
            return {...value,normal:join(value.normal,value.returns),returns:undefined};
        }
        if (ast.isThrowExpression(node) || ast.isUnreachableExpression(node)) {
            const value = ast.isThrowExpression(node) ? visit(node.expr,state) : {};
            return {...value,normal:undefined};
        }
        if (ast.isBinaryExpression(node) && (node.op === '&&' || node.op === '||')) {
            const value = branch(node,state);
            return {...value.abrupt,normal:join(value.yes,value.no)};
        }
        if (ast.isBinaryExpression(node) && node.op === '??') {
            const left = visit(node.left,state);
            if (!left.normal) return left;
            const type = declaredSource(node.left);
            const side = type ? utils.coalescingSide(type) : 'both';
            const right = side !== 'left' ? visit(node.right,left.normal) : {};
            return merge({...left,normal:side === 'right' ? undefined : left.normal},right);
        }
        if (ast.isFunctionCall(node)) {
            const args = sequence([node.expr,...node.args],state);
            if (args.normal) calls.add(node);
            const terminates = args.normal && utils.resolveDeepIfReference(specialize(node)).kind === TypeKind.Never;
            return {...args,normal:args.normal && !terminates ? new Map() : undefined};
        }
        if (ast.isTypeCastExpression(node)) {
            const value = visit(node.left,state);
            if (value.normal) casts.add(node);
            return value;
        }
        if (ast.isInstanceCheckExpression(node)) return visit(node.left,state);
        if (ast.isBinaryExpression(node)) {
            const value = sequence([node.left,node.right],state);
            return {...value,normal:value.normal ? new Map() : undefined};
        }
        if (ast.isUnaryExpression(node) || ast.isPostfixOp(node)) {
            const value = visit(node.expr,state);
            return {...value,normal:value.normal ? new Map() : undefined};
        }
        if (ast.isSelectSendCase(node)) selectSends.add(node);
        if (ast.isNewExpression(node)) news.add(node);
        const children = [...AstUtils.streamContents(node)];
        if (!children.length || ast.isQualifiedReference(node)) return {normal:state};
        // Unknown evaluation forms cannot establish termination or retain witnesses.
        // Visit each possible child independently, including every possible exit.
        complete = false;
        return merge({normal:new Map()},...children.map(child=>visit(child,new Map())));
    };
    if (body) visit(body,new Map());
    return {calls,casts,foreachs,selectSends,news,complete};
}
