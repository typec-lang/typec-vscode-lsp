import { AstNode, AstUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import {
    isArrayType,
    isChannelType,
    isEnumType,
    isErrorType,
    isFloatType,
    isIntegerType,
    isNullableType,
    isProcessType,
    isReceiverType,
    isSenderType,
    TypeDescription,
    TypeKind
} from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/** Builtin operations that wait for another process (3.10.4). */
const WAITING_METHODS = new Set(['recv', 'send', 'await']);

/**
 * `when` bodies (2.9.28, 3.10.4): what a body may capture [shared.invalid-capture], what the
 * expression form may give back [shared.invalid-result], that a body never waits
 * [shared.body-may-wait] and that the owner's payload does not reach another process
 * [shared.payload-escape].
 */
export class TypeCSharedValidator extends TypeCTypedValidation {
    private readonly waitingFunctions = new WeakMap<AstNode, boolean>();

    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            WhenExpression: [this.checkCaptures, this.checkResult, this.checkWaits, this.checkPayloadEscape],
        };
    }

    private bodyOf(node: ast.WhenExpression): AstNode | undefined {
        return node.block ?? node.expr;
    }

    checkCaptures = (node: ast.WhenExpression, accept: ValidationAcceptor): void => {
        const body = this.bodyOf(node);
        if (!body) return;
        const reported = new Set<AstNode>();
        for (const n of AstUtils.streamAst(body)) {
            let captured: AstNode | undefined;
            let type: TypeDescription | undefined;
            if (ast.isThisExpression(n)) {
                captured = n;
                type = this.typeProvider.getType(n);
            } else if (ast.isQualifiedReference(n)) {
                const target = n.reference?.ref;
                if (!target || !this.isLocalBinding(target) || AstUtils.hasContainerOfType(target, c => c === node)) continue;
                if (reported.has(target)) continue;
                captured = target;
                type = this.typeProvider.getType(n);
            }
            if (!captured || !type || isErrorType(type) || this.crossesToOwner(type)) continue;
            reported.add(captured);
            accept('error', `A 'when' body cannot capture '${n.$cstNode?.text ?? 'value'}' of type '${type.toString()}': ` +
                `only numbers, booleans, enums, strings and process, channel or shared handles cross to the owner.`,
                { node: n, code: ErrorCode.TC_WHEN_INVALID_CAPTURE });
        }
    };

    checkResult = (node: ast.WhenExpression, accept: ValidationAcceptor): void => {
        // a `when` written as a statement gives back nothing: its value is not used
        if (ast.isExpressionStatement(node.$container)) return;
        if (!node.expr || this.isDetachedResult(node.expr)) return;
        const type = this.typeProvider.getType(node.expr);
        if (isErrorType(type)) return;
        accept('error', `A 'when' expression cannot give back '${type.toString()}': only numbers, booleans, enums, strings, handles, ` +
            `or a fresh array or struct of basic values.`, { node: node.expr, code: ErrorCode.TC_WHEN_INVALID_RESULT });
    };

    checkWaits = (node: ast.WhenExpression, accept: ValidationAcceptor): void => {
        const body = this.bodyOf(node);
        if (!body) return;
        for (const site of this.waitSites(body, new Set(), true)) {
            accept('error', `An owner body cannot wait for another process: '${site.$cstNode?.text.split('\n')[0] ?? 'this'}' may wait.`,
                { node: site, code: ErrorCode.TC_WHEN_BODY_MAY_WAIT });
        }
    };

    /**
     * The direct form, as the type rules see it: the binder named as an argument of a `spawn` in
     * the body, or named inside a lambda the body spawns. Other routes (a field of the payload, a
     * helper) are the analysis' (`shared.payload-escape`, given only when certain).
     */
    checkPayloadEscape = (node: ast.WhenExpression, accept: ValidationAcceptor): void => {
        const body = this.bodyOf(node);
        const binder = node.binder;
        if (!body || !binder) return;
        const payload = this.typeProvider.getType(binder);
        if (isErrorType(payload) || this.crossesToOwner(payload)) return;
        const names = (n: AstNode) => ast.isQualifiedReference(n) && n.reference?.ref === binder;
        for (const spawn of AstUtils.streamAst(body).filter(ast.isSpawnExpression)) {
            const call = spawn.fn;
            if (!ast.isFunctionCall(call)) continue;
            const spawned = ast.isLambdaExpression(call.expr) ? call.expr.body ?? call.expr.expr : undefined;
            const uses = [...call.args.filter(names), ...(spawned ? AstUtils.streamAst(spawned).filter(names) : [])];
            for (const use of uses) {
                accept('error', `The owner's payload '${binder.name}' cannot reach a spawned process.`,
                    { node: use, code: ErrorCode.TC_SHARED_PAYLOAD_ESCAPE });
            }
        }
    };

    /** Bindings of the enclosing function: locals, parameters, loop and pattern variables. */
    private isLocalBinding(target: AstNode): boolean {
        if (ast.isFunctionParameter(target) || ast.isDestructuringElement(target) || ast.isIteratorVar(target) ||
            ast.isVariablePattern(target) || ast.isSelectRecvVar(target) || ast.isWhenBinder(target)) return true;
        if (ast.isVariableDeclaration(target)) {
            return AstUtils.getContainerOfType(target, n => ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isClassMethod(n)) !== undefined;
        }
        return false;
    }

    /** Numbers, booleans, enums, strings and process, channel, sender, receiver or shared handles, nullable or not. */
    private crossesToOwner(type: TypeDescription): boolean {
        let t = this.typeUtils.resolveIfReference(type);
        if (isNullableType(t)) t = this.typeUtils.resolveIfReference(t.baseType);
        if (this.isBasic(t)) return true;
        if (t.kind === TypeKind.String || t.kind === TypeKind.StringLiteral || t.kind === TypeKind.StringEnum) return true;
        if (isProcessType(t) || isChannelType(t) || isSenderType(t)) return true;
        return isReceiverType(t) && !t.isInbox;
    }

    private isBasic(type: TypeDescription): boolean {
        let t = this.typeUtils.resolveIfReference(type);
        if (isNullableType(t)) t = this.typeUtils.resolveIfReference(t.baseType);
        // a `null` element is the null of a nullable basic value (3.10.4)
        return isIntegerType(t) || isFloatType(t) || t.kind === TypeKind.Bool || isEnumType(t) || t.kind === TypeKind.Null;
    }

    /** A result that crosses by value, or a fresh array or struct of basic values (3.10.4). */
    private isDetachedResult(expr: ast.Expression): boolean {
        const type = this.typeProvider.getType(expr);
        if (!isErrorType(type) && this.crossesToOwner(type)) return true;
        if (ast.isArrayConstructionExpression(expr)) {
            return (expr.values ?? []).every(v => ast.isArraySpreadExpression(v)
                ? this.isBasicArray(this.typeProvider.getType(v.expr))
                : this.isBasic(this.typeProvider.getType(v.expr)) || this.isFreshBasicStruct(v.expr));
        }
        if (this.isFreshBasicStruct(expr)) return true;
        if (ast.isConditionalExpression(expr)) {
            return [...expr.thens, ...(expr.elseExpr ? [expr.elseExpr] : [])].every(e => this.isDetachedResult(e));
        }
        if (ast.isMatchExpression(expr)) {
            return [...expr.cases.map(c => c.body), ...(expr.defaultExpr ? [expr.defaultExpr] : [])].every(e => this.isDetachedResult(e));
        }
        if (ast.isLetInExpression(expr)) return !!expr.expr && this.isDetachedResult(expr.expr);
        return false;
    }

    private isFreshBasicStruct(expr: ast.Expression): boolean {
        if (!ast.isNamedStructConstructionExpression(expr)) return false;
        return expr.fields.every(f => ast.isStructFieldKeyValuePair(f) && this.isBasic(this.typeProvider.getType(f.expr)));
    }

    private isBasicArray(type: TypeDescription): boolean {
        const t = this.typeUtils.resolveIfReference(type);
        return isArrayType(t) && this.isBasic(t.elementType);
    }

    /**
     * The places in `root` that may wait: a waiting builtin call, `process.awaitAll`, a select
     * without a default arm, a `when` expression, a channel builder, or a call whose target may wait or is not
     * known (a function value, an interface method). A spawned call runs elsewhere; a nested
     * `when` block runs in its own owner. A lambda's body is read only in the `when` body itself,
     * not in the functions it calls (as the compiler's `check_owner_effects`).
     */
    private waitSites(root: AstNode, visiting: Set<AstNode>, top = false): AstNode[] {
        const sites: AstNode[] = [];
        const visit = (n: AstNode): void => {
            if (n !== root && ast.isFunctionDeclaration(n)) return;
            if (n !== root && ast.isLambdaExpression(n) && !top) return;
            if (ast.isWhenExpression(n) && n !== root) {
                if (n.expr) { sites.push(n); return; }
                if (n.handle) visit(n.handle);
                return;
            }
            if (ast.isChannelBuilderExpression(n) || (ast.isProcessStaticCall(n) && n.member === 'awaitAll')) { sites.push(n); return; }
            if ((ast.isSelectStatement(n) && !n.cases.some(c => ast.isSelectDefaultCase(c))) ||
                (ast.isSelectExpression(n) && n.defaults.length === 0)) { sites.push(n); return; }
            if (ast.isSpawnExpression(n)) {
                if (ast.isFunctionCall(n.fn)) (n.fn.args ?? []).forEach(visit);
                return;
            }
            if (ast.isFunctionCall(n) && this.callMayWait(n, visiting)) { sites.push(n); return; }
            for (const child of AstUtils.streamContents(n)) visit(child);
        };
        visit(root);
        return sites;
    }

    /**
     * Whether a call may wait: a waiting builtin, a function or method whose body may wait, or a
     * call whose code is not known here: a function value or a function-typed class field, an
     * interface method. An extern function, a variant constructor and a function value read
     * from a struct field do not wait.
     */
    private callMayWait(call: ast.FunctionCall, visiting: Set<AstNode>): boolean {
        const callee = call.expr;
        if (ast.isLambdaExpression(callee)) return this.bodyMayWait(callee, visiting);
        const target = ast.isQualifiedReference(callee) ? callee.reference?.ref
            : ast.isMemberAccess(callee) ? callee.element?.ref : undefined;
        if (!target) return true;
        if (ast.isBuiltinSymbolFn(target)) return target.names.some(name => WAITING_METHODS.has(name)) && this.isConcurrencyReceiver(callee);
        if (ast.isVariantConstructor(target) || ast.isFFIMethodHeader(target) || ast.isStructField(target)) return false;
        if (ast.isFunctionDeclaration(target)) return target.fnType === 'fn' && this.bodyMayWait(target, visiting);
        if (ast.isClassMethod(target) || ast.isImplementationMethodDecl(target)) return this.bodyMayWait(target, visiting);
        if (ast.isMethodHeader(target) && (ast.isClassMethod(target.$container) || ast.isImplementationMethodDecl(target.$container))) {
            return this.bodyMayWait(target.$container, visiting);
        }
        return true;
    }

    private isConcurrencyReceiver(callee: ast.Expression): boolean {
        if (!ast.isMemberAccess(callee)) return false;
        const type = this.typeUtils.resolveIfReference(this.typeProvider.getType(callee.expr));
        return isProcessType(type) || isChannelType(type) || isSenderType(type) || isReceiverType(type);
    }

    private bodyMayWait(fn: ast.FunctionDeclaration | ast.LambdaExpression | ast.ClassMethod | ast.ImplementationMethodDecl, visiting: Set<AstNode>): boolean {
        const known = this.waitingFunctions.get(fn);
        if (known !== undefined) return known;
        if (visiting.has(fn)) return false;
        visiting.add(fn);
        const body = fn.body ?? fn.expr;
        const waits = !!body && this.waitSites(body, visiting).length > 0;
        visiting.delete(fn);
        if (visiting.size === 0) this.waitingFunctions.set(fn, waits);
        return waits;
    }
}
