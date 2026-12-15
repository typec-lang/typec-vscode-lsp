/**
 * What the compiler's checker stamps on a node and the lowering reads (`rvar`, `rfn`, `rmethod`,
 * `exhaustive`, `const_truth`, …), answered from the language server's linked tree and types.
 */

import { AstUtils, type AstNode, type LangiumDocument } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import { MatchCoverage } from '../flow/match-coverage.js';
import { isGlobalDeclaration } from '../flow/global-reads.js';
import { isClassType, isGenericType, isInterfaceType, isJoinType, type MethodType, type TypeDescription } from '../typing/type-c-types.js';
import type { Param } from './form.js';
import type { Sems } from './sem.js';
import { initOrder } from './order.js';

/** A method of a class, interface, `impl` or prototype, as the compiler's `tc_method`. */
export interface Method {
    header: ast.MethodHeader;
    /** The `ClassMethod`, or the header for an interface method. */
    node: AstNode;
    names: readonly string[];
    params: Param[];
    isStatic: boolean;
    isPure: boolean;
    generics: readonly ast.GenericType[];
    body: ast.BlockStatement | undefined;
    expr: ast.Expression | undefined;
    /** It has a body: written, or empty for a class, `impl` or prototype method declared without one. */
    code: boolean;
    /** The class, interface or `impl` body the method is written in, or the prototype. */
    lexical: AstNode | undefined;
    /** The declaration of `lexical`, or the type a prototype extends. */
    lexicalDecl: ast.TypeDeclaration | undefined;
    prototype: boolean;
    line: number;
}

export class Facts {
    private readonly methods = new WeakMap<ast.MethodHeader, Method>();
    private ranks: Map<AstNode, number> | undefined;

    constructor(readonly services: TypeCServices, readonly sems: Sems) {}

    private get provider() { return this.services.typing.TypeProvider; }

    documentOf(node: AstNode): LangiumDocument | undefined {
        try { return AstUtils.getDocument(node); } catch { return undefined; }
    }

    pathOf(node: AstNode): string {
        return this.documentOf(node)?.uri.fsPath ?? '?';
    }

    // ---- declarations ----

    method(header: ast.MethodHeader | undefined): Method | undefined {
        if (!header) return undefined;
        let m = this.methods.get(header);
        if (m) return m;
        const cm = ast.isClassMethod(header.$container) ? header.$container : undefined;
        const lexical = cm ? cm.$container : header.$container;
        const lexicalDecl = ast.isStructPrototypeDeclaration(lexical)
            ? (ast.isTypeDeclaration(lexical.target?.ref) ? lexical.target.ref : undefined)
            : ast.isTypeDeclaration(lexical?.$container) ? lexical.$container : undefined;
        m = {
            header, node: cm ?? header, names: header.names, params: this.paramsOf(header),
            isStatic: !!(cm?.isStatic || header.isStatic), isPure: !cm?.isStatic && !header.isStatic && !header.isMut, generics: header.genericParameters ?? [],
            body: cm?.body, expr: cm?.expr, code: !!cm, lexical, lexicalDecl, prototype: ast.isStructPrototypeDeclaration(lexical),
            line: (cm ?? header).$cstNode ? (cm ?? header).$cstNode!.range.start.line + 1 : 0
        };
        this.methods.set(header, m);
        return m;
    }

    /** The method a member reference or a method type names. */
    methodOfNode(node: AstNode | undefined): Method | undefined {
        if (ast.isClassMethod(node)) return this.method(node.method);
        if (ast.isMethodHeader(node)) return this.method(node);
        return undefined;
    }

    paramsOf(node: AstNode | undefined): Param[] {
        const param = (p: ast.FunctionParameter): Param =>
            ({ name: p.name, isMut: p.isMut, constType: ast.isConstType(p.type), def: p.defaultValue, node: p });
        if (ast.isWhenExpression(node)) return [{ name: node.binder?.name, isMut: true, constType: false, def: undefined, node: node.binder ?? node }];
        if (ast.isChannelBuilderExpression(node)) return [];
        const header = ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isMethodHeader(node) || ast.isFFIMethodHeader(node)
            ? node.header : undefined;
        if (ast.isBuiltinSymbolFn(node)) return node.args.map(param);
        if (!header) return [];
        return [...header.args.map(param), ...(header.restGroups ?? []).flatMap(g => g.params.map(param))];
    }

    /** The code of a body: a block, or a value it returns. */
    code(node: AstNode | undefined): { block?: ast.BlockStatement; value?: ast.Expression } {
        if (ast.isFunctionDeclaration(node) || ast.isLambdaExpression(node) || ast.isClassMethod(node)) return { block: node.body, value: node.expr };
        if (ast.isWhenExpression(node)) return { block: node.block, value: node.expr };
        if (ast.isChannelBuilderExpression(node)) return { block: node.block?.body, value: node.expr };
        if (ast.isExpression(node)) return { value: node };
        return {};
    }

    isNested(d: AstNode | undefined): boolean {
        return ast.isFunctionDeclaration(d) && ast.isFunctionDeclarationStatement(d.$container);
    }

    /** `ns.inner.` for a declaration inside namespaces. */
    namespacePrefix(node: AstNode): string {
        let s = '';
        for (let c = node.$container; c; c = c.$container) if (ast.isNamespaceDecl(c)) s = `${c.name}.${s}`;
        return s;
    }

    destructured(v: ast.VariableDeclaration | ast.VariableDeclTupleDestructuring): ast.DestructuringElement[] | undefined {
        return ast.isVariableDeclArrayDestructuring(v) || ast.isVariableDeclStructDestructuring(v) || ast.isVariableDeclTupleDestructuring(v)
            ? v.elements : undefined;
    }

    /** A global: a `let` at module or namespace level, or one name of its destructuring. */
    isGlobal(node: AstNode | undefined): boolean {
        if (isGlobalDeclaration(node)) return true;
        const statement = node?.$container?.$container?.$container;
        return ast.isDestructuringElement(node) && ast.isVariableDeclarationStatement(statement) &&
            (ast.isModule(statement.$container) || ast.isNamespaceDecl(statement.$container));
    }

    /**
     * A name the checker types read-only: a `let const` local, a global, a const attribute, and a
     * local without an annotation, or a `foreach` name, whose value is read out of one (its type is
     * the read-only type of its initializer or of the element).
     */
    constByName(e: AstNode, seen = new Set<AstNode>()): boolean {
        if (!ast.isQualifiedReference(e) && !ast.isMemberAccess(e)) return false;
        const r = this.ref(e);
        if (this.isGlobal(r)) return true;
        if (ast.isVariableDeclSingle(r)) {
            // a message builder reads the message-local copy of a local it captures: its type without the binding's const
            if (r.isConst && !this.builderCopy(r, e)) return true;
            return !r.annotation && this.readOut(r.initializer, r, seen);
        }
        if (ast.isIteratorVar(r) && ast.isForEachIterator(r.$container)) return this.readOut(r.$container.collection, r, seen);
        if (ast.isDestructuringElement(r)) return r.$container.isConst === true;
        if (ast.isClassAttributeDecl(r) || ast.isImplementationAttributeDecl(r)) return r.isConst;
        return false;
    }

    /**
     * Whether `at` reads the message-local copy of `decl` (3.10.3): a message builder that does not
     * declare it holds `at`, with no function between.
     */
    private builderCopy(decl: AstNode, at: AstNode): boolean {
        for (let node: AstNode = at; node.$container; node = node.$container) {
            const parent: AstNode = node.$container;
            if (ast.isLambdaExpression(parent) || ast.isFunctionDeclaration(parent)) return false;
            if (ast.isChannelBuilderExpression(parent) && parent.target !== node) return !AstUtils.hasContainerOfType(decl, c => c === parent);
        }
        return false;
    }

    /** Whether `e` is read out of a name the checker types read-only (`p`, `p.q`, `p[i]`, through `!` and casts). */
    private readOut(e: AstNode | undefined, decl: AstNode, seen: Set<AstNode>): boolean {
        if (seen.has(decl)) return false;
        seen.add(decl);
        for (let at = e; at;) {
            if ((ast.isQualifiedReference(at) || ast.isMemberAccess(at)) && this.constByName(at, seen)) return true;
            if (ast.isMemberAccess(at) || ast.isIndexAccess(at) || ast.isReverseIndexAccess(at) || ast.isDenullExpression(at)) at = at.expr;
            else if (ast.isTypeCastExpression(at)) at = at.left;
            else return false;
        }
        return false;
    }

    /** The checker's place in the order of initialization of a global or static attribute. */
    rank(node: AstNode): number {
        this.ranks ??= initOrder(this, this.documentOf(node));
        return this.ranks.get(node) ?? 0;
    }

    /** A class method that answers a read-only method of an interface the class names. */
    answersPure(owner: ast.TypeDeclaration, m: Method, depth = 0): boolean {
        if (depth > 8) return false;
        const def = owner.definition;
        const supers = ast.isClassType(def) || ast.isInterfaceType(def) ? def.superTypes : [];
        for (const s of supers) {
            const d = ast.isReferenceType(s) ? s.field?.ref : undefined;
            if (!ast.isTypeDeclaration(d) || !ast.isInterfaceType(d.definition)) continue;
            if (d.definition.methods.some(h => !h.isMut && !h.isStatic && h.names.some(n => m.names.includes(n)))) return true;
            if (this.answersPure(d, m, depth + 1)) return true;
        }
        return false;
    }

    /** The class has its own method for an adopted one: same count of parameters, same staticness, a shared name. */
    overridden(cls: ast.ClassType, m: Method): boolean {
        return cls.methods.some(cm => {
            const h = this.method(cm.method);
            return !!h && h.header !== m.header && h.params.length === m.params.length && h.isStatic === m.isStatic &&
                h.names.some(n => m.names.includes(n));
        });
    }

    // ---- names ----

    /** What a name refers to. */
    ref(node: ast.QualifiedReference | ast.MemberAccess): AstNode | undefined {
        try { return ast.isQualifiedReference(node) ? node.reference?.ref : node.element?.ref; } catch { return undefined; }
    }

    /** A name or member that is no value: a type, a namespace, an extern (`ops_is_value`). */
    isValue(e: AstNode | undefined, L: { find(name: string | undefined, key?: AstNode): number }): boolean {
        if (!e) return false;
        if (ast.isQualifiedReference(e)) {
            const r = this.ref(e);
            if (ast.isTypeDeclaration(r) || ast.isNamespaceDecl(r) || ast.isExternFFIDecl(r) || ast.isGenericType(r)) return false;
            return !!r || L.find(e.reference.$refText) >= 0;
        }
        if (ast.isMemberAccess(e)) {
            const r = this.ref(e);
            if (ast.isTypeDeclaration(r) || ast.isNamespaceDecl(r)) return false;
            if (this.isGlobal(r) || ast.isFunctionDeclaration(r) || ast.isFFIMethodHeader(r) || ast.isEnumCase(r)) return true;
            if (ast.isClassAttributeDecl(r) && r.isStatic) return true;
            return this.isValue(e.expr, L);
        }
        return true;
    }

    // ---- methods of calls and operators ----

    /** The method a call calls through a member, or through a `()` method of its callee. */
    callMethod(call: ast.FunctionCall): { method: Method | undefined; viaCallee: boolean } {
        if (ast.isMemberAccess(call.expr)) {
            const m = this.methodOfNode(this.ref(call.expr));
            if (m) return { method: m, viaCallee: true };
        }
        const sel = this.selected(call);
        return { method: sel, viaCallee: false };
    }

    /** The operator method of a binary, compound assignment, index or call (`operatorSelection`). */
    selected(node: AstNode): Method | undefined {
        const s = this.provider.operatorSelection(node);
        if (s?.outcome.kind === 'union-generic') return this.methodOfType(s.methods[s.outcome.candidates[0] ?? 0]);
        if (!s || s.outcome.kind !== 'resolved') return undefined;
        return this.methodOfType(s.methods[s.outcome.index]);
    }

    methodOfType(m: MethodType | undefined): Method | undefined {
        return m?.node ? this.method(m.node) : undefined;
    }

    /** A unary operator method (`-`, `!`, `~`, `++`, `--`, `#`) of the operand's type: the one with no parameter. */
    unaryMethod(operand: AstNode, op: string, t: TypeDescription | undefined): Method | undefined {
        if (!t) return undefined;
        const ms = this.provider.operatorMethodsOf(this.sems.bare(t) ?? t, op).filter(m => m.parameters.length === 0);
        return this.methodOfType(ms[0]);
    }

    /** A binary operator method of the left operand's type for an operand (a step `x op= v` built by the checker). */
    binaryMethod(op: string, t: TypeDescription | undefined): Method | undefined {
        if (!t) return undefined;
        const ms = this.provider.operatorMethodsOf(this.sems.bare(t) ?? t, op).filter(m => m.parameters.length === 1);
        return this.methodOfType(ms[0]);
    }

    /** A method of a type by name: of a class, an interface, a join, a struct with a prototype (`method_of`). */
    methodNamed(t: TypeDescription | undefined, name: string): Method | undefined {
        if (!t) return undefined;
        return this.methodOfType(this.provider.operatorMethodsOf(this.sems.bare(t) ?? t, name)[0]);
    }

    /** The member of a join that declares a method (`join_member_declaring`). */
    joinMember(t: TypeDescription, name: string): TypeDescription | undefined {
        const b = this.sems.bare(t);
        if (!b || !isJoinType(b)) return b;
        return b.types.find(m => this.methodNamed(m, name)) ?? b;
    }

    /** The bound of a type parameter (`generic_constraint`). */
    bound(t: TypeDescription | undefined): TypeDescription | undefined {
        const b = this.sems.bare(t);
        return b && isGenericType(b) ? b.constraint : undefined;
    }

    /** Whether a class or interface type is an interface (the target of a call through it is a contract). */
    isInterface(t: TypeDescription | undefined): boolean {
        const r = t ? this.sems.resolve(this.sems.bare(t) ?? t) : undefined;
        return !!r && (isInterfaceType(r) || isJoinType(r));
    }

    isClass(t: TypeDescription | undefined): boolean {
        const r = t ? this.sems.resolve(this.sems.bare(t) ?? t) : undefined;
        return !!r && isClassType(r);
    }

    // ---- statements ----

    exhaustive(match: ast.MatchStatement | ast.MatchExpression): boolean {
        const arms = match.cases.map(c => ({ patterns: [c.pattern, ...c.morePatterns], guard: c.guard }));
        const cover = new MatchCoverage(this.provider, this.services.typing.TypeUtils)
            .check(match.target, arms, ast.isMatchExpression(match) && !!match.defaultExpr);
        return cover?.exhaustive ?? true;
    }

    /** A condition known to be true or false: a literal, its negation, a `let const` bool with a literal initializer. */
    constTruth(e: AstNode | undefined): boolean | undefined {
        if (ast.isTrueBooleanLiteral(e)) return true;
        if (ast.isFalseBooleanLiteral(e)) return false;
        if (ast.isUnaryExpression(e) && e.op === '!') {
            const t = this.constTruth(e.expr);
            return t === undefined ? undefined : !t;
        }
        if (ast.isQualifiedReference(e)) {
            const r = this.ref(e);
            if (ast.isVariableDeclSingle(r) && r.isConst && (ast.isTrueBooleanLiteral(r.initializer) || ast.isFalseBooleanLiteral(r.initializer)))
                return ast.isTrueBooleanLiteral(r.initializer);
        }
        return undefined;
    }

    /** A bare name in a pattern that names a type, not a binding. */
    typePattern(p: ast.VariablePattern): boolean {
        return this.provider.isTypePattern(p);
    }
}
