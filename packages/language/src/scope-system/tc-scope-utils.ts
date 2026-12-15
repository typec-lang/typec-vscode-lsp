import { AstNode, AstNodeDescription, AstUtils, LinkingError, MapScope, MultiMapScope, ReferenceInfo, Scope, StreamScope } from "langium";
import * as ast from "../generated/ast.js";

type ReferencableSymbol =
    ast.VariableDeclaration |
    ast.DestructuringElement |
    ast.FunctionDeclaration |
    ast.TypeDeclaration |
    ast.NamespaceDecl |
    ast.FunctionParameter |
    ast.FunctionTypeParameter |
    ast.GenericType |
    ast.ExternFFIDecl |
    ast.SubModule |
    ast.BuiltinDefinition |
    ast.ClassAttributeDecl |
    ast.ClassMethod |
    ast.MethodHeader |
    ast.VariantConstructor |
    ast.IteratorVar |
    ast.SelectRecvVar |
    ast.WhenBinder |
    ast.VariablePattern |
    ast.StructPatternField |
    ast.ImplementationAttributeDecl;


export function isWithinClass(container: AstNode): boolean {
    const parentClass = AstUtils.getContainerOfType(container, ast.isClassType);
    return parentClass !== null;
}

/** A class member that a bare name names, with the class that declares it. */
export interface BareClassMember {
    member: ast.ClassAttributeDecl | ast.ImplementationAttributeDecl | ast.ClassMethod;
    classType: ast.ClassType | ast.ImplementationType;
    /** The name of the class's type declaration, when it has one. */
    className: string | undefined;
    /** The reference sits in static code of that class, which has no current instance. */
    inStaticCode: boolean;
}

/**
 * The member of an enclosing class named `name`, innermost class first. A bare name
 * never resolves to such a member (3.1.17, class.bare-member); this names the member
 * so the unresolved reference can say how to reach it.
 */
export function findEnclosingClassMember(node: AstNode, name: string): BareClassMember | undefined {
    let classType = AstUtils.getContainerOfType(node.$container, n => ast.isClassType(n) || ast.isImplementationType(n));
    while (classType) {
        const member = classType.attributes.find(a => a.name === name)
            ?? classType.methods.find(m => m.method?.names.includes(name));
        if (member) {
            const decl = classType.$container;
            const className = ast.isTypeDeclaration(decl) ? decl.name : undefined;
            return { member, classType, className, inStaticCode: isInStaticCodeOf(node, classType) };
        }
        classType = AstUtils.getContainerOfType(classType.$container, n => ast.isClassType(n) || ast.isImplementationType(n));
    }
    return undefined;
}

function isInStaticCodeOf(node: AstNode, classType: ast.ClassType | ast.ImplementationType): boolean {
    let current: AstNode | undefined = node;
    while (current && current.$container !== classType) {
        current = current.$container;
    }
    if (!current) {
        return false;
    }
    if (ast.isClassMethod(current) || ast.isClassAttributeDecl(current)) {
        return current.isStatic;
    }
    return current.$containerProperty === 'staticBlock';
}

/** The message for a bare name that names a member of an enclosing class (class.bare-member). */
export function bareClassMemberMessage(name: string, found: BareClassMember): string {
    const owner = found.className ? `class '${found.className}'` : 'the enclosing class';
    const kind = ast.isClassMethod(found.member) ? 'method' : 'field';
    const prefix = `A bare name does not reach class members: '${name}' is`;
    if (found.member.isStatic) {
        return `${prefix} a static ${kind} of ${owner}. Write '${found.className ?? 'Class'}.${name}'.`;
    }
    if (found.inStaticCode) {
        return `${prefix} an instance ${kind} of ${owner}, and static code has no current instance. Access it through an explicit instance receiver.`;
    }
    return `${prefix} an instance ${kind} of ${owner}. Write 'this.${name}'.`;
}

/** Marks a linking error whose bare name names a member of an enclosing class. */
export interface BareClassMemberLinkingError extends LinkingError {
    code: string;
    bareClassMember: BareClassMember;
}

export function isBareClassMemberLinkingError(error: unknown): error is BareClassMemberLinkingError {
    return typeof error === 'object' && error !== null && 'bareClassMember' in error;
}

/** A name that does not link for a reason a rule names: reported under that rule's code. */
export interface CodedLinkingError extends LinkingError {
    code: string;
    coded: true;
}

export function isCodedLinkingError(error: unknown): error is CodedLinkingError {
    return typeof error === 'object' && error !== null && 'coded' in error;
}

/**
 * Marks a linking error from overload resolution (3.9): a call no overload accepts, a
 * call several overloads accept equally, or an overloaded function used as a value
 * without one overload matching its expected type. `code` is the diagnostic to report;
 * without one, the problem is reported elsewhere (an ambiguous literal by the literal
 * check, an argument's own error where it arises) and the reference stays silent.
 */
export interface OverloadLinkingError extends LinkingError {
    code?: string;
    overload: 'argument-count' | 'no-match' | 'ambiguous' | 'literal-ambiguous' | 'unknown-argument' | 'value';
    /** The node the diagnostic is reported on: the call, or the name used as a value. */
    target: AstNode;
    /** For an ambiguous literal, the types the literal could take. */
    literalOptions?: string[];
}

export function isOverloadLinkingError(error: unknown): error is OverloadLinkingError {
    return typeof error === 'object' && error !== null && 'overload' in error;
}

/**
 * The elements named `name` from the first level of the scope chain that declares it,
 * without consulting the levels outside it: an inner declaration hides the whole outer
 * overload set (2.2.4, 3.8). A scope of an unknown kind is treated as a single level.
 */
export function innermostLevelElements(scope: Scope, name: string): Iterable<AstNodeDescription> {
    let level: Scope | undefined = scope;
    while (level) {
        let local: readonly AstNodeDescription[];
        let outer: Scope | undefined;
        if (level instanceof StreamScope) {
            local = level.elements.filter(e => e.name === name).toArray();
            outer = level.outerScope;
        } else if (level instanceof MapScope) {
            const e = level.elements.get(name);
            local = e ? [e] : [];
            outer = level.outerScope;
        } else if (level instanceof MultiMapScope) {
            local = level.elements.get(name);
            outer = level.outerScope;
        } else {
            return level.getElements(name);
        }
        if (local.length > 0) {
            return local;
        }
        level = outer;
    }
    return [];
}

export function isMemberResolution(container: AstNode, context: ReferenceInfo): boolean {
    // Check if we're resolving a member/method in any form
    if (ast.isMemberAccess(container) && (context.property === 'element')) {
        return true;
    }

    // Check if we're in a QualifiedReference and resolving a member/method
    if (container.$type === ast.QualifiedReference.$type) {
        // If we're resolving methods or members arrays
        if (context.property === 'methods' || context.property === 'members') {
            return true;
        }
    }

    // Handle edge case: parser creates TypeGuard in expression context
    // This happens when typing "result." and triggering autocomplete in a return statement
    // The parser ambiguously interprets it as a potential TypeGuard (x is Type)
    // but it's actually member access on an expression
    if (ast.isTypeGuard(container) && context.property === 'param' && context.reference.$refText === '') {
        // Empty reference text suggests we're at autocomplete position after a dot
        // Check if parent is a QualifiedReference in expression context
        if (ast.isQualifiedReference(container.$container)) {
            return true;
        }
    }

    return false;
}

export function isRefTypeQualifiedReference(container: AstNode, context: ReferenceInfo): boolean {
    if((ast.isReferenceType(container) && context.property === 'field')) {
        return true;
    }

    return false;
}

export function getDeclarationsFromContainer(container: AstNode): ReferencableSymbol[] {
    const declarations: ReferencableSymbol[] = [];

    // Add debug logging
    //console.log('Processing container type:', container.$type);

    if (ast.isFunctionDeclaration(container)) {
        // Add generic parameters
        declarations.push(...container.genericParameters ?? []);
        // Add parameters
        declarations.push(...container.header?.args ?? []);
        declarations.push(...(container.header?.restGroups ?? []).flatMap(g => g.params));
    }
    else if (ast.isLambdaExpression(container)) {
        declarations.push(...container.header?.args ?? []);
        declarations.push(...(container.header?.restGroups ?? []).flatMap(g => g.params));
    }
    else if (ast.isFunctionType(container)) {
        // Add function type parameters to scope (for type guards like "v is string")
        declarations.push(...container.header?.args ?? []);
    }
    else if (ast.isBuiltinSymbolFn(container)) {
        declarations.push(...container?.genericParameters ?? []);
        // If the builtin has a body, its parameters need to be in scope
        if (container.body) {
            declarations.push(...container.args ?? []);
        }
    }
    else if (ast.isBlockStatement(container)) {
        //console.log('Found block statement');
        declarations.push(...getVariableDeclarations(container));
    }
    else if (ast.isNamespaceDecl(container)) {
        //console.log('Found namespace declaration');
        declarations.push(...getNamespaceDeclarations(container));
    }
    else if (ast.isModule(container)) {
        //console.log('Found program');
        declarations.push(...getGlobalDeclarations(container));
    }
    else if (ast.isVariableDeclarationStatement(container)) {
        //console.log('Found variable declaration statement');
        container.declarations.variables.forEach(v => {
           if(ast.isVariableDeclSingle(v)) {
            declarations.push(v);
           } else if(ast.isVariableDeclArrayDestructuring(v)
           || ast.isVariableDeclStructDestructuring(v)
           || ast.isVariableDeclTupleDestructuring(v)) {
            v.elements.forEach(e => declarations.push(e));
           } 
        });
    }
    else if (ast.isTypeDeclaration(container)) {
        // Add generic parameters
        declarations.push(...container?.genericParameters ?? []);
    }
    else if (ast.isLetInExpression(container)) {
        // every local declaration form, destructurings included (2.9.23)
        for (const v of container?.vars ?? []) {
            if (ast.isVariableDeclSingle(v)) declarations.push(v);
            else if (ast.isVariableDeclArrayDestructuring(v) || ast.isVariableDeclStructDestructuring(v) || ast.isVariableDeclTupleDestructuring(v)) {
                v.elements.forEach(e => declarations.push(e));
            }
        }
    }
    /*
    if(isGenericType(container)) {
        declarations.push(container);
    }
    */
    else if(ast.isClassMethod(container)) {
        // Add parameters
        declarations.push(...container?.method?.header?.args ?? []);
        declarations.push(...(container?.method?.header?.restGroups ?? []).flatMap(g => g.params));
        // Add generic parameters
        declarations.push(...container?.method?.genericParameters ?? []);
    }
    else if (ast.isForStatement(container)) {
        if (container.init) {
            declarations.push(...getDeclarationsFromContainer(container.init));
        }
    }
    else if (ast.isForEachIterator(container)){
        if(container.indexVar){
            declarations.push(container.indexVar)
        }

        declarations.push(container?.valueVar)
    }
    else if (ast.isForRangeIterator(container)) {
        declarations.push(container?.valueVar)
    }
    else if (ast.isForEachTupleIterator(container)) {
        declarations.push(...container.vars);
    }
    else if (ast.isWhenExpression(container) && container.binder) {
        declarations.push(container.binder);
    }
    // Class and implementation members are not in the lexical scope (3.1.17, 3.1.18): they
    // are reached through `this.member`, `Class.member` or another receiver, by member lookup.
    else if (ast.isSelectRecvCase(container)) {
        // The recv variable binding (e.g., `val << ch`)
        declarations.push(container.variable);
    }
    else if (ast.isMatchCaseExpression(container)) {
        // Extract all variable bindings from the pattern
        declarations.push(...extractPatternVariables(container.pattern));
    }
    else if (ast.isMatchCaseStatement(container)) {
        // Extract all variable bindings from the pattern
        declarations.push(...extractPatternVariables(container.pattern));
    }
    return declarations;
}

/**
 * Extracts all variable bindings from a match pattern.
 *
 * Uses AstUtils.streamAllContents to traverse the pattern AST and collect
 * all VariablePattern nodes, regardless of nesting depth. This automatically
 * handles all pattern types including nested arrays, structs, and trail variables.
 *
 * **Examples:**
 * - `a` → [VariablePattern{name: "a"}]
 * - `[a, b]` → [VariablePattern{name: "a"}, VariablePattern{name: "b"}]
 * - `[a, b, ...rest]` → [VariablePattern{name: "a"}, VariablePattern{name: "b"}, VariablePattern{name: "rest"}]
 * - `[[a, b], c]` → [VariablePattern{name: "a"}, VariablePattern{name: "b"}, VariablePattern{name: "c"}]
 * - `{x: y}` → [VariablePattern{name: "y"}]
 * - `{name: "Bob", courses: [{name: courseName, ...tail}], ...rest}` → [VariablePattern{name: "courseName"}, VariablePattern{name: "tail"}, VariablePattern{name: "rest"}]
 * - `Result.Ok(value)` → [VariablePattern{name: "value"}]
 */
export function extractPatternVariables(pattern: ast.MatchCasePattern | undefined): ReferencableSymbol[] {
    if (!pattern) {
        return [];
    }

    const variables: ReferencableSymbol[] = [];

    // A bare name is a binding unless it names a type; the scope provider leaves the
    // type patterns out when it reads the arm's bindings (2.11.2).
    if (ast.isVariablePattern(pattern)) {
        variables.push(pattern);
    }

    AstUtils.streamAllContents(pattern)
        .filter((node): node is ast.VariablePattern => ast.isVariablePattern(node))
        .forEach(node => {
            variables.push(node);
        }
    );

    // Shorthand struct-pattern fields `{x}` (no explicit sub-pattern) bind a
    // variable named after the field; the StructPatternField is the binding site.
    AstUtils.streamAllContents(pattern)
        .filter((node): node is ast.StructPatternField => ast.isStructPatternField(node) && node.pattern === undefined)
        .forEach(node => {
            variables.push(node);
        }
    );

    return variables;
}

export function getVariableDeclarations(block: ast.BlockStatement): ReferencableSymbol[] {
    const declarations: ReferencableSymbol[] = [];
    
    // Visit all children of the block
    for (const statement of block.statements ?? []) {
        if (ast.isVariableDeclarationStatement(statement)) {
            statement.declarations.variables.forEach(v => {
                if(ast.isVariableDeclSingle(v)) {
                    declarations.push(v);
                } else if(ast.isVariableDeclArrayDestructuring(v)
                || ast.isVariableDeclStructDestructuring(v)
                || ast.isVariableDeclTupleDestructuring(v)) {
                    v.elements.forEach(e => declarations.push(e));
                } 
            });
        } else if (ast.isFunctionDeclarationStatement(statement)) {
            declarations.push(statement.fn);
        }
    }
    
    return declarations;
}

export function getNamespaceDeclarations(namespace: ast.NamespaceDecl): ReferencableSymbol[] {
    const declarations: ReferencableSymbol[] = [];

    // Get all definitions in the namespace
    for (const def of namespace.definitions ?? []) {
        if (ast.isVariableDeclarationStatement(def)) {
            declarations.push(...def.declarations.variables.flatMap(declaredNames));
        } else if (ast.isFunctionDeclaration(def)) {
            declarations.push(def);
        } else if (ast.isTypeDeclaration(def)) {
            declarations.push(def);
        } else if (ast.isExternFFIDecl(def)) {
            declarations.push(def);
        } else if (ast.isNamespaceDecl(def)) {
            declarations.push(def);
        }
    }

    return declarations;
}

export function getGlobalDeclarations(model: ast.Module): ReferencableSymbol[] {
    const declarations: ReferencableSymbol[] = [];
    
    // Get all global definitions
    // Cast to any since we know the structure but TypeScript doesn't
    const defs = model.definitions;
    for (const def of defs) {
        if (ast.isVariableDeclaration(def)) {
            declarations.push(def);
        } else if (ast.isFunctionDeclaration(def)) {
            //console.log("pushing ", def.name);
            declarations.push(def);
        } else if (ast.isTypeDeclaration(def)) {
            declarations.push(def);
        } else if (ast.isExternFFIDecl(def)) {
            declarations.push(def);
        } else if (ast.isVariableDeclarationStatement(def)) {
            declarations.push(...def.declarations.variables.flatMap(declaredNames));
        } else if (ast.isNamespaceDecl(def)) {
            declarations.push(def);
        } else if (ast.isBuiltinDefinition(def)) {
            declarations.push(def);
        }
    }
    
    return declarations;
}
/**
 * The nodes that name what a declaration binds: the declaration itself, or each named element
 * of a destructuring. A global destructuring declares each of its names as a global (2.4.1).
 */
export function declaredNames(v: ast.VariableDeclaration): (ast.VariableDeclaration | ast.DestructuringElement)[] {
    if (ast.isVariableDeclSingle(v)) return [v];
    if (ast.isVariableDeclArrayDestructuring(v) || ast.isVariableDeclStructDestructuring(v) || ast.isVariableDeclTupleDestructuring(v)) {
        return v.elements.filter(e => !!e.name);
    }
    return [v];
}
