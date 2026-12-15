import { AstNode, AstNodeDescription, CstNode, DefaultLinker, DefaultReference, LinkingError, Reference, ReferenceInfo, Scope } from "langium";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "../typing/type-c-type-provider.js";
import { isPendingType, PendingType } from "../typing/pending-type.js";
import { FunctionTypeDescription, getMinArity, isArrayType, isChannelType, isClassType, isConstType, isFunctionType, isImplementationType, MethodType, isMetaClassType, isNullableType, isProcessType, isReceiverType, isSenderType, TypeDescription } from "../typing/type-c-types.js";
import { ErrorCode } from "../codes/errors.js";
import { BareClassMemberLinkingError, bareClassMemberMessage, CodedLinkingError, findEnclosingClassMember, innermostLevelElements, OverloadLinkingError } from "../scope-system/tc-scope-utils.js";

function withLiteralOptions(error: OverloadLinkingError, literalOptions: string[]): OverloadLinkingError {
    return { ...error, literalOptions };
}

/** A reference with Langium's own getters kept beside the ones that try a candidate first. */
interface TrialReference extends DefaultReference {
    _own: { container: AstNode; property: string; ref: () => AstNode | undefined; error: () => LinkingError | undefined; descr: () => AstNodeDescription | undefined };
}

export class TypeCLinker extends DefaultLinker {
    private readonly typeProvider: TypeCTypeProvider;
    private readonly services: TypeCServices;

    constructor(services: TypeCServices) {
        super(services);
        this.services = services;
        this.typeProvider = services.typing.TypeProvider;
    }

    private get typeUtils() {
        return this.services.typing.TypeUtils;
    }

    /**
     * A reference inside a lambda typed against one overload candidate (3.9 step 3) links
     * for that candidate alone: its target is not kept in the reference, which links as
     * usual once the lambda's context is settled.
     */
    override buildReference(node: AstNode, property: string, refNode: CstNode | undefined, refText: string): Reference {
        const reference = super.buildReference(node, property, refNode, refText) as TrialReference;
        reference._own = {
            container: node, property,
            ref: Object.getOwnPropertyDescriptor(reference, 'ref')!.get!,
            error: Object.getOwnPropertyDescriptor(reference, 'error')!.get!,
            descr: Object.getOwnPropertyDescriptor(reference, '$nodeDescription')!.get!
        };
        return Object.defineProperties(reference, this.trialGetters);
    }

    /** The link of a reference for the candidate being tried, if one is (`trialLink`). */
    private trial(reference: TrialReference) {
        const own = reference._own;
        return this.typeProvider.trialLink(reference, own.container, () => this.getLinkedNode({ reference, container: own.container, property: own.property }));
    }

    /**
     * The getters every reference gets, one set for the linker: a set made for each reference
     * costs about 1 µs per name of a document.
     */
    private readonly trialGetters: PropertyDescriptorMap = (() => {
        const linker = this;
        return {
            ref: { get(this: TrialReference) { const t = linker.trial(this); return t ? t.node : linker.linkOrWait(this, this._own.ref); }, enumerable: true, configurable: true },
            error: { get(this: TrialReference) { const t = linker.trial(this); return t ? t.error : this._own.error.call(this); }, enumerable: true, configurable: true },
            $nodeDescription: { get(this: TrialReference) { const t = linker.trial(this); return t ? t.descr : this._own.descr.call(this); }, enumerable: true, configurable: true }
        };
    })();

    /**
     * Links a reference, unless linking it needs a type still being computed inside a question
     * of the narrowing walk (`PendingType`): the reference then stays unlinked and links later.
     */
    private linkOrWait(reference: DefaultReference, link: () => AstNode | undefined): AstNode | undefined {
        try {
            return link.call(reference);
        } catch (error) {
            if (isPendingType(error)) reference._ref = undefined;
            throw error;
        }
    }

    /** A reference asked again while it links, inside a question of the narrowing walk: pending, not a linking error. */
    protected override throwCyclicReferenceError(node: AstNode, property: string, refText: string): never {
        this.typeProvider.noteCycleCut();
        if (this.typeProvider.answeringPending) throw new PendingType();
        return super.throwCyclicReferenceError(node, property, refText);
    }

    /** A pending type found while a candidate is chosen: no linking error, it goes on up (`linkOrWait`). */
    private waiting: PendingType | undefined;

    protected override getLinkedNode(refInfo: ReferenceInfo): { node?: AstNode; descr?: AstNodeDescription; error?: LinkingError } {
        const result = super.getLinkedNode(refInfo);
        const waiting = this.waiting;
        this.waiting = undefined;
        if (waiting) throw waiting;
        return result;
    }

    override getCandidate(refInfo: ReferenceInfo): AstNodeDescription | LinkingError {
        try {
            return this.candidate(refInfo);
        } catch (error) {
            if (!isPendingType(error)) throw error;
            this.waiting = error;
            return { info: refInfo, message: error.message };
        }
    }

    private candidate(refInfo: ReferenceInfo): AstNodeDescription | LinkingError {
        const scope = this.scopeProvider.getScope(refInfo);
        const refName = refInfo.reference.$refText;

        // Fast path: if not in a function call context, only need the first (closest scope) match.
        // scope.getElement() is O(1) for MapScope (hash lookup) vs getAllElements().filter() which
        // materializes the entire scope chain. ~80% of references are non-function-call contexts.
        const fnCallNode = this.getFunctionCallContext(refInfo);
        if (!fnCallNode) {
            const element = scope.getElement(refName);
            if (!element) return this.createLinkingError(refInfo);
            if (ast.isQualifiedReference(refInfo.container) && refInfo.property === 'reference' &&
                (ast.isFunctionDeclaration(element.node) || ast.isBuiltinSymbolFn(element.node))) {
                return this.resolveFunctionValue(refInfo.container, element, scope, refInfo);
            }
            if (ast.isMemberAccess(refInfo.container) && refInfo.property === 'element' && ast.isFunctionDeclaration(element.node)) {
                return this.resolveFunctionValue(refInfo.container, element, scope, refInfo);
            }
            return element;
        }

        // Slow path: function call context — collect the candidates for overload resolution.
        // A bare name takes its candidates from the innermost scope level that declares it:
        // an inner declaration hides the whole outer overload set (2.2.4, 3.8). Member calls
        // keep collecting from their whole member scope.
        const lexical = ast.isQualifiedReference(refInfo.container) && refInfo.property === 'reference';
        const found = lexical ? innermostLevelElements(scope, refName) : scope.getElements(refName);
        const seenPaths = new Set<string>();
        const allDescArray: AstNodeDescription[] = [];
        for (const d of found) {
            if (!seenPaths.has(d.path)) {
                seenPaths.add(d.path);
                allDescArray.push(d);
            }
        }

        if (allDescArray.length === 0) {
            return this.createLinkingError(refInfo);
        }
        const wrongSide = this.wrongSideOverload(fnCallNode, refName, refInfo);
        if (wrongSide) return wrongSide;
        if (allDescArray.length === 1) {
            return allDescArray[0];
        }

        // Multiple candidates - check if all are functions for overload resolution
        if (this.allCandidatesAreFunctions(allDescArray)) {
            return this.resolveOverloadedFunction(fnCallNode, allDescArray, refInfo);
        }

        // Not all functions - return first candidate (closest scope)
        return allDescArray[0];
    }

    /**
     * A bare name that does not resolve but names a member of an enclosing class is
     * class.bare-member (3.1.17): the error says how to reach the member, and the
     * document validator reports it under its own code.
     */
    override createLinkingError(refInfo: ReferenceInfo, targetDescription?: AstNodeDescription): LinkingError {
        if (!targetDescription && ast.isQualifiedReference(refInfo.container) && refInfo.property === 'reference') {
            const name = refInfo.reference.$refText;
            const found = name ? findEnclosingClassMember(refInfo.container, name) : undefined;
            if (found) {
                const error: BareClassMemberLinkingError = {
                    info: refInfo,
                    message: bareClassMemberMessage(name, found),
                    code: ErrorCode.TC_CLASS_BARE_MEMBER,
                    bareClassMember: found
                };
                return error;
            }
        }
        if (!targetDescription && ast.isTypeGuard(refInfo.container) && refInfo.property === 'param') {
            const error: CodedLinkingError = {
                info: refInfo, coded: true, code: ErrorCode.TC_GUARD_UNKNOWN_PARAMETER,
                message: `The guard names '${refInfo.reference.$refText}', which is not a parameter of this function.`
            };
            return error;
        }
        if (!targetDescription && ast.isClassImplementationMethodDecl(refInfo.container) && refInfo.property === 'args') {
            const error: CodedLinkingError = {
                info: refInfo, coded: true, code: ErrorCode.TC_MEMBER_NOT_FOUND,
                message: `The class has no field '${refInfo.reference.$refText}' to bind to the implementation's requirement.`
            };
            return error;
        }
        if (!targetDescription && ast.isReferenceType(refInfo.container) && refInfo.property === 'field' &&
            this.typeProvider.isUntypedParameterName(refInfo.container)) {
            const error: CodedLinkingError = {
                info: refInfo, coded: true, code: ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER,
                message: `Parameter '${refInfo.reference.$refText}' requires a written type.`
            };
            return error;
        }
        if (!targetDescription && ast.isReferenceType(refInfo.container) && refInfo.property === 'field') {
            const constructor = this.typeProvider.bareConstructorPatternType(refInfo.container);
            if (constructor) {
                const variant = constructor.variantDeclaration?.name ?? 'Variant';
                const error: CodedLinkingError = {
                    info: refInfo, coded: true, code: ErrorCode.TC_PATTERN_TYPE_MISMATCH,
                    message: `'${constructor.constructorName}' is not a type. A constructor pattern names its variant: write '${variant}.${constructor.constructorName}'.`
                };
                return error;
            }
        }
        if (!targetDescription && ast.isMemberAccess(refInfo.container) && refInfo.property === 'element') {
            const wrongSide = this.typeProvider.wrongSideMember(refInfo.container, refInfo.reference.$refText);
            if (wrongSide) {
                const error: CodedLinkingError = { info: refInfo, message: wrongSide.message, code: wrongSide.code, coded: true };
                return error;
            }
        }
        return super.createLinkingError(refInfo, targetDescription);
    }

    /**
     * Checks if the reference is the direct callee of a function call.
     * Only the callee needs the slow path for overload resolution.
     *
     * Handles two patterns:
     * - Direct call: `foo()` — container (QualifiedReference) is the FunctionCall's expr
     * - Member call: `obj.method()` — container (MemberAccess) is the FunctionCall's expr
     *
     * Does NOT match base expressions like `rn` in `rn.method()` — the grandparent
     * check was removed because `rn` is a simple variable lookup, not an overload candidate.
     */
    private getFunctionCallContext(refInfo: ReferenceInfo): ast.FunctionCall | undefined {
        const container = refInfo.container;
        const directParent = container.$container;

        // Direct callee: foo() or obj.method() where container is the FunctionCall's expr
        if (ast.isFunctionCall(directParent) && directParent.expr === container) {
            return directParent;
        }
        return undefined;
    }

    /**
     * Checks if all candidates are function declarations.
     * This is important to avoid triggering type inference on variables
     * that might be in the middle of initialization (shadowing case).
     */
    private allCandidatesAreFunctions(candidates: AstNodeDescription[]): boolean {
        return candidates.every(d =>
            ast.isFunctionDeclaration(d.node) ||
            ast.isClassMethod(d.node) ||
            ast.isImplementationMethodDecl(d.node) ||
            ast.isBuiltinSymbolFn(d.node) ||
            ast.isMethodHeader(d.node)
        );
    }

    /**
     * A method of a container's prototype (array, channel, process) has the container's
     * element as its `T`: the receiver binds it before the overloads are compared.
     */
    private boundToReceiver(call: ast.FunctionCall, type: FunctionTypeDescription): FunctionTypeDescription {
        // A prototype method's type keeps no type parameters: its declaration names them.
        const names = ast.isBuiltinSymbolFn(type.node) ? type.node.genericParameters.map(g => g.name) : type.genericParameters?.map(g => g.name) ?? [];
        if (!ast.isMemberAccess(call.expr) || !names.includes('T')) return type;
        let receiver = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr.expr));
        if (isNullableType(receiver)) receiver = this.typeUtils.resolveIfReference(receiver.baseType);
        const element: TypeDescription | undefined = isArrayType(receiver) || isChannelType(receiver) || isSenderType(receiver) || isReceiverType(receiver)
            ? receiver.elementType : isProcessType(receiver) ? receiver.valueType : undefined;
        if (!element) return type;
        const substitutions = new Map<string, TypeDescription>([['T', element]]);
        const parameters = type.parameters.map(p => this.services.typing.TypeFactory.createFunctionParameterType(
            p.name, this.typeUtils.substituteGenerics(p.type, substitutions), p.isMut, p.hasDefault));
        return this.services.typing.TypeFactory.createFunctionType(parameters,
            this.typeUtils.substituteGenerics(type.returnType, substitutions), type.fnType,
            (type.genericParameters ?? []).filter(g => g.name !== 'T'), type.node);
    }

    /**
     * The methods of a class receiver, each read with the receiver's type arguments and, for
     * an adopted method, with the adoption's (3.1.18.4): the overloads are compared in that form.
     */
    private receiverMethods(call: ast.FunctionCall): Map<ast.MethodHeader, MethodType> | undefined {
        if (!ast.isMemberAccess(call.expr)) return undefined;
        let receiver = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr.expr));
        for (let i = 0; i < 4 && (isNullableType(receiver) || isConstType(receiver)); i++) receiver = this.typeUtils.resolveIfReference(receiver.baseType);
        if (isMetaClassType(receiver)) receiver = receiver.baseClass;
        const methods = new Map<ast.MethodHeader, MethodType>();
        const add = (list: readonly MethodType[]) => list.forEach(method => { if (method.node && !methods.has(method.node)) methods.set(method.node, method); });
        if (isClassType(receiver)) {
            add([...receiver.methods, ...this.typeUtils.collectImplMethods(receiver)]);
            return methods;
        }
        // An interface's methods, its super-interfaces' with their type arguments (`K<Y> = interface J<Y[]>`);
        // an implementation's own and those of the interfaces it requires (`impl J<string>`).
        const iface = this.typeUtils.asInterfaceType(receiver);
        if (iface) {
            add(this.typeUtils.collectAllInterfaceMethods(iface));
            return methods;
        }
        if (isImplementationType(receiver)) {
            add(receiver.methods);
            for (const target of receiver.targetTypes) {
                const required = this.typeUtils.asInterfaceType(this.typeUtils.resolveIfReference(target));
                if (required) add(this.typeUtils.collectAllInterfaceMethods(required));
            }
            return methods;
        }
        return undefined;
    }

    /**
     * Resolves function overloads by comparing argument types
     */
    private resolveOverloadedFunction(
        fnCallNode: ast.FunctionCall,
        candidates: AstNodeDescription[],
        refInfo: ReferenceInfo
    ): AstNodeDescription | LinkingError {
        // Track original candidate indices through the filter to avoid index mismatch
        // when getType() returns undefined/non-function for some candidates.
        const validEntries: { index: number; type: FunctionTypeDescription }[] = [];
        const receiverMethods = this.receiverMethods(fnCallNode);
        for (let i = 0; i < candidates.length; i++) {
            const d = candidates[i];
            if (ast.isFunctionDeclaration(d.node) ||
                ast.isClassMethod(d.node) ||
                ast.isImplementationMethodDecl(d.node) ||
                ast.isBuiltinSymbolFn(d.node) ||
                ast.isMethodHeader(d.node)
            ) {
                const type = this.typeProvider.getType(d.node);
                if (type && isFunctionType(type)) {
                    const header = ast.isMethodHeader(d.node) ? d.node : ast.isFunctionDeclaration(d.node) || ast.isBuiltinSymbolFn(d.node) ? undefined : d.node.method;
                    const method = header ? receiverMethods?.get(header) : undefined;
                    // An adopted method the class overrides is replaced by the override (3.1.18.4)
                    if (receiverMethods && header && !method && ast.isImplementationMethodDecl(header.$container)) continue;
                    const bound = method
                        ? this.services.typing.TypeFactory.createFunctionType([...method.parameters], method.returnType, type.fnType, type.genericParameters, type.node)
                        : type;
                    validEntries.push({ index: i, type: this.boundToReceiver(fnCallNode, bound) });
                }
            }
        }

        const name = refInfo.reference.$refText;
        const candidateTypes = validEntries.map(e => e.type);
        const outcome = this.typeProvider.resolveOverload(fnCallNode.args ?? [], candidateTypes);
        const signatures = (indexes: readonly number[]) =>
            indexes.map(i => `${name}(${candidateTypes[i].parameters.map(p => p.type.toString()).join(', ')})`).join(', ');
        const overloadError = (overload: OverloadLinkingError['overload'], message: string, code?: string): OverloadLinkingError =>
            ({ info: refInfo, message, code, overload, target: fnCallNode });

        switch (outcome.kind) {
            case 'resolved':
                return candidates[validEntries[outcome.index].index];
            case 'ambiguous': {
                // Interface requirements inherited from several parents with identical
                // contracts are one requirement (3.1.16), not competing overloads.
                const tied = outcome.candidates.map(i => validEntries[i]);
                if (tied.every(e => ast.isMethodHeader(candidates[e.index].node)) &&
                    tied.every(e => this.typeUtils.areTypesEqual(e.type, tied[0].type).success)) {
                    return candidates[tied[0].index];
                }
                return overloadError('ambiguous',
                    `ambiguous call to '${name}': ${signatures(outcome.candidates)} accept these arguments equally well; ` +
                    `give an argument a suffix, an annotation or a cast to choose one`,
                    ErrorCode.TC_CALL_AMBIGUOUS);
            }
            case 'no-match':
                // an overloaded function name no candidate selects is the one error, at the name (2.5.4)
                if (this.failsOnlyByFunctionValue(fnCallNode.args ?? [], candidateTypes)) {
                    return overloadError('unknown-argument', `an overloaded function value given to '${name}' has no overload its parameter takes`);
                }
                return overloadError('no-match',
                    `no overload of '${name}' accepts these arguments; the candidates are ${signatures(outcome.candidates)}`,
                    ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD);
            case 'argument-count': {
                const counts = [...new Set(candidateTypes.map(t => {
                    const min = getMinArity(t.parameters);
                    return min === t.parameters.length ? `${min}` : `${min} to ${t.parameters.length}`;
                }))].sort();
                const given = fnCallNode.args?.length ?? 0;
                return overloadError('argument-count',
                    `Function call argument count mismatch: Expected ${counts.join(' or ')} argument(s), but got ${given}; no overload of '${name}' takes ${given}`,
                    ErrorCode.TC_FUNCTION_CALL_ARG_COUNT_MISMATCH);
            }
            case 'literal-ambiguous':
                // The literal check reports it, at the call.
                return withLiteralOptions(overloadError('literal-ambiguous', `ambiguous literal argument to '${name}'`), outcome.options);
            case 'unknown-argument':
                // The argument's own error is reported where it arises.
                return overloadError('unknown-argument', `the arguments to '${name}' have errors`);
            case 'union-generic':
                // Dispatched per member of the argument's union bound, which checks each member;
                // the link goes to the first candidate that takes this many arguments.
                return candidates[validEntries[outcome.candidates[0]]?.index ?? validEntries[0]?.index ?? 0];
        }
    }

    /**
     * Whether a call no overload accepts would have one without its arguments that are
     * overloaded function names: then each such name reports that no overload of it fits.
     */
    private failsOnlyByFunctionValue(args: readonly ast.Expression[], candidates: readonly FunctionTypeDescription[]): boolean {
        const named = args.flatMap((arg, i) => this.typeProvider.overloadedFunctionValue(arg) !== undefined ? [i] : []);
        if (named.length === 0) return false;
        const rest = args.filter((_, i) => !named.includes(i));
        const reduced = candidates.filter(c => args.length >= getMinArity(c.parameters) && args.length <= c.parameters.length).map(c => ({
            parameters: c.parameters.filter((_, i) => !named.includes(i)),
            genericParameters: c.genericParameters ?? []
        }));
        if (reduced.length === 0) return false;
        const outcome = this.typeProvider.resolveOverload(rest, reduced);
        return outcome.kind !== 'no-match' && outcome.kind !== 'argument-count';
    }

    /**
     * A member call picks among the overloads on the receiver's side (2.9.13): the static
     * methods through the class's name, the instance methods through a value. When only an
     * overload of the other side accepts the arguments, that is the error.
     */
    private wrongSideOverload(call: ast.FunctionCall, name: string, refInfo: ReferenceInfo): CodedLinkingError | undefined {
        if (!ast.isMemberAccess(call.expr) || !call.expr.expr) return undefined;
        let receiver = this.typeUtils.resolveIfReference(this.typeProvider.getType(call.expr.expr));
        if (isNullableType(receiver)) receiver = this.typeUtils.resolveIfReference(receiver.baseType);
        const viaType = isMetaClassType(receiver);
        const cls = isMetaClassType(receiver) ? receiver.baseClass : receiver;
        if (!isClassType(cls) || !ast.isClassType(cls.node)) return undefined;
        const methods = cls.node.methods.filter(m => m.method?.names?.includes(name));
        const right = methods.filter(m => m.isStatic === viaType);
        const wrong = methods.filter(m => m.isStatic !== viaType);
        if (right.length === 0 || wrong.length === 0) return undefined;
        const types = [...right, ...wrong].map(m => this.typeProvider.getType(m));
        if (!types.every(isFunctionType)) return undefined;
        const outcome = this.typeProvider.resolveOverload(call.args ?? [], types);
        if (outcome.kind !== 'resolved' || outcome.index < right.length) return undefined;
        return viaType
            ? { info: refInfo, coded: true, code: ErrorCode.TC_MEMBER_INSTANCE_THROUGH_TYPE,
                message: `'${name}' with these arguments is an instance method: it is reached through a value of the class, not through the class's name` }
            : { info: refInfo, coded: true, code: ErrorCode.TC_MEMBER_STATIC_THROUGH_VALUE,
                message: `'${name}' with these arguments is a static method: it is reached through the class's name, not through a value` };
    }

    /**
     * An overloaded function name used as a value, bare or through a namespace path,
     * denotes the overload whose parameter types its expected function type has exactly
     * (2.5.4, 3.9). A name with one declaration is that declaration.
     */
    private resolveFunctionValue(
        container: ast.QualifiedReference | ast.MemberAccess,
        element: AstNodeDescription,
        scope: Scope,
        refInfo: ReferenceInfo
    ): AstNodeDescription | LinkingError {
        const name = refInfo.reference.$refText;
        const seen = new Set<string>();
        const declarations: AstNodeDescription[] = [];
        for (const d of innermostLevelElements(scope, name)) {
            if (seen.has(d.path)) continue;
            seen.add(d.path);
            if (!(ast.isFunctionDeclaration(d.node) || ast.isBuiltinSymbolFn(d.node))) return element;
            declarations.push(d);
        }
        if (declarations.length < 2) return element;

        const types: FunctionTypeDescription[] = [];
        for (const d of declarations) {
            const type = this.typeProvider.getType(d.node);
            if (!isFunctionType(type)) return element;
            types.push(type);
        }
        // a cast gives no context (3.4.2): its target selects no overload
        const castOperand = ast.isTypeCastExpression(container.$container) && container.$container.left === container;
        let expected = castOperand || this.typeProvider.castContextOnly(container) ? undefined : this.typeProvider.expectedTypeOfFunctionValue(container);
        if (expected && isNullableType(expected)) expected = expected.baseType;
        expected = expected ? this.typeUtils.resolveIfReference(expected) : undefined;
        if (expected && isNullableType(expected)) expected = this.typeUtils.resolveIfReference(expected.baseType);
        const chosen = expected && isFunctionType(expected)
            ? this.typeProvider.selectFunctionValueOverload(types, expected)
            : undefined;
        if (chosen !== undefined) return declarations[chosen];

        const error: OverloadLinkingError = {
            info: refInfo,
            message: expected && isFunctionType(expected)
                ? `ambiguous function value '${name}': no single overload has the parameter types of '${expected.toString()}'`
                : `ambiguous function value '${name}': it names several overloads and nothing gives it a function type to choose one`,
            code: ErrorCode.TC_CALL_AMBIGUOUS,
            overload: 'value',
            target: container
        };
        return error;
    }
}
