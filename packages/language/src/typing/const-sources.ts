import { AstNode, AstUtils } from "langium";
import { ErrorCode } from "../codes/errors.js";
import { isGlobalDeclaration } from "../flow/global-reads.js";
import * as ast from "../generated/ast.js";
import {
    containsGenericType, isArrayType, isClassType, isConstType, isFunctionType, isGenericType, isImplementationType, isInterfaceType, isJoinType, isNullableType, isOpaqueType,
    isSelfType, isStructType, isTupleType, isUnionType, isVariantConstructorType, isVariantType, TypeDescription
} from "./type-c-types.js";
import type { TypeCTypeUtils } from "./type-utils.js";

/** A value that is read-only: what it is (`description`) and where that comes from (`provenance`). */
export interface ReadOnlyFinding {
    readonly description: string;
    readonly provenance: readonly string[];
    /** The declaration that makes a write target read-only, when it is a `let const` name or a const member. */
    readonly binding?: { readonly kind: 'variable' | 'attribute' | 'requirement'; readonly name: string };
}

/**
 * A type mismatch whose reason is a const reference reaching a mutable type is
 * mutability.const-escape (3.7.1: returning a value of a const type through a result type
 * that is not const), not a plain type mismatch.
 */
export function mismatchCode(code: ErrorCode, message: string | undefined): ErrorCode {
    return message?.includes('cannot escape into mutable type') ? ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE : code;
}

/**
 * The code of a returned value that does not fit the result type (3.7.1):
 * mutability.const-escape where the only obstacle is a const qualification the fit would
 * discard, also one inside a contained type; the ordinary mismatch otherwise.
 */
export function returnMismatchCode(code: ErrorCode, message: string | undefined, typeUtils: TypeCTypeUtils, actual: TypeDescription, expected: TypeDescription): ErrorCode {
    const byMessage = mismatchCode(code, message);
    if (byMessage !== code) return byMessage;
    return typeUtils.discardsOnlyConst(actual, expected) ? ErrorCode.TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE : code;
}

/** The provenance chains as one sentence for a diagnostic message. */
export function provenanceText(finding: ReadOnlyFinding): string {
    if (finding.provenance.length === 0) return '';
    return ` Where it comes from: ${finding.provenance.join('; ')}.`;
}

/**
 * Reference kind for const purposes (spec 3.1, 3.7): a value whose referenced object can be
 * changed through it. Structs, classes, arrays, variants and their constructors, interfaces and
 * joins, a tuple holding such a value, possibly nullable, `this` inside an impl, and a pointer
 * opaque handle (native code writes through it, 2.7.2). Strings, numbers, booleans, enums,
 * function values and process, channel and coroutine handles are not. A type parameter is a
 * reference unless its constraint proves it basic (spec 3.7, 3.7.1).
 */
export function isReferenceKind(type: TypeDescription | undefined, typeUtils: TypeCTypeUtils,
                                visiting: ReadonlySet<TypeDescription> = new Set()): boolean {
    if (!type) return false;
    let resolved = typeUtils.resolveDeepIfReference(type);
    if (isNullableType(resolved)) resolved = typeUtils.resolveDeepIfReference(resolved.baseType);
    if (isConstType(resolved)) return true;
    if (isOpaqueType(resolved)) return resolved.isPtr;
    if (isGenericType(resolved)) {
        if (!resolved.constraint || visiting.has(resolved)) return true;
        return isReferenceKind(resolved.constraint, typeUtils, new Set([...visiting, resolved]));
    }
    if (isTupleType(resolved)) return resolved.elementTypes.some(t => isReferenceKind(t, typeUtils, visiting));
    if (isUnionType(resolved)) return resolved.types.some(t => isReferenceKind(t, typeUtils, visiting));
    return isStructType(resolved) || isClassType(resolved) || isArrayType(resolved) || isVariantType(resolved) ||
        isVariantConstructorType(resolved) || isInterfaceType(resolved) || isJoinType(resolved) ||
        isSelfType(resolved) || isImplementationType(resolved);
}

/**
 * Const sources (2.10.2, 3.7): the values the type rules treat as read-only. They are the
 * values the compiler's checker types as read-only: a value of a const type, a `let const`
 * binding, a global, a `let const` attribute, and what is read out of one of them; a local
 * without an annotation has the type of its initializer, and a `foreach` name the element type
 * of its source. A parameter without `mut` is not one: a write through it, and every other
 * route the types do not show, is the analysis of permissions (`operations/analysis`).
 */
export class ConstSources {
    constructor(
        private readonly getType: (node: AstNode) => TypeDescription,
        private readonly typeUtils: TypeCTypeUtils,
        private readonly bindingValueType?: (expr: ast.Expression) => TypeDescription | undefined
    ) {}

    /**
     * Stores and arguments (mutability.const-escape, mutability.const-argument): the value of
     * `expr` is read-only, so it may not reach mutable-reference storage (`kind` 'store') or a
     * `mut` parameter ('argument'). A value typed by a type parameter counts like any reference
     * unless its constraint proves it basic. A pointer handle has no const form (3.1.29): its
     * read-only access is the analysis'. A literal is a fresh object: each of its parts is a
     * store into the new object, checked by `readOnlyLiteralPart`.
     */
    readOnlySource(expr: ast.Expression | undefined, receivingType: TypeDescription | undefined,
                   kind: 'store' | 'argument'): ReadOnlyFinding | undefined {
        // a literal and a lambda are fresh values; a lambda is typed only in its place
        if (!expr || this.literalParts(expr) || ast.isLambdaExpression(expr) || this.isHandle(this.getType(expr))) return undefined;
        // The permission of a value typed by a type parameter lives in the type argument:
        // stored where that same type parameter is the slot type, it keeps it (2.6.5, 3.4.3).
        const syntactic = this.nonFlatConstSource(expr, false);
        if (kind === 'store' && receivingType && this.sameTypeParameter(this.getType(expr), receivingType) && !syntactic) return undefined;
        if (receivingType && this.typeUtils.canReceiveReadOnly(this.getType(expr), receivingType, !!syntactic)) return undefined;
        const original = receivingType ? this.bindingValueType?.(expr) : undefined;
        if (receivingType && original && this.typeUtils.canReceiveReadOnly(original, receivingType, !!syntactic)) return undefined;
        const qualified = this.qualifiedSource(expr);
        if (qualified) return qualified;
        return syntactic ? { description: syntactic.description, provenance: this.syntacticChain(expr) } : undefined;
    }

    /**
     * A part of a struct, array or variant literal that is read-only, stored into a
     * mutable-reference field or element of the literal's receiving type (`receivingType`, the
     * part's slot in it). A literal in a global's initializer does not count: the global is
     * read-only with everything it reaches (3.7).
     */
    readOnlyLiteralPart(part: ast.Expression, receivingType: TypeDescription): ReadOnlyFinding | undefined {
        if (this.inReadOnlyBinding(part) || this.inConstLocalLiteral(part)) return undefined;
        return this.readOnlySource(part, receivingType, 'store');
    }

    /**
     * Whether `node` is in the initializer of a global, with no function between: the global is
     * read-only with everything it reaches (3.7), so a read-only part fits.
     */
    private inReadOnlyBinding(node: AstNode): boolean {
        for (let at: AstNode | undefined = node.$container; at; at = at.$container) {
            if (ast.isFunctionDeclaration(at) || ast.isClassMethod(at) || ast.isImplementationMethodDecl(at) || ast.isLambdaExpression(at)) return false;
            if (ast.isVariableDeclaration(at)) return isGlobalDeclaration(at as AstNode);
        }
        return false;
    }

    /**
     * Whether `node` is an element of an array literal that is, through array literals only, the
     * initializer of a `let const` local: the local is a read-only view of the array, whose
     * elements are read-only too (3.1.29), so a read-only element fits
     * (`let const all: Interval[] = [a, b, c]`). A field of a struct literal still needs a
     * mutable value, as in the compiler.
     */
    private inConstLocalLiteral(node: AstNode): boolean {
        let at: AstNode | undefined = node.$container;
        if (!ast.isExpressionElement(at)) return false;
        while (at && (ast.isExpressionElement(at) || ast.isArrayConstructionExpression(at))) at = at.$container;
        return ast.isVariableDeclaration(at) && at.isConst;
    }

    /** Whether a function, method or lambda body holds `node`. */
    private inFunction(node: AstNode): boolean {
        return AstUtils.getContainerOfType(node, n => ast.isFunctionDeclaration(n) || ast.isClassMethod(n) ||
            ast.isImplementationMethodDecl(n) || ast.isLambdaExpression(n)) !== undefined;
    }

    /**
     * Result escape (mutability.const-escape, 3.7.1): `expr` is returned through `resultType`,
     * which is not const, and is read-only data. A value whose own type is const is refused by
     * the type rules; a literal by its parts.
     */
    constResult(expr: ast.Expression, resultType: TypeDescription): ReadOnlyFinding | undefined {
        if (this.literalParts(expr)) return undefined;
        // a tuple hands each part to its own place in the result
        const places = this.typeUtils.resolveDeepIfReference(resultType);
        if (ast.isTupleExpression(expr) && isTupleType(places) && places.elementTypes.length === expr.expressions.length) {
            for (let i = 0; i < expr.expressions.length; i++) {
                const found = this.constResult(expr.expressions[i], places.elementTypes[i]);
                if (found) return found;
            }
            return undefined;
        }
        const type = this.getType(expr);
        if (this.typeUtils.hasConstAlternative(type) || this.isHandle(type)) return undefined;
        const source = this.nonFlatConstSource(expr, false);
        if (!source || this.typeUtils.canReceiveReadOnly(type, resultType, true)) return undefined;
        return { description: source.description, provenance: this.syntacticChain(expr) };
    }

    /**
     * Spec 2.10.2.2: "Fresh inferred aggregates preserve the qualifications of their stored
     * reference values": `[c]` with `c` a `let const` infers a new mutable array of const
     * elements. The type the compiler's checker gives such a value (a literal, or a local without
     * an annotation bound to one): its type with the parts that are const sources made const.
     * Undefined when no part is.
     */
    heldConstType(expr: ast.Expression): TypeDescription | undefined {
        // read the syntax first: typing a value out of its place (a lambda argument) is not done here
        if (!this.holdsConstName(expr, new Set())) return undefined;
        const type = this.getType(expr);
        const kept = this.constPreserving(expr, new Set());
        return kept !== type ? kept : undefined;
    }

    /** Whether a literal, or a local bound to one, holds a part read out of a const name. */
    private holdsConstName(expr: ast.Expression, seen: Set<AstNode>): boolean {
        if (ast.isQualifiedReference(expr)) {
            const decl = expr.reference?.ref;
            if (!ast.isVariableDeclSingle(decl) || decl.annotation || decl.isConst || !decl.initializer || seen.has(decl) || !this.inFunction(decl)) return false;
            seen.add(decl);
            return this.holdsConstName(decl.initializer, seen);
        }
        if (this.constElementsCall(expr)) return true;
        return (this.literalParts(expr) ?? []).some(part => this.literalParts(part) ? this.holdsConstName(part, seen)
            : this.isPath(part) && this.getConstSource(part) !== undefined);
    }

    /**
     * A call of an array method that gives a new array of its receiver's elements (`slice`,
     * `concat`, `copy`: a result of type `T[]`) through a read-only receiver: the compiler's
     * checker binds `T` to the receiver's read-only element, so the new array holds const
     * elements. Its type, or undefined for any other call or an element that is no reference.
     */
    private constElementsCall(expr: ast.Expression): TypeDescription | undefined {
        if (!ast.isFunctionCall(expr) || !ast.isMemberAccess(expr.expr)) return undefined;
        const target = expr.expr.element?.ref;
        if (!ast.isBuiltinSymbolFn(target) || !ast.isArrayType(target.returnType)) return undefined;
        const receiver = this.typeUtils.resolveDeepIfReference(this.getType(expr.expr.expr));
        if (!isArrayType(receiver) || !isReferenceKind(receiver.elementType, this.typeUtils) ||
            this.typeUtils.hasConstAlternative(receiver.elementType) || !this.readOnlyValue(expr.expr.expr, new Set())) return undefined;
        return this.typeUtils.typeFactory.createArrayType(this.typeUtils.typeFactory.createConstType(receiver.elementType));
    }

    /** A name, or a read out of one: a member, an element, through `!` and casts. */
    private isPath(expr: ast.Expression): boolean {
        const root = this.constPathRoot(expr);
        return ast.isQualifiedReference(root) || ast.isThisExpression(root) || ast.isMemberAccess(root);
    }

    private constPreserving(expr: ast.Expression, seen: Set<AstNode>): TypeDescription {
        const type = this.getType(expr);
        if (ast.isQualifiedReference(expr)) {
            const decl = expr.reference?.ref;
            if (ast.isVariableDeclSingle(decl) && !decl.annotation && !decl.isConst && decl.initializer && !seen.has(decl) && this.inFunction(decl)) {
                seen.add(decl);
                const kept = this.constPreserving(decl.initializer, seen);
                return kept !== this.getType(decl.initializer) ? kept : type;
            }
            return type;
        }
        const elements = this.constElementsCall(expr);
        if (elements) return elements;
        const resolved = this.typeUtils.resolveDeepIfReference(type);
        if (ast.isArrayConstructionExpression(expr) && isArrayType(resolved)) {
            const parts = (expr.values ?? []).filter(ast.isExpressionElement).map(v => v.expr);
            const kept = parts.map(part => this.constPart(part, seen)).find((t, i) => t !== this.getType(parts[i]));
            return kept ? this.typeUtils.typeFactory.createArrayType(kept) : type;
        }
        if (ast.isNamedStructConstructionExpression(expr) && isStructType(resolved)) {
            const given = new Map<string, TypeDescription>();
            for (const field of expr.fields ?? []) {
                if (!ast.isStructFieldKeyValuePair(field) || !field.expr) continue;
                const kept = this.constPart(field.expr, seen);
                if (kept !== this.getType(field.expr)) given.set(field.name, kept);
            }
            if (given.size === 0) return type;
            return this.typeUtils.typeFactory.createStructType(resolved.fields.map(f => given.has(f.name) ? { ...f, type: given.get(f.name)! } : f),
                resolved.isAnonymous, resolved.node);
        }
        return type;
    }

    /** A part of a literal: a const source of reference kind is const, a literal is judged by its parts. */
    private constPart(part: ast.Expression, seen: Set<AstNode>): TypeDescription {
        if (this.literalParts(part) || ast.isQualifiedReference(part)) {
            const kept = this.constPreserving(part, seen);
            if (kept !== this.getType(part)) return kept;
        }
        const type = this.getType(part);
        return this.nonFlatConstSource(part, false) && !this.typeUtils.hasConstAlternative(type)
            ? this.typeUtils.typeFactory.createConstType(type) : type;
    }

    /**
     * A write through `receiver` (`receiver.f = v`, `receiver[i] = v`) is a write through a const
     * reference (mutability.const-write): its type is const, or it is read out of a const source,
     * or a `let const` attribute or a const requirement is on its path (3.1.17, 3.1.18.2).
     */
    readOnlyReceiver(receiver: ast.Expression): ReadOnlyFinding | undefined {
        const fixed = this.constMemberOnPath(receiver);
        if (fixed && this.isConstGuardedType(this.getType(receiver))) {
            return { description: `const ${fixed.kind} '${fixed.name}'`, provenance: [], binding: fixed };
        }
        const root = this.constPathRoot(receiver);
        const decl = ast.isQualifiedReference(root) ? root.reference?.ref : undefined;
        const binding = ast.isVariableDeclaration(decl) && decl.isConst ? { kind: 'variable' as const, name: decl.name } : undefined;
        const qualified = this.qualifiedSource(receiver);
        if (qualified) return binding && this.getConstSource(receiver) ? { ...qualified, binding } : qualified;
        const source = this.nonFlatConstSource(receiver, false);
        if (!source) return undefined;
        return { description: source.description, provenance: this.syntacticChain(receiver), binding };
    }

    /** A const class attribute or const implementation requirement read on the path of `expr`. */
    private constMemberOnPath(expr: ast.Expression): { kind: 'attribute' | 'requirement'; name: string } | undefined {
        for (let e: ast.Expression = expr; ;) {
            if (ast.isMemberAccess(e)) {
                const member: AstNode | undefined = e.element?.ref;
                if (ast.isClassAttributeDecl(member) && member.isConst && !member.isStatic) return { kind: 'attribute', name: member.name };
                if (ast.isImplementationAttributeDecl(member) && member.isConst) return { kind: 'requirement', name: member.name };
                e = e.expr;
            } else if (ast.isIndexAccess(e) || ast.isReverseIndexAccess(e) || ast.isDenullExpression(e)) e = e.expr;
            else if (ast.isTypeCastExpression(e)) e = e.left;
            else return undefined;
        }
    }

    /** Both types are one bare type parameter, possibly nullable. */
    private sameTypeParameter(source: TypeDescription, target: TypeDescription): boolean {
        const bare = (type: TypeDescription) => {
            let resolved = this.typeUtils.resolveDeepIfReference(type);
            if (isNullableType(resolved)) resolved = this.typeUtils.resolveDeepIfReference(resolved.baseType);
            return isGenericType(resolved) ? resolved : undefined;
        };
        const from = bare(source);
        const to = bare(target);
        return from !== undefined && to !== undefined && from.name === to.name && from.declaration === to.declaration;
    }

    /**
     * A value of a const type. A read of a `let const` binding, a global or what is read out of
     * one has the binding's const view as its type: it is described by that binding.
     */
    private qualifiedSource(expr: ast.Expression): ReadOnlyFinding | undefined {
        const type = this.getType(expr);
        if (!this.typeUtils.hasConstAlternative(type)) return undefined;
        const binding = this.nonFlatConstSource(expr, false);
        if (binding) return { description: binding.description, provenance: this.syntacticChain(expr) };
        const text = expr.$cstNode?.text ?? 'value';
        return {
            description: `the const-qualified reference '${text}'`,
            provenance: [...this.syntacticChain(expr), `'${text}' has type '${type.toString()}'`]
        };
    }

    /** A pointer opaque handle, possibly nullable: it has no const form (3.1.29). */
    private isHandle(type: TypeDescription | undefined): boolean {
        if (!type) return false;
        let resolved = this.typeUtils.resolveDeepIfReference(type);
        if (isNullableType(resolved)) resolved = this.typeUtils.resolveDeepIfReference(resolved.baseType);
        return isOpaqueType(resolved) && resolved.isPtr;
    }

    /** The chain of a const source: the binding it starts from, then the reads that reach the value. */
    private syntacticChain(expr: ast.Expression): string[] {
        const at = (n: AstNode) => n.$cstNode ? ` (line ${n.$cstNode.range.start.line + 1})` : '';
        const walk = (e: ast.Expression): string[] | undefined => {
            if (ast.isQualifiedReference(e)) {
                const ref = e.reference?.ref;
                if (isGlobalDeclaration(ref)) return [`'${ref.name}' is a global${at(ref)}`];
                if (ast.isVariableDeclaration(ref) && ref.isConst) return [`'${ref.name}' is declared 'let const'${at(ref)}`];
                return undefined;
            }
            if (ast.isMemberAccess(e) || ast.isIndexAccess(e) || ast.isReverseIndexAccess(e)) {
                const base = walk(e.expr);
                return base ? [...base, `read as '${e.$cstNode?.text ?? ''}'${at(e)}`] : undefined;
            }
            if (ast.isDenullExpression(e)) return walk(e.expr);
            if (ast.isTypeCastExpression(e)) return walk(e.left);
            const branches = ast.isBinaryExpression(e) && e.op === '??' ? [e.left, e.right]
                : ast.isConditionalExpression(e) ? [...e.thens, ...(e.elseExpr ? [e.elseExpr] : [])]
                : ast.isMatchExpression(e) ? [...e.cases.map(c => c.body), ...(e.defaultExpr ? [e.defaultExpr] : [])]
                : [];
            for (const b of branches) {
                const found = walk(b);
                if (found) return found;
            }
            return undefined;
        };
        return [(walk(expr) ?? []).join(' -> ')].filter(c => c.length > 0);
    }

    /**
     * The const source `expr` is, or undefined: a `let const` binding, a global, a `let static
     * const` attribute or a `let const` attribute read on any object, a local without
     * an annotation whose initializer is one (a literal initializer makes the local hold const
     * parts, `heldConstType`, not read-only itself), a `foreach` name over one, what is read out of one
     * (a member, an element, through `!` and casts), a call result that may be one
     * (`callResultSource`), a branch (`??`, `if`, `match`) that may give one, and a literal that holds one. Inside a message builder, a `let const` local is read as
     * its message-local copy, which is not one (3.10.3).
     */
    getConstSource(expr: ast.Expression, seen = new Set<AstNode>()): { description: string } | undefined {
        if (ast.isQualifiedReference(expr)) {
            const ref = expr.reference?.ref;
            if (!ref || seen.has(ref)) return undefined;
            if (isGlobalDeclaration(ref)) return { description: `global '${ref.name}'` };
            if (ast.isVariableDeclaration(ref) && ref.isConst && !this.builderCopy(ref, expr)) return { description: `const variable '${ref.name}'` };
            if (ast.isDestructuringElement(ref) && AstUtils.getContainerOfType(ref, ast.isVariableDeclaration)?.isConst) {
                return this.builderCopy(ref, expr) ? undefined : { description: `const variable '${ref.name}'` };
            }
            seen.add(ref);
            // a message-local copy has the type of the binding without its const: what its initializer gives
            if (ast.isVariableDeclSingle(ref) && !ref.annotation && ref.initializer && !this.literalParts(ref.initializer)) {
                const held = this.getConstSource(ref.initializer, seen);
                return held ? { description: `'${ref.name}', which holds ${held.description}` } : undefined;
            }
            if (ast.isIteratorVar(ref) && ast.isForEachIterator(ref.$container)) {
                const source = this.getConstSource(ref.$container.collection, seen);
                return source ? { description: `'${ref.name}', an element of ${source.description}` } : undefined;
            }
            return undefined;
        }
        if (ast.isMemberAccess(expr)) {
            const member: AstNode | undefined = expr.element?.ref;
            if ((ast.isClassAttributeDecl(member) && member.isConst && !member.isStatic) || (ast.isImplementationAttributeDecl(member) && member.isConst)) {
                return { description: `const attribute '${member.name}'` };
            }
            // a `let static const` attribute holds const data, as a global does (3.1.17); a global named through its namespace is one (2.4)
            if (ast.isClassAttributeDecl(member) && member.isConst && member.isStatic) return { description: `static const attribute '${member.name}'` };
            if (isGlobalDeclaration(member)) return { description: `global '${member.name}'` };
            const base = this.getConstSource(expr.expr, seen);
            if (!base) return undefined;
            const element = expr.element?.ref;
            const memberName = element && 'name' in element ? element.name : 'member';
            return { description: `${base.description}.${memberName}` };
        }
        if (ast.isIndexAccess(expr) || ast.isReverseIndexAccess(expr)) {
            const base = this.getConstSource(expr.expr, seen);
            return base ? { description: `an element of ${base.description}` } : undefined;
        }
        if (ast.isDenullExpression(expr)) return this.getConstSource(expr.expr, seen);
        if (ast.isFunctionCall(expr)) return this.callResultSource(expr, seen);
        if (ast.isTypeCastExpression(expr)) return this.getConstSource(expr.left, seen);
        if (ast.isBinaryExpression(expr) && expr.op === '??') {
            return this.getConstSource(expr.left, seen) ?? this.getConstSource(expr.right, seen);
        }
        const branches = ast.isConditionalExpression(expr) ? [...expr.thens, ...(expr.elseExpr ? [expr.elseExpr] : [])]
            : ast.isMatchExpression(expr) ? [...expr.cases.map(c => c.body), ...(expr.defaultExpr ? [expr.defaultExpr] : [])]
            : undefined;
        if (branches) {
            for (const branch of branches) {
                const found = this.getConstSource(branch, seen);
                if (found) return found;
            }
            return undefined;
        }
        // A literal that wraps a non-flat const source is itself const: its field or element
        // aliases the const object.
        for (const part of this.literalParts(expr) ?? []) {
            const found = this.nonFlatConstSource(part, true, seen);
            if (found) return { description: `a literal holding ${found.description}` };
        }
        return undefined;
    }

    /**
     * The result of a call is read-only as the compiler's checker types it (`const_receiver_call`,
     * `const_actual_result`): a method called through a read-only receiver, when its body may give
     * back what the receiver holds; a read-only argument for a parameter without `mut` (and of no
     * const or type-parameter type), when the body may give it back or is not known. The result
     * of an extern function may be any of its reference arguments (3.7.1). A pointer handle has
     * no const form (3.1.29).
     */
    private callResultSource(call: ast.FunctionCall, seen: Set<AstNode>): { description: string } | undefined {
        const result = this.getType(call);
        if (!this.isConstGuardedType(result) || this.typeUtils.hasConstAlternative(result) || this.isHandle(result)) return undefined;
        const callee = call.expr;
        const text = `the result of '${callee.$cstNode?.text ?? 'the call'}'`;
        const target = ast.isMemberAccess(callee) ? callee.element?.ref : ast.isQualifiedReference(callee) ? callee.reference?.ref : undefined;
        const method = ast.isMethodHeader(target) ? target.$container : target;
        if (ast.isMemberAccess(callee) && (ast.isClassMethod(method) || ast.isImplementationMethodDecl(method)) && !method.isStatic) {
            const receiver = this.readOnlyValue(callee.expr, seen);
            if (receiver && method.method?.flowsSelf && (!(method.body || method.expr) || this.bodyMayReturn(method.body ?? method.expr, undefined))) {
                return { description: `${text}, which may hold ${receiver.description}` };
            }
        }
        const extern = ast.isFFIMethodHeader(target);
        const decl = ast.isFunctionDeclaration(target) || ast.isClassMethod(method) || ast.isImplementationMethodDecl(method) ? (ast.isFunctionDeclaration(target) ? target : method) : undefined;
        const declared = decl ? (ast.isFunctionDeclaration(decl) ? decl.header?.args : (decl as ast.ClassMethod).method?.header?.args) ?? [] : undefined;
        let fn = this.typeUtils.resolveIfReference(this.getType(callee));
        if (isNullableType(fn)) fn = this.typeUtils.resolveIfReference(fn.baseType);
        const params = isFunctionType(fn) ? fn.parameters : [];
        for (let i = 0; i < call.args.length; i++) {
            const arg = call.args[i];
            if (!params[i]?.flows && !declared?.[i]?.flows) continue;
            if (ast.isLambdaExpression(arg) || !this.isConstGuardedType(this.getType(arg)) || this.isHandle(this.getType(arg))) continue;
            const held = this.readOnlyValue(arg, seen);
            if (!held) continue;
            if (!extern) {
                const param = params[i];
                if (!param || param.isMut || this.typeUtils.hasConstAlternative(param.type) || containsGenericType(param.type) ||
                    (this.typeUtils.holdsReadOnly(this.getType(arg)) && this.typeUtils.holdsReadOnly(param.type))) continue;
                const body = decl ? (decl as { body?: AstNode; expr?: AstNode }).body ?? (decl as { expr?: AstNode }).expr : undefined;
                if (body && declared?.[i] && !this.bodyMayReturn(body, declared[i])) continue;
            }
            return { description: `${text}, which may be ${held.description}` };
        }
        return undefined;
    }

    /** A value that is read-only by its type or as a const source. */
    private readOnlyValue(expr: ast.Expression, seen: Set<AstNode>): { description: string } | undefined {
        const type = this.getType(expr);
        if (this.typeUtils.hasConstAlternative(type) || this.typeUtils.holdsReadOnly(type)) return { description: `'${expr.$cstNode?.text ?? 'value'}'` };
        return this.getConstSource(expr, seen);
    }

    /**
     * Whether a body may give back what `root` holds (the compiler's `body_may_return`): a
     * parameter, or the receiver when `root` is undefined. A local bound or assigned from a value
     * that names it, and a `foreach` name over one, name it too; a `return` of such a value, or a
     * `match` on one, may give it back. An element or the length of a root array of copied
     * values is a copy.
     */
    bodyMayReturn(body: AstNode | undefined, root: AstNode | undefined): boolean {
        if (!body) return false;
        const tainted = new Set<AstNode>();
        const rootType = root ? this.getType(root) : undefined;
        const resolvedRoot = rootType ? this.typeUtils.resolveDeepIfReference(rootType) : undefined;
        const copies = !!resolvedRoot && isArrayType(resolvedRoot) && !isReferenceKind(resolvedRoot.elementType, this.typeUtils);
        const isRoot = (e: AstNode | undefined) => !!e && (root ? ast.isQualifiedReference(e) && e.reference?.ref === root : ast.isThisExpression(e));
        const mentions = (e: AstNode | undefined): boolean => {
            if (!e) return false;
            if (ast.isThisExpression(e)) return !root;
            if (ast.isQualifiedReference(e)) { const r = e.reference?.ref; return !!r && (r === root || tainted.has(r)); }
            const copied = copies && ((ast.isIndexAccess(e) || ast.isReverseIndexAccess(e)) && isRoot(e.expr) ||
                ast.isMemberAccess(e) && isRoot(e.expr) && e.element?.$refText === 'length');
            for (const child of AstUtils.streamContents(e)) {
                if (copied && child === (e as { expr?: AstNode }).expr) continue;
                if (mentions(child)) return true;
            }
            return false;
        };
        if (!ast.isBlockStatement(body)) return mentions(body);
        for (let pass = 0; pass < 3; pass++) {
            for (const n of AstUtils.streamAst(body)) {
                if (ast.isReturnStatement(n) && mentions(n.expr)) return true;
                if ((ast.isMatchStatement(n) || ast.isMatchExpression(n)) && mentions(n.target)) return true;
                if (ast.isVariableDeclSingle(n) && mentions(n.initializer)) tainted.add(n);
                if ((ast.isVariableDeclArrayDestructuring(n) || ast.isVariableDeclStructDestructuring(n) || ast.isVariableDeclTupleDestructuring(n)) &&
                    mentions(n.initializer)) n.elements.forEach(el => tainted.add(el));
                if (ast.isForEachIterator(n) && mentions(n.collection)) tainted.add(n.valueVar);
                if (ast.isForEachTupleIterator(n) && mentions(n.collection)) n.vars.forEach(v => tainted.add(v));
                if (ast.isBinaryExpression(n) && n.op === '=' && ast.isQualifiedReference(n.left) && n.left.reference?.ref && mentions(n.right)) {
                    tainted.add(n.left.reference.ref);
                }
            }
        }
        return false;
    }

    /** Inside a message builder that does not declare `decl`, its name reads the message-local copy (3.10.3). */
    private builderCopy(decl: AstNode, at: AstNode): boolean {
        for (let node: AstNode = at; node.$container; node = node.$container) {
            const parent: AstNode = node.$container;
            if (ast.isChannelBuilderExpression(parent) && parent.target !== node) return !AstUtils.hasContainerOfType(decl, c => c === parent);
        }
        return false;
    }

    /**
     * The component expressions of a struct, anonymous-struct or array literal. Spreads (`...a`)
     * are left out: they copy their source and have their own const check (TCE152).
     */
    private literalParts(expr: ast.Expression): ast.Expression[] | undefined {
        if (ast.isNamedStructConstructionExpression(expr)) {
            return (expr.fields ?? []).filter(ast.isStructFieldKeyValuePair).map(f => f.expr);
        }
        if (ast.isAnonymousStructConstructionExpression(expr)) return [];
        if (ast.isArrayConstructionExpression(expr)) return (expr.values ?? []).filter(ast.isExpressionElement).map(v => v.expr);
        return undefined;
    }

    /**
     * A const source that can leak write access when shared: a value of reference kind read out of
     * a binding of reference kind. A literal or branch is judged by its parts (literals only when
     * `literals` is set).
     */
    nonFlatConstSource(expr: ast.Expression | undefined, literals = true, seen = new Set<AstNode>()): { description: string } | undefined {
        if (!expr) return undefined;
        const coalesce = ast.isBinaryExpression(expr) && expr.op === '??';
        if (coalesce || ast.isConditionalExpression(expr) || ast.isMatchExpression(expr)) {
            const branches = ast.isBinaryExpression(expr) ? [expr.left, expr.right]
                : ast.isConditionalExpression(expr) ? [...expr.thens, ...(expr.elseExpr ? [expr.elseExpr] : [])]
                : [...expr.cases.map(c => c.body), ...(expr.defaultExpr ? [expr.defaultExpr] : [])];
            for (const branch of branches) {
                const found = this.nonFlatConstSource(branch, literals, seen);
                if (found) return found;
            }
            return undefined;
        }
        const parts = this.literalParts(expr);
        if (parts) {
            if (!literals) return undefined;
            for (const part of parts) {
                const found = this.nonFlatConstSource(part, true, seen);
                if (found) return { description: `a literal holding ${found.description}` };
            }
            return undefined;
        }
        const source = this.getConstSource(expr, seen);
        if (!source) return undefined;
        const guarded = (e: ast.Expression) => this.isConstGuardedType(this.getType(e));
        return guarded(expr) && guarded(this.constPathRoot(expr)) ? source : undefined;
    }

    /** Whether `const` reaches into a value of this type: a reference kind (isReferenceKind). */
    isConstGuardedType(type: TypeDescription): boolean {
        return isReferenceKind(type, this.typeUtils);
    }

    /**
     * The binding a read or write path starts from: `p` in `p!.items[0].x`; `C.s` in `C.s.x`
     * with `s` a static attribute, and `ns.g` with `g` a global of a namespace.
     */
    constPathRoot(expr: ast.Expression): ast.Expression {
        for (;;) {
            if (ast.isMemberAccess(expr) && ((ast.isClassAttributeDecl(expr.element?.ref) && expr.element.ref.isStatic) ||
                isGlobalDeclaration(expr.element?.ref))) return expr;
            if (ast.isMemberAccess(expr) || ast.isIndexAccess(expr) || ast.isReverseIndexAccess(expr) ||
                ast.isDenullExpression(expr)) expr = expr.expr;
            else if (ast.isTypeCastExpression(expr)) expr = expr.left;
            else return expr;
        }
    }
}
