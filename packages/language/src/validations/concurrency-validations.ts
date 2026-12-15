import { AstNode, AstUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { ResultStatusFlow } from "./result-status-flow.js";
import { AwaitAllFlow } from "./await-all-flow.js";
import { InboxFlow } from "./inbox-flow.js";
import { BuilderReach, type ReachKind } from "./builder-reach.js";
import {
    isChannelType,
    isEnumType,
    isClassType,
    isErrorType,
    isFunctionType,
    isGenericType,
    isInterfaceType,
    isNullableType,
    isProcessType,
    isReceiverType,
    isSenderType,
    containsGenericType,
    isTupleType,
    TypeDescription
} from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

type FunctionRoot = ast.FunctionDeclaration | ast.LambdaExpression | ast.ClassMethod | ast.ImplementationMethodDecl;

const BUILDER_CODES: Record<ReachKind, ErrorCode> = {
    capture: ErrorCode.TC_BUILDER_INELIGIBLE_CAPTURE,
    unproved: ErrorCode.TC_BUILDER_UNPROVED_SAFETY,
    outside: ErrorCode.TC_BUILDER_OUTSIDE_REFERENCE
};

/**
 * Spawn entries (2.9.26, 3.1.23): `spawn` takes a call of a function or a lambda, not a method
 * call [process.spawn-method]; the entry is no coroutine or extern function and gives no tuple
 * [process.invalid-entry]. Function bodies: a status-paired result is used only where its
 * status is proven Ok [concurrency.unchecked-result]. Messages (3.10.3): `send`, `trySend` and
 * a select send take a lightweight value [channel.not-lightweight]; a message whose type has
 * a type parameter is judged for each instance, at the call that creates the instance; a
 * message builder's captures and reach are checked by BuilderReach. An element of the results
 * of `process.awaitAll` is read only where its own status is proven Ok
 * [concurrency.unchecked-element], a warning AwaitAllFlow checks.
 */

export class TypeCConcurrencyValidator extends TypeCTypedValidation {
    private readonly services: TypeCServices;

    constructor(services: TypeCServices) {
        super(services);
        this.services = services;
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            SpawnExpression: [this.checkSpawnEntry],
            ChannelBuilderExpression: [this.checkBuilderReach],
            FunctionCall: [this.checkSendMessage, this.checkInstanceSends],
            NewExpression: [this.checkInstanceSends],
            SelectSendCase: [this.checkSelectSendMessage],
            FunctionDeclaration: [this.checkBody],
            LambdaExpression: [this.checkBody],
            ClassMethod: [this.checkBody],
            ImplementationMethodDecl: [this.checkBody],
        };
    }

    private reach(): BuilderReach {
        return new BuilderReach({ typeOf: n => this.typeProvider.getType(n), resolve: t => this.typeUtils.resolveIfReference(t) });
    }

    checkBuilderReach = (node: ast.ChannelBuilderExpression, accept: ValidationAcceptor): void => {
        for (const finding of this.reach().check(node)) {
            accept('error', finding.message, { node: finding.node, code: BUILDER_CODES[finding.kind] });
        }
    };

    checkSendMessage = (node: ast.FunctionCall, accept: ValidationAcceptor): void => {
        const callee = node.expr;
        if (!ast.isMemberAccess(callee) || node.args.length !== 1) return;
        const name = callee.element?.$refText;
        if (name !== 'send' && name !== 'trySend') return;
        let endpoint = this.typeUtils.resolveIfReference(this.typeProvider.getType(callee.expr));
        if (isNullableType(endpoint)) endpoint = this.typeUtils.resolveIfReference(endpoint.baseType);
        if (!isChannelType(endpoint) && !isSenderType(endpoint)) return;
        this.checkMessageType(endpoint.elementType, node, accept);
    };

    /** The message type of a `send` or `trySend` call on a channel or sender, or undefined for any other call. */
    private sentMessageType(node: ast.FunctionCall): TypeDescription | undefined {
        const callee = node.expr;
        if (!ast.isMemberAccess(callee) || node.args.length !== 1) return undefined;
        const name = callee.element?.$refText;
        if (name !== 'send' && name !== 'trySend') return undefined;
        let endpoint = this.typeUtils.resolveIfReference(this.typeProvider.getType(callee.expr));
        if (isNullableType(endpoint)) endpoint = this.typeUtils.resolveIfReference(endpoint.baseType);
        return isChannelType(endpoint) || isSenderType(endpoint) ? endpoint.elementType : undefined;
    }

    /**
     * 3.10.3: "A generic instance must satisfy these rules after substitution". A send whose
     * message type has a type parameter is judged for each instance a call creates, through
     * the generic functions that instance calls in turn, and reported at that call. An instance
     * of a generic class has every method of the class, called or not: it is judged where
     * `new` creates it.
     */
    checkInstanceSends = (node: ast.FunctionCall | ast.NewExpression, accept: ValidationAcceptor): void => {
        const instances = this.services.flow.GenericInstances;
        const nameOf = (fn: FunctionRoot) => ast.isFunctionDeclaration(fn) ? fn.name : ast.isLambdaExpression(fn) ? 'lambda' : fn.method.names.join('/');
        const seen = new Set<string>();
        const reported = new Set<AstNode>();
        const visit = (fn: FunctionRoot, bindings: ReadonlyMap<ast.GenericType, TypeDescription>, path: readonly FunctionRoot[]): void => {
            if (!bindings.size || !(fn.body ?? fn.expr) || path.includes(fn)) return;
            if ([...bindings.values()].some(type => containsGenericType(type))) return;
            const instance = `${nameOf(fn)}<${[...bindings.values()].map(t => t.toString()).join(', ')}>`;
            if (seen.has(instance)) return;
            seen.add(instance);
            const judge = (message: TypeDescription | undefined, at: AstNode) => {
                if (!message || isErrorType(message) || !containsGenericType(message) || reported.has(at)) return;
                const concrete = this.typeUtils.substituteGenericBindings(message, bindings);
                if (containsGenericType(concrete) || this.reach().isLightweight(concrete)) return;
                reported.add(at);
                const line = (at.$cstNode?.range.start.line ?? 0) + 1;
                accept('error', `In the instance ${instance}, the send on line ${line} passes a '${concrete.toString()}', which is not a lightweight value: ` +
                    `a number, bool, enum or string, or a flat struct or variant of those; build it with 'with ch.send { ... }'.`,
                    { node, code: ErrorCode.TC_CHANNEL_NOT_LIGHTWEIGHT });
            };
            const events = instances.reachableEvents(fn, bindings);
            for (const arm of events.selectSends) judge(this.typeProvider.selectSendMessageType(arm), arm);
            for (const call of [...events.calls, ...events.news]) {
                if (ast.isFunctionCall(call)) judge(this.sentMessageType(call), call);
                for (const target of (ast.isNewExpression(call) ? instances.instanceMethods(call) : instances.specializedTargets(call)).targets) {
                    const inner = new Map([...target.bindings].map(([p, type]) => [p, this.typeUtils.substituteGenericBindings(type, bindings)] as const));
                    visit(target.fn, inner, [...path, fn]);
                }
            }
        };
        const roots = ast.isNewExpression(node) ? instances.instanceMethods(node) : instances.specializedTargets(node);
        for (const { fn, bindings } of roots.targets) visit(fn, bindings, []);
    };

    checkSelectSendMessage = (node: ast.SelectSendCase, accept: ValidationAcceptor): void => {
        const message = this.typeProvider.selectSendMessageType(node);
        if (message) this.checkMessageType(message, node, accept);
    };

    /**
     * A type with a type parameter is judged per instance, after substitution (3.10.3), unless
     * no type argument can make it lightweight: then the generic code itself is wrong (2.6.5).
     */
    private checkMessageType(message: TypeDescription, node: AstNode, accept: ValidationAcceptor): void {
        if (isErrorType(message) || this.reach().isLightweight(message)) return;
        if (containsGenericType(message) && !this.reach().neverLightweight(message)) return;
        accept('error', `A channel message is a lightweight value: a number, bool, enum or string, or a flat struct or variant of those. ` +
            `'${message.toString()}' is not; build it with 'with ch.send { ... }'.`, { node, code: ErrorCode.TC_CHANNEL_NOT_LIGHTWEIGHT });
    }

    checkBody = (node: FunctionRoot, accept: ValidationAcceptor): void => {
        const body = node.body ?? node.expr;
        new ResultStatusFlow(accept, e => this.isPairedReceiver(e), (value, status) => this.isOkOf(value, status)).run(body);
        new AwaitAllFlow(accept, (value, status) => this.isOkOf(value, status)).run(body);
        new InboxFlow(accept, {
            isInbox: binding => this.isInboxType(this.bindingType(binding)),
            givesInbox: expr => this.isInboxType(this.typeProvider.getType(expr))
        }).run(node, body);
    };

    /**
     * The type of a binding. A parameter of a lambda without a type is typed with its lambda, which
     * takes its context first (the argument of an overloaded callee, 3.9 step 3).
     */
    private bindingType(binding: AstNode): TypeDescription {
        const lambda = binding.$container?.$container;
        if (ast.isFunctionParameter(binding) && !binding.type && ast.isLambdaExpression(lambda)) this.typeProvider.getType(lambda);
        return this.typeProvider.getType(binding);
    }

    private isInboxType(type: TypeDescription): boolean {
        const t = this.typeUtils.resolveIfReference(type);
        return isReceiverType(t) && !!t.isInbox;
    }

    /** A channel, receiver, inbox or process: its recv/await results come with a status. */
    /**
     * 3.10.3: a status is proven Ok by the case `Ok` of its own enum, the one the standard
     * library declares; another enum's case or a field named `Ok` proves nothing.
     */
    private isOkOf(value: AstNode, status: ast.Expression): boolean {
        const named = ast.isMemberAccess(value) ? value.element?.ref
            : ast.isTypeInstancePattern(value) && value.params.length === 0 && ast.isReferenceType(value.type) ? value.type.field?.ref
            : undefined;
        if (!ast.isEnumCase(named) || named.name !== 'Ok') return false;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(status));
        return isEnumType(type) && type.node === named.$container;
    }

    private isPairedReceiver(expr: ast.Expression): boolean {
        let t = this.typeUtils.resolveIfReference(this.typeProvider.getType(expr));
        if (isNullableType(t)) t = this.typeUtils.resolveIfReference(t.baseType);
        return isChannelType(t) || isReceiverType(t) || isProcessType(t);
    }

    checkSpawnEntry = (node: ast.SpawnExpression, accept: ValidationAcceptor): void => {
        const call = node.fn;
        if (!ast.isFunctionCall(call) || !call.expr) return;
        const callee = call.expr;
        if (this.isMethodCallee(callee)) {
            accept('error', `'spawn' takes a call of a function or a lambda, not a method call: wrap the call in a lambda.`,
                { node, code: ErrorCode.TC_SPAWN_METHOD });
        }
        const reason = this.invalidEntry(call, callee);
        if (reason) accept('error', `Cannot spawn ${reason}.`, { node, code: ErrorCode.TC_SPAWN_CANNOT_SPAWN_COROUTINE });
    };

    private isMethodCallee(callee: ast.Expression): boolean {
        if (ast.isMemberAccess(callee)) {
            const target = callee.element?.ref;
            if (ast.isMethodHeader(target) || ast.isClassMethod(target) || ast.isImplementationMethodDecl(target) || ast.isBuiltinSymbolFn(target)) return true;
            if (target && AstUtils.getContainerOfType(target, n => ast.isClassMethod(n) || ast.isStructPrototypeDeclaration(n)) && ast.isMethodHeader(target.$container)) return true;
        }
        if (ast.isLambdaExpression(callee)) return false;
        return this.isCallableObject(this.typeProvider.getType(callee));
    }

    /** A class or interface instance called with its `()` operator, or a type parameter bound to one. */
    private isCallableObject(type: TypeDescription): boolean {
        let t = this.typeUtils.resolveIfReference(type);
        if (isNullableType(t)) t = this.typeUtils.resolveIfReference(t.baseType);
        if (isGenericType(t) && t.constraint) t = this.typeUtils.resolveIfReference(t.constraint);
        return isClassType(t) || isInterfaceType(t);
    }

    private invalidEntry(call: ast.FunctionCall, callee: ast.Expression): string | undefined {
        if (ast.isMemberAccess(callee)) {
            const target = callee.element?.ref as AstNode | undefined;
            if (target && (ast.isFFIMethodHeader(target) || ast.isExternFFIDecl(target.$container))) return 'an extern function: wrap the call in a lambda';
        }
        if (ast.isLambdaExpression(callee) && callee.fnType === 'cfn') return 'a coroutine function: spawn a plain fn';
        if (ast.isQualifiedReference(callee) && ast.isFunctionDeclaration(callee.reference?.ref) && callee.reference.ref.fnType === 'cfn') {
            return 'a coroutine function: spawn a plain fn';
        }
        let fnType = this.typeUtils.resolveIfReference(this.typeProvider.getType(callee));
        if (isNullableType(fnType)) fnType = this.typeUtils.resolveIfReference(fnType.baseType);
        if (isFunctionType(fnType) && fnType.fnType === 'cfn') return 'a coroutine function: spawn a plain fn';
        const result = this.typeUtils.resolveIfReference(this.typeProvider.getType(call));
        if (!isErrorType(result) && isTupleType(result)) return 'a function with a tuple result: return a struct instead';
        return undefined;
    }
}
