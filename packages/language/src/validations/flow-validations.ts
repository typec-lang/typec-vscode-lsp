import { AstNode, AstUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import { WarningCode } from "../codes/warnings.js";
import * as ast from "../generated/ast.js";
import { enclosing, isReturnOwner } from "../enclosing.js";
import { TypeCServices } from "../type-c-module.js";
import { GlobalReads, globalUnitName, globalUnitOf, isGlobalDeclaration, type GlobalUnit } from "../flow/global-reads.js";
import { addPath, EMPTY_PATH, PathFacts, PathState, PathWalk } from "../flow/path-walk.js";
import { MatchArm, MatchCoverage } from "../flow/match-coverage.js";
import { PatternChecks } from "./pattern-checks.js";
import { isArrayType, isConstType, isErrorType, isFunctionType, isGenericType, isNeverType, isNullableType, isStructType, isTupleType, TypeDescription, TypeKind } from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/**
 * Checks that follow every path through a body (spec 2.5.8, 2.5.10, 3.1.17.1, 3.5.3, 3.6):
 * missing returns, coroutines that reach their end, never functions that finish, and the
 * initialization of instance fields in `init`.
 */
/**
 * An array pattern with a rest out of place (pattern.bad-rest, 2.9.24) has no length to match by;
 * a struct pattern still names its fields, so it keeps its place in coverage, as in the compiler.
 */
function misplacedRest(node: AstNode): boolean {
    return ast.isArrayPattern(node) && (node.badRests.length > 0 || node.strayItems.length > 0);
}

/** Pattern errors that leave an arm with no shape to match by. */
const SHAPELESS_PATTERN = new Set<string>([ErrorCode.TC_PATTERN_CONSTRUCTOR_ARITY, ErrorCode.TC_PATTERN_BAD_REST]);

export class TypeCFlowValidator extends TypeCTypedValidation {
    constructor(private readonly services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            FunctionDeclaration: [this.checkFunctionCompletion, this.checkRecursiveResult, this.checkBodyWarnings],
            ClassMethod: [this.checkMethodCompletion, this.checkRecursiveResult, this.checkBodyWarnings],
            LambdaExpression: [this.checkLambdaCompletion, this.checkBodyWarnings],
            ClassType: this.checkFieldInitialization,
            VariableDeclSingle: this.checkGlobalOrder,
            MatchExpression: this.checkMatchExpression,
            MatchStatement: this.checkMatchStatement,
            ForEachTupleIterator: [this.checkIteratorNames, this.checkTupleIterator],
            ForEachIterator: this.checkSingleIterator,
            VariableDeclArrayDestructuring: [this.checkDestructuring, this.checkGlobalOrder],
            VariableDeclStructDestructuring: [this.checkDestructuring, this.checkGlobalOrder],
            VariableDeclTupleDestructuring: [this.checkDestructuring, this.checkGlobalOrder],
            MemberAccess: this.checkTupleOperand,
            IndexAccess: this.checkTupleOperand,
            TypeCastExpression: this.checkTupleOperand,
            InstanceCheckExpression: this.checkTupleOperand,
            BinaryExpression: this.checkTupleOperand,
            UnaryExpression: this.checkTupleOperand,
            FunctionCall: [this.checkTupleBranch, this.checkTupleArguments],
            ReturnStatement: this.checkTupleDoReturn,
            IfStatement: this.checkAssignmentCondition,
            WhileStatement: this.checkAssignmentCondition,
            DoWhileStatement: this.checkAssignmentCondition,
            ForStatement: this.checkAssignmentCondition,
            ImplementationMethodDecl: this.checkBodyWarnings,
        };
    }

    protected facts(): PathFacts {
        return {
            neverCall: call => isNeverType(this.typeUtils.resolveIfReference(this.typeProvider.getType(call))) && !this.neverByInference(call),
            knownCondition: e => this.services.validation.TypeSystemValidator.knownCondition(e),
            customNot: e => this.services.validation.TypeSystemValidator.isCustomNot(e),
            exhaustive: match => this.matchIsExhaustive(match),
        };
    }

    /**
     * A call whose result is `never` only because a type parameter was inferred as `never` (an
     * argument that gives it nothing): its function does not end the path (3.5.3).
     */
    private neverByInference(call: ast.Expression): boolean {
        if (!ast.isFunctionCall(call)) return false;
        const callee = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr));
        return isFunctionType(callee) && isGenericType(this.typeUtils.resolveIfReference(callee.returnType));
    }

    private coverage(match: ast.MatchStatement | ast.MatchExpression) {
        const invalid = this.invalidArms(match);
        const arms: MatchArm[] = match.cases.map((c, i) => ({ patterns: [c.pattern, ...c.morePatterns], guard: c.guard, invalid: invalid.has(i) }));
        return new MatchCoverage(this.typeProvider, this.typeUtils).check(match.target, arms, ast.isMatchExpression(match) && !!match.defaultExpr);
    }

    /**
     * The arms whose patterns have no shape to match by (a constructor given the wrong number of
     * patterns, an array rest out of place): they take no part in coverage, as in the compiler.
     */
    private invalidArms(match: ast.MatchStatement | ast.MatchExpression): Set<number> {
        const invalid = new Set<number>();
        const ref = ast.isQualifiedReference(match.target) ? match.target.reference?.ref : undefined;
        const subject = ref && (ast.isFunctionParameter(ref) || ast.isVariableDeclaration(ref)) ? this.typeProvider.getType(ref) : this.typeProvider.getType(match.target);
        if (isErrorType(subject)) return invalid;
        match.cases.forEach((arm, i) => {
            const checks = new PatternChecks(this.typeProvider, this.typeUtils, (severity, _message, info) => {
                if (severity === 'error' && SHAPELESS_PATTERN.has(String(info.code))) invalid.add(i);
            });
            checks.arm([arm.pattern, ...arm.morePatterns], subject);
            if (arm.notPatternOp || [arm.pattern, ...arm.morePatterns].some(p => p && AstUtils.streamAst(p).some(misplacedRest))) invalid.add(i);
        });
        return invalid;
    }

    private matchIsExhaustive(match: ast.MatchStatement | ast.MatchExpression): boolean {
        return this.coverage(match)?.exhaustive ?? true;
    }

    private checkMatchTarget(node: ast.MatchStatement | ast.MatchExpression, accept: ValidationAcceptor): void {
        if (this.isTupleValue(node.target)) {
            accept('error', 'A tuple result is taken apart at once: write let (a, b) = …', { node: node.target, code: ErrorCode.TC_TUPLE_NOT_DESTRUCTURED });
        }
    }

    private checkPatterns(node: ast.MatchStatement | ast.MatchExpression, accept: ValidationAcceptor): void {
        const ref = ast.isQualifiedReference(node.target) ? node.target.reference?.ref : undefined;
        const subject = ref && (ast.isFunctionParameter(ref) || ast.isVariableDeclaration(ref)) ? this.typeProvider.getType(ref) : this.typeProvider.getType(node.target);
        if (isErrorType(subject)) return;
        const checks = new PatternChecks(this.typeProvider, this.typeUtils, accept);
        for (const arm of node.cases) checks.arm([arm.pattern, ...arm.morePatterns], subject);
    }

    checkIteratorNames = (node: ast.ForEachTupleIterator, accept: ValidationAcceptor): void => {
        new PatternChecks(this.typeProvider, this.typeUtils, accept).iteratorNames(node.vars);
    };

    /** 2.10.7.3: `foreach (a, b) in …` takes apart a tuple of as many elements. */
    checkTupleIterator = (node: ast.ForEachTupleIterator, accept: ValidationAcceptor): void => {
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.collection));
        if (isErrorType(type)) return;
        if (!isTupleType(type) || type.elementTypes.length !== node.vars.length) {
            const count = isTupleType(type) ? `${type.elementTypes.length} values` : `one '${type.toString()}' value`;
            accept('error', `foreach takes apart ${node.vars.length} names, but each step gives ${count}`,
                { node: node.collection, code: ErrorCode.TC_TUPLE_ARITY });
        }
    };

    /** A tuple result is taken apart into one name per value (2.5.7). */
    checkSingleIterator = (node: ast.ForEachIterator, accept: ValidationAcceptor): void => {
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node.collection));
        if (isTupleType(type)) {
            accept('error', `Each step gives ${type.elementTypes.length} values: take them apart with foreach (a, b, …)`,
                { node: node.collection, code: ErrorCode.TC_TUPLE_ARITY });
        }
    };

    /** 2.5.7: a tuple result is taken apart at once, never used as one value. */
    checkTupleOperand = (node: ast.MemberAccess | ast.IndexAccess | ast.TypeCastExpression | ast.InstanceCheckExpression |
        ast.BinaryExpression | ast.UnaryExpression, accept: ValidationAcceptor): void => {
        const operands: (ast.Expression | undefined)[] = ast.isMemberAccess(node) || ast.isIndexAccess(node) || ast.isUnaryExpression(node) ? [node.expr]
            : ast.isBinaryExpression(node) ? (ASSIGNMENT_OPS.has(node.op) ? [] : [node.left, node.right])
            : [node.left];
        for (const operand of operands) {
            if (!operand || !this.isTupleValue(operand)) continue;
            accept('error', 'A tuple result is taken apart at once: write let (a, b) = …', { node: operand, code: ErrorCode.TC_TUPLE_NOT_DESTRUCTURED });
        }
    };

    /** 2.5.7: a call giving a tuple stands as a branch of `if` or `match` only where that branch is the function's result. */
    checkTupleBranch = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const parent = node.$container;
        const branch = (ast.isConditionalExpression(parent) && (parent.thens.includes(node) || parent.elseExpr === node)) ||
            (ast.isMatchCaseExpression(parent) && parent.body === node) || (ast.isMatchExpression(parent) && parent.defaultExpr === node);
        if (!branch || isTailPosition(node) || !this.isTupleValue(node)) return;
        accept('error', "A tuple value stands only where it is the function's result: this branch's value is kept",
            { node, code: ErrorCode.TC_TUPLE_MISPLACED_VALUE });
    };

    /** 2.5.7: a `do` returns a tuple only where the `do` itself is the function's result. */
    checkTupleDoReturn = (node: ast.ReturnStatement, accept: ValidationAcceptor): void => {
        if (!node.expr) return;
        const owner = enclosing(node.$container, isReturnOwner);
        if (!ast.isDoExpression(owner) || isTailPosition(owner) || !this.isTupleValue(node.expr)) return;
        accept('error', "A tuple value stands only where it is the function's result: this 'do' value is kept",
            { node: node.expr, code: ErrorCode.TC_TUPLE_MISPLACED_VALUE });
    };

    /** 2.5.7: a tuple result is not passed as an argument. */
    checkTupleArguments = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        for (const arg of node.args ?? []) {
            if (ast.isFunctionCall(arg) && this.isTupleValue(arg)) {
                accept('error', 'A tuple result is taken apart at once: write let (a, b) = … before passing its values', { node: arg, code: ErrorCode.TC_TUPLE_NOT_DESTRUCTURED });
            }
        }
    };

    private isTupleValue(e: ast.Expression): boolean {
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(e));
        return isTupleType(type) || (isNullableType(type) && isTupleType(this.typeUtils.resolveDeepIfReference(type.baseType)));
    }

    /** 2.10.2: a spread is last and single; the value has the kind the destructuring takes apart, and is not nullable. */
    checkDestructuring = (node: ast.VariableDeclArrayDestructuring | ast.VariableDeclStructDestructuring | ast.VariableDeclTupleDestructuring,
        accept: ValidationAcceptor): void => {
        const spreads = node.elements.filter(e => e.isSpread);
        if (spreads.length > 1 || (spreads.length === 1 && node.elements[node.elements.length - 1] !== spreads[0])) {
            accept('error', 'A spread in a destructuring comes last, once', { node: spreads[spreads.length - 1], code: ErrorCode.TC_DESTRUCTURE_MISPLACED_SPREAD });
        }
        if (!node.initializer || ast.isYieldExpression(node.initializer)) return;
        // A tuple destructuring's annotation is itself the error (tuple.misplaced-type): nothing is judged against it.
        if (ast.isVariableDeclTupleDestructuring(node) && node.annotation) return;
        const source = node.annotation ?? node.initializer;
        let type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(source));
        while (isConstType(type)) type = this.typeUtils.resolveDeepIfReference(type.baseType);
        if (isErrorType(type) || type.kind === TypeKind.Any || type.kind === TypeKind.Unset || type.kind === TypeKind.Generic) return;
        const fits = ast.isVariableDeclArrayDestructuring(node) ? isArrayType(type)
            : ast.isVariableDeclStructDestructuring(node) ? isStructType(type)
            : isTupleType(type);
        if (fits) return;
        if (ast.isVariableDeclTupleDestructuring(node) && isNullableType(type) && isTupleType(this.typeUtils.resolveDeepIfReference(type.baseType))) {
            accept('error', "A tuple result cannot be optional: '?.' and '?()' make it nullable", { node: node.initializer, code: ErrorCode.TC_TUPLE_MISPLACED_TYPE });
            return;
        }
        const kind = ast.isVariableDeclArrayDestructuring(node) ? 'an array' : ast.isVariableDeclStructDestructuring(node) ? 'a struct' : 'a tuple result';
        accept('error', `This destructuring takes apart ${kind}, not a value of type '${type.toString()}'`,
            { node: node.initializer, code: ErrorCode.TC_DESTRUCTURE_WRONG_KIND });
    };

    checkMatchStatement = (node: ast.MatchStatement, accept: ValidationAcceptor): void => {
        this.checkMatchTarget(node, accept);
        this.checkPatterns(node, accept);
        const coverage = this.coverage(node);
        // A match with no arm is a syntax error (2.11): it is not also not exhaustive.
        if (coverage && !coverage.exhaustive && node.cases.length > 0) {
            accept('warning', 'Match statement is not exhaustive: when no arm matches, execution continues after it',
                { node, property: 'target', code: WarningCode.TC_MATCH_STMT_NON_EXHAUSTIVE });
        }
        coverage?.unreachable.forEach(index => this.reportUnreachableArm(node.cases[index], accept));
    };

    /** 2.11.6: a match expression covers every value of its target. */
    checkMatchExpression = (node: ast.MatchExpression, accept: ValidationAcceptor): void => {
        this.checkMatchTarget(node, accept);
        this.checkPatterns(node, accept);
        const coverage = this.coverage(node);
        // A match with no arm is a syntax error (2.11): it is not also not exhaustive.
        if (coverage && !coverage.exhaustive && (node.cases.length > 0 || node.defaultExpr)) {
            accept('error', 'Match expression is not exhaustive: add the missing cases or a catch-all arm',
                { node, property: 'target', code: ErrorCode.TC_MATCH_NON_EXHAUSTIVE });
        }
        coverage?.unreachable.forEach(index => this.reportUnreachableArm(node.cases[index], accept));
        if (coverage?.defaultUnreachable && node.defaultExpr) {
            accept('warning', 'All cases are already covered; the catch-all arm is unreachable',
                { node: node.defaultExpr, code: WarningCode.TC_UNREACHABLE_DEFAULT });
        }
    };

    private reportUnreachableArm(arm: ast.MatchCaseExpression | ast.MatchCaseStatement, accept: ValidationAcceptor): void {
        accept('warning', 'Earlier arms already cover every value this arm matches', { node: arm.pattern, code: WarningCode.TC_UNREACHABLE_DEFAULT });
    }

    /** 3.5.3, 3.6: statements no path reaches, and loops that nothing leaves. */
    checkBodyWarnings = (node: ast.FunctionDeclaration | ast.ClassMethod | ast.LambdaExpression | ast.ImplementationMethodDecl, accept: ValidationAcceptor): void => {
        if (!node.body) return;
        const walk = new WarningWalk(this.facts());
        walk.body(node.body, undefined, EMPTY_PATH);
        for (const stmt of walk.unreachableStatements) {
            accept('warning', 'Unreachable code detected', { node: stmt, code: WarningCode.TC_UNREACHABLE_CODE });
        }
        for (const loop of walk.endlessLoops) {
            accept('warning', 'This loop never exits: its condition is always true and nothing leaves it',
                { node: loop, property: 'kind', code: WarningCode.TC_INFINITE_LOOP });
        }
        if (AstUtils.getDocument(node).parseResult.parserErrors.length > 0) return;
        // An unreachable statement is judged too: it breaks both rules (3.5.3, 2.10.3).
        const visit = (n: AstNode): void => {
            if (ast.isLambdaExpression(n) || ast.isFunctionDeclaration(n)) return;
            if (ast.isExpressionStatement(n)) this.checkUnusedValue(n, accept);
            for (const child of AstUtils.streamContents(n)) visit(child);
        };
        visit(node.body);
    };

    /** 2.10.3: a statement is evaluated for its effect; any other value is discarded. */
    private checkUnusedValue(node: ast.ExpressionStatement, accept: ValidationAcceptor): void {
        const e = node.expr;
        if (!e || hasEffect(e) || STATEMENT_START.test(node.$cstNode?.text ?? '')) return;
        accept('warning', 'This statement computes a value only to discard it', { node: e, code: WarningCode.TC_UNUSED_VALUE });
    }

    /** 2.9.24: a condition that assigns a constant is decided before it runs; `==` was most likely meant. */
    checkAssignmentCondition = (node: ast.IfStatement | ast.WhileStatement | ast.DoWhileStatement | ast.ForStatement, accept: ValidationAcceptor): void => {
        const condition = node.condition;
        if (!ast.isBinaryExpression(condition) || condition.op !== '=' || !isConstantValue(condition.right)) return;
        accept('warning', "This condition assigns a constant, so it is decided before it runs: '==' compares",
            { node: condition, code: WarningCode.TC_ASSIGNMENT_CONDITION });
    };

    private fallsOff(body: ast.BlockStatement): boolean {
        return new PathWalk(this.facts()).body(body, undefined, EMPTY_PATH).end !== undefined;
    }

    checkFunctionCompletion = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        if (!node.body || node.expr) return;
        if (node.fnType === 'cfn') {
            this.checkCoroutineCompletion(node, node.body, accept);
            return;
        }
        this.checkCompletion(node, node.header.returnType, node.body, accept);
    };

    checkMethodCompletion = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        if (node.expr || !node.method?.header) return;
        if (!node.body) { this.checkEmptyCompletion(node, node.method.header.returnType, accept); return; }
        if (node.method.isCoroutine) {
            this.checkCoroutineCompletion(node, node.body, accept);
            return;
        }
        this.checkCompletion(node, node.method.header.returnType, node.body, accept);
    };

    checkLambdaCompletion = (node: ast.LambdaExpression, accept: ValidationAcceptor): void => {
        if (!node.body || node.expr) return;
        if (node.fnType === 'cfn') {
            this.checkCoroutineCompletion(node, node.body, accept);
            return;
        }
        this.checkCompletion(node, node.header?.returnType, node.body, accept);
    };

    /** A method declared without a body has an empty body: a result that is not void is not returned. */
    private checkEmptyCompletion(node: AstNode, declared: ast.DataType | undefined, accept: ValidationAcceptor): void {
        if (!declared) return;
        const result = this.typeProvider.getType(declared);
        if (isErrorType(result)) return;
        const resolved = this.typeUtils.resolveDeepIfReference(result);
        if (resolved.kind === TypeKind.Void) return;
        if (isNeverType(resolved)) {
            accept('error', 'A never function cannot fall through: every path ends in throw, unreachable or a never call',
                { node, code: ErrorCode.TC_FUNCTION_NEVER_RETURNS });
            return;
        }
        accept('error', 'Not all code paths return a value', { node, code: ErrorCode.TC_MISSING_RETURN });
    }

    /** 2.5.10: every path that reaches the end of a coroutine's body ends with `return`. */
    private checkCoroutineCompletion(node: AstNode, body: ast.BlockStatement, accept: ValidationAcceptor): void {
        if (!this.fallsOff(body)) return;
        accept('error', "A path reaches the end of this coroutine's body: end it with 'return'",
            { node, code: ErrorCode.TC_CFN_FALL_OFF_END });
    }

    /** 2.5.8, 3.6: a function whose result is not void returns a value on every path; a never function does not finish. */
    private checkCompletion(node: AstNode, declared: ast.DataType | undefined, body: ast.BlockStatement, accept: ValidationAcceptor): void {
        const result: TypeDescription = declared ? this.typeProvider.getType(declared) : this.inferReturnTypeFromBody(body);
        if (isErrorType(result)) return;
        const resolved = this.typeUtils.resolveDeepIfReference(result);
        if (resolved.kind === TypeKind.Void) return;
        if (!declared && isNeverType(resolved)) return;
        if (!this.fallsOff(body)) return;
        if (isNeverType(resolved)) {
            accept('error', 'A never function cannot fall through: every path ends in throw, unreachable or a never call',
                { node, code: ErrorCode.TC_FUNCTION_NEVER_RETURNS });
            return;
        }
        accept('error', 'Not all code paths return a value', { node, code: ErrorCode.TC_MISSING_RETURN });
    }

    /**
     * 2.5.1: a function whose result is inferred cannot reach itself through functions whose
     * results are inferred too, or through a global whose type is inferred from a call of it;
     * `-> const` alone is not a result type.
     */
    checkRecursiveResult = (node: ast.FunctionDeclaration | ast.ClassMethod, accept: ValidationAcceptor): void => {
        if (!inferredResult(node) || (ast.isClassMethod(node) && node.method?.names.includes('init'))) return;
        const seen = new Set<AstNode>([node]);
        const stack: AstNode[] = [node];
        while (stack.length > 0) {
            const current = stack.pop()!;
            const body = ast.isFunctionDeclaration(current) || ast.isClassMethod(current) ? [current.body, current.expr] : [current];
            for (const part of body) {
                if (!part) continue;
                for (const n of AstUtils.streamAst(part)) {
                    const read = inferredGlobalOf(n);
                    if (read && !seen.has(read)) { seen.add(read); stack.push(read); }
                    const target = callableOf(n);
                    if (!target || !inferredResult(target)) continue;
                    if (target === node) {
                        if (ast.isClassMethod(node)) {
                            accept('error', `Method '${node.method.names[0]}' calls itself: declare its result type`,
                                { node: node.method, property: 'names', index: 0, code: ErrorCode.TC_RECURSIVE_RESULT_TYPE });
                        } else {
                            accept('error', `Function '${node.name}' calls itself: declare its result type`,
                                { node, property: 'name', code: ErrorCode.TC_RECURSIVE_RESULT_TYPE });
                        }
                        return;
                    }
                    if (!seen.has(target)) { seen.add(target); stack.push(target); }
                }
            }
        }
    };

    /**
     * 2.4.2: a global's initializer reads only globals of its module declared before it, and
     * never itself through other globals. A cycle is reported once, at its first global. A
     * destructuring of module level is one global for its names: they share its initializer.
     */
    checkGlobalOrder = (node: GlobalUnit, accept: ValidationAcceptor): void => {
        if (globalUnitOf(node) !== node || !node.initializer) return;
        const reads = new GlobalReads();
        const direct = reads.of(node);
        const document = AstUtils.getDocument(node);
        const offset = (n: AstNode) => n.$cstNode?.offset ?? 0;
        if (reads.reaches(node, node)) {
            if (!this.earlierGlobalsInCycle(node, reads)) {
                const at = [...direct].find(([target]) => target === node || reads.reaches(target, node))?.[1] ?? node.initializer;
                accept('error', `The initializer of '${globalUnitName(node)}' depends on itself`, { node: at, code: ErrorCode.TC_GLOBAL_INITIALIZER_CYCLE });
            }
            return;
        }
        for (const [target, at] of direct) {
            if (AstUtils.getDocument(target) !== document || offset(target) <= offset(node)) continue;
            const read = ast.isQualifiedReference(at) ? at.reference.$refText : globalUnitName(target);
            accept('error', `The initializer of '${globalUnitName(node)}' reads '${read}', declared further down`,
                { node: at, code: ErrorCode.TC_GLOBAL_USED_BEFORE_DECLARATION });
        }
    };

    /** Whether a global of the same document declared before `node` lies on a cycle with it. */
    private earlierGlobalsInCycle(node: GlobalUnit, reads: GlobalReads): boolean {
        const document = AstUtils.getDocument(node);
        const start = node.$cstNode?.offset ?? 0;
        for (const other of AstUtils.streamAst(document.parseResult.value)) {
            const unit = globalUnitOf(other);
            if (other === node || unit !== other || (other.$cstNode?.offset ?? 0) >= start) continue;
            if (reads.reaches(node, unit) && reads.reaches(unit, node)) return true;
        }
        return false;
    }

    /**
     * 3.1.17.1: every non-nullable instance field without a declaration initializer is
     * assigned on every path through every `init`; before that it is not read, no method
     * of the instance is called and `this` does not escape. A call never assigns a field.
     */
    checkFieldInitialization = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        this.checkFieldInitializers(node, accept);
        const required = node.attributes.filter(a => !a.initializer && !a.isStatic && this.needsInitialization(a));
        const inits = node.methods.filter(m => !m.isStatic && m.method?.names.includes('init'));
        if (inits.length === 0) {
            const decl = AstUtils.getContainerOfType(node, ast.isTypeDeclaration);
            for (const attr of required) {
                const message = `Attribute '${attr.name}' is never assigned - the class declares no 'init'; give it an initializer, or make it nullable`;
                if (decl) accept('error', message, { node: decl, property: 'name', code: ErrorCode.TC_ATTRIBUTE_NOT_INITIALIZED });
                else accept('error', message, { node, code: ErrorCode.TC_ATTRIBUTE_NOT_INITIALIZED });
            }
            return;
        }
        const scope: InitScope = {
            cls: node,
            required: new Set(required.map(a => a.name)),
            attributes: new Set(node.attributes.map(a => a.name)),
            order: required.map(a => a.name),
            accept,
            reported: new Set(),
        };
        for (const init of inits) {
            const walk = new InitWalk(this.facts(), scope, undefined);
            const { end, returns } = walk.body(init.body, init.expr, EMPTY_PATH);
            const exits = [end, ...returns].filter((s): s is ReadonlySet<string> => s !== undefined);
            if (exits.length > 0 && exits.every(e => e.has(NEW_INSTANCE))) {
                accept('warning', "Every path through 'init' creates a new instance of its class, so it never finishes",
                    { node: init.method, property: 'names', index: 0, code: WarningCode.TC_INIT_NEVER_FINISHES });
            }
            for (const name of scope.order) {
                if (exits.some(e => !e.has(name))) {
                    accept('error', `Attribute '${name}' is not assigned on every path through 'init'`,
                        { node: init.method, property: 'names', index: 0, code: ErrorCode.TC_ATTRIBUTE_NOT_INITIALIZED });
                }
            }
        }
    };

    /** 3.1.17.1: a declaration initializer does not use `this` or another instance field. */
    private checkFieldInitializers(node: ast.ClassType, accept: ValidationAcceptor): void {
        const instanceFields = new Set(node.attributes.filter(a => !a.isStatic).map(a => a.name));
        for (const attr of node.attributes) {
            if (!attr.initializer || attr.isStatic) continue;
            const visit = (n: AstNode): void => {
                if (ast.isLambdaExpression(n) && n !== attr.initializer) return;
                if (ast.isThisExpression(n)) {
                    accept('error', "An attribute initializer cannot use 'this'", { node: n, code: ErrorCode.TC_FIELD_INITIALIZER_THIS });
                    return;
                }
                if (ast.isQualifiedReference(n)) {
                    const target = n.reference?.ref;
                    const name = n.reference?.$refText;
                    const field = ast.isClassAttributeDecl(target) ? target.$container === node && !target.isStatic
                        : target === undefined && instanceFields.has(name);
                    if (field) {
                        accept('error', `An attribute initializer cannot use attribute '${name}'`, { node: n, code: ErrorCode.TC_FIELD_INITIALIZER_THIS });
                    }
                }
                for (const child of AstUtils.streamContents(n)) visit(child);
            };
            visit(attr.initializer);
        }
    }

    /** A field `init` must assign: not nullable (spec 3.1.17.1 includes numbers, bool and enums). */
    private needsInitialization(attr: ast.ClassAttributeDecl): boolean {
        if (!attr.type) return false;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(attr.type));
        if (isErrorType(type) || isNullableType(type)) return false;
        return type.kind !== TypeKind.Any && type.kind !== TypeKind.Unset && type.kind !== TypeKind.Null;
    }
}

/** 2.10.3: the expressions a statement runs for their effect. */
function hasEffect(e: ast.Expression): boolean {
    if (ast.isBinaryExpression(e)) return ASSIGNMENT_OPS.has(e.op);
    if (ast.isUnaryExpression(e)) return e.op === '++' || e.op === '--';
    if (ast.isMemberAccess(e) || ast.isIndexAccess(e) || ast.isReverseIndexAccess(e) || ast.isDenullExpression(e) ||
        ast.isTypeCastExpression(e) || ast.isInstanceCheckExpression(e) || ast.isConditionalExpression(e) || ast.isMatchExpression(e) ||
        ast.isDoExpression(e) || ast.isLetInExpression(e) || ast.isLambdaExpression(e) || ast.isQualifiedReference(e) ||
        ast.isArrayConstructionExpression(e) || ast.isAnonymousStructConstructionExpression(e) || ast.isNamedStructConstructionExpression(e) ||
        ast.isTupleExpression(e) || ast.isThisExpression(e)) {
        return false;
    }
    if (ast.isLiteralExpression(e)) return false;
    return true;
}

/** A literal, `null`, or a reference to a `let const` binding (2.9.24). */
function isConstantValue(e: ast.Expression): boolean {
    if (ast.isLiteralExpression(e)) return true;
    if (ast.isUnaryExpression(e) && (e.op === '-' || e.op === '!')) return isConstantValue(e.expr);
    if (ast.isQualifiedReference(e)) {
        const ref = e.reference?.ref;
        return ast.isVariableDeclSingle(ref) && ref.isConst;
    }
    return false;
}

/** The function's result position: after `return` or `yield`, an expression body, or a branch of one (2.5.7). */
function isTailPosition(node: AstNode): boolean {
    const parent = node.$container;
    if (!parent) return false;
    if (ast.isYieldExpression(parent)) return true;
    if (ast.isReturnStatement(parent)) {
        const owner = enclosing(parent.$container, isReturnOwner);
        return owner !== undefined && (!ast.isDoExpression(owner) || isTailPosition(owner));
    }
    if (ast.isFunctionDeclaration(parent) || ast.isLambdaExpression(parent) || ast.isClassMethod(parent) || ast.isImplementationMethodDecl(parent)) {
        return parent.expr === node;
    }
    if (ast.isConditionalExpression(parent)) return (parent.thens.includes(node as ast.Expression) || parent.elseExpr === node) && isTailPosition(parent);
    if (ast.isMatchCaseExpression(parent)) return parent.body === node && isTailPosition(parent.$container);
    if (ast.isMatchExpression(parent)) return parent.defaultExpr === node && isTailPosition(parent);
    if (ast.isLetInExpression(parent)) return parent.expr === node && isTailPosition(parent);
    return false;
}

/** A function or method whose result type is inferred from its body. */
function inferredResult(node: ast.FunctionDeclaration | ast.ClassMethod): boolean {
    const declared = ast.isClassMethod(node) ? node.method?.header?.returnType : node.header?.returnType;
    return !declared || (ast.isConstType(declared) && !declared.baseType);
}

/** The initializer of the global a name reads, when the global takes its type from it. */
function inferredGlobalOf(node: AstNode): ast.Expression | undefined {
    const ref = ast.isQualifiedReference(node) ? node.reference?.ref : undefined;
    return isGlobalDeclaration(ref) && !ref.annotation ? ref.initializer : undefined;
}

/** The function or method a reference or member access names. */
function callableOf(node: AstNode): ast.FunctionDeclaration | ast.ClassMethod | undefined {
    let ref: AstNode | undefined;
    if (ast.isQualifiedReference(node)) ref = node.reference?.ref;
    else if (ast.isMemberAccess(node)) ref = node.element?.ref;
    if (ast.isMethodHeader(ref)) ref = ref.$container;
    return ast.isFunctionDeclaration(ref) || ast.isClassMethod(ref) ? ref : undefined;
}

/** Collects statements no path reaches and loops nothing leaves. */
class WarningWalk extends PathWalk {
    readonly unreachableStatements: ast.Statement[] = [];
    readonly endlessLoops: ast.Statement[] = [];

    protected override unreachable(stmt: ast.Statement): void {
        this.unreachableStatements.push(stmt);
    }

    protected override loopNeverExits(loop: ast.Statement): void {
        this.endlessLoops.push(loop);
    }
}

/** The path state's mark for a `new` of the class being initialized (3.1.17.2). */
const NEW_INSTANCE = '#new';

/** A statement that starts as a statement form; the statement-syntax check reports it (2.10.1). */
const STATEMENT_START = /^\s*(\{|if\b|match\b|select\b|do\b|let\b)/;

const ASSIGNMENT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const COMPOUND_OPS = new Set(['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

interface InitScope {
    readonly cls: ast.ClassType;
    readonly required: ReadonlySet<string>;
    readonly attributes: ReadonlySet<string>;
    readonly order: readonly string[];
    readonly accept: ValidationAcceptor;
    readonly reported: Set<AstNode>;
}

/** One `init` body, or a closure created in it (`lambda` is the state where it was created). */
class InitWalk extends PathWalk {
    constructor(facts: PathFacts, private readonly scope: InitScope, private readonly lambda: PathState) {
        super(facts);
    }

    private missing(state: PathState): string | undefined {
        if (state === undefined) return undefined;
        return this.scope.order.find(name => !state.has(name));
    }

    private report(node: AstNode, message: string, code: ErrorCode): void {
        if (this.scope.reported.has(node)) return;
        this.scope.reported.add(node);
        this.scope.accept('error', message, { node, code });
    }

    private read(node: AstNode, name: string, state: PathState): void {
        if (state && !state.has(name)) this.report(node, `Attribute '${name}' is read before it is assigned`, ErrorCode.TC_FIELD_READ_BEFORE_ASSIGNED);
    }

    private methodCall(node: AstNode, method: string, state: PathState): void {
        const name = this.missing(state);
        if (name) this.report(node, `Method '${method}' may read attribute '${name}' before it is assigned`, ErrorCode.TC_FIELD_READ_BEFORE_ASSIGNED);
    }

    private escape(node: AstNode, state: PathState): void {
        const name = this.missing(state);
        if (name) this.report(node, `'this' escapes before attribute '${name}' is assigned`, ErrorCode.TC_THIS_ESCAPES_BEFORE_INITIALIZED);
    }

    /** The own field an assignment target names: `this.f` or a bare `f`. */
    private ownField(target: ast.Expression): string | undefined {
        if (ast.isMemberAccess(target) && ast.isThisExpression(target.expr)) {
            const name = target.element?.$refText;
            return this.scope.attributes.has(name) ? name : undefined;
        }
        if (ast.isQualifiedReference(target)) {
            const ref = target.reference?.ref;
            if (ast.isClassAttributeDecl(ref) && ref.$container === this.scope.cls) return ref.name;
        }
        return undefined;
    }

    private isOwnMethod(ref: AstNode | undefined): boolean {
        const method = ast.isMethodHeader(ref) ? ref.$container : ref;
        return ast.isClassMethod(method) && method.$container === this.scope.cls && !method.isStatic;
    }

    protected override nested(node: AstNode, state: PathState): PathState {
        if (state === undefined) return state;
        if (ast.isLambdaExpression(node)) {
            new InitWalk(this.facts, this.scope, state).body(node.body, node.expr, state);
        } else if (ast.isWhenExpression(node)) {
            new InitWalk(this.facts, this.scope, state).body(node.block, node.expr, state);
        }
        return state;
    }

    override expression(e: AstNode | undefined, state: PathState): PathState {
        if (!e || state === undefined) return state;
        if (ast.isMemberAccess(e) && ast.isThisExpression(e.expr)) {
            const name = e.element?.$refText;
            if (this.scope.required.has(name)) this.read(e, name, state);
            else if (!this.scope.attributes.has(name)) this.methodCall(e, name, state);
            return state;
        }
        if (ast.isThisExpression(e)) {
            this.escape(e, this.lambda ?? state);
            return state;
        }
        if (ast.isNewExpression(e) && this.lambda === undefined) {
            const after = super.expression(e, state);
            const type = e.instanceType;
            const decl = ast.isReferenceType(type) && !type.parent ? type.field?.ref : undefined;
            return ast.isTypeDeclaration(decl) && decl.definition === this.scope.cls ? addPath(after, NEW_INSTANCE) : after;
        }
        if (ast.isQualifiedReference(e)) {
            const ref = e.reference?.ref;
            if (ast.isClassAttributeDecl(ref) && ref.$container === this.scope.cls && this.scope.required.has(ref.name)) {
                this.read(e, ref.name, state);
            } else if (this.isOwnMethod(ref)) {
                this.methodCall(e, e.reference.$refText, state);
            }
            return state;
        }
        if ((ast.isBinaryExpression(e) && COMPOUND_OPS.has(e.op)) || ast.isPostfixOp(e) || (ast.isUnaryExpression(e) && (e.op === '++' || e.op === '--'))) {
            const target = ast.isBinaryExpression(e) ? e.left : e.expr;
            const field = this.ownField(target);
            if (field !== undefined && this.scope.required.has(field)) return addPath(super.expression(e, state), field);
        }
        if (ast.isBinaryExpression(e) && e.op === '=') {
            const field = this.ownField(e.left);
            if (field !== undefined) {
                if (this.lambda !== undefined) this.escape(e, this.lambda);
                const after = ast.isThisExpression(e.right) && this.lambda === undefined ? state : this.expression(e.right, state);
                return this.scope.required.has(field) ? addPath(after, field) : after;
            }
            if (ast.isMemberAccess(e.left)) {
                return this.expression(e.right, this.expression(e.left.expr, state));
            }
            if (ast.isQualifiedReference(e.left)) return this.expression(e.right, state);
        }
        return super.expression(e, state);
    }
}
