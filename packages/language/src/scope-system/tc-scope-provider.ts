import {
    AstNode,
    AstNodeDescription,
    AstUtils,
    DefaultScopeProvider,
    DocumentCache,
    EMPTY_SCOPE,
    MapScope,
    ReferenceInfo,
    Scope,
    Stream,
    stream,
    StreamScope
} from "langium";
import * as builtins from "../builtins/index.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "../typing/type-c-type-provider.js";
import {
    isClassType, isImplementationType, isNullableType, isReferenceType,
    TypeDescription
} from "../typing/type-c-types.js";
import { type ModuleResolution, TCWorkspaceManager } from "../workspace/tc-workspace-manager.js";
import * as scopeUtils from "./tc-scope-utils.js";

/**
 * Custom Scope Provider for Type-C
 * 
 * **Purpose:**
 * Provides symbol resolution and auto-completion for Type-C, with special
 * support for member access, operator overloading, and generic types.
 * 
 * **Key features:**
 * - Type-aware member completion (e.g., `arr.length` where arr is `u32[]`)
 * - Operator overloading (methods with multiple names like `+`, `-`, `()`)
 * - Generic-aware scope resolution
 * - Built-in prototype methods (array, coroutine)
 * 
 * **Integration with type system:**
 * This scope provider works closely with TypeCTypeProvider to:
 * 1. Infer types of base expressions
 * 2. Extract identifiable members from types
 * 3. Provide context-aware completions
 */
export class TypeCScopeProvider extends DefaultScopeProvider {
    /** Cache for global scopes, keyed by document and reference type */
    private readonly globalCache: DocumentCache<string, Scope>;
    /** Cache for import descriptions, keyed by document URI */
    private readonly importCache: DocumentCache<string, AstNodeDescription[]>;
    /** Cache for member scopes, keyed by the type's primary AST node.
     *  Auto-cleans when AST nodes are garbage-collected (document rebuild). */
    private memberScopeCache: WeakMap<AstNode, Scope> = new WeakMap();
    /** Cache for outer scope chains (module + imports + global), keyed by document + referenceType */
    private readonly outerScopeCache: DocumentCache<string, Scope>;
    private readonly services: TypeCServices;

    /** Type provider for inferring expression types */
    private readonly typeProvider: TypeCTypeProvider;
    private readonly workspaceManager: TCWorkspaceManager;

    constructor(services: TypeCServices) {
        super(services);

        this.services = services;
        this.globalCache = new DocumentCache(services.shared);
        this.importCache = new DocumentCache(services.shared);
        this.outerScopeCache = new DocumentCache(services.shared);
        services.shared.workspace.DocumentBuilder.onUpdate(() => {
            // Imported descriptions can point at replaced AST nodes in unchanged callers.
            this.globalCache.clear();
            this.importCache.clear();
            this.outerScopeCache.clear();
            this.memberScopeCache = new WeakMap();
        });
        this.typeProvider = services.typing.TypeProvider;
        const wsManager = services.shared.workspace.WorkspaceManager;
        // Ensure we have the correct workspace manager type
        if (!(wsManager instanceof TCWorkspaceManager)) {
            throw new Error('WorkspaceManager must be an instance of TCWorkspaceManager');
        }
        this.workspaceManager = wsManager;
    }

    /**
     * Main entry point for scope resolution.
     * 
     * **Called by Langium when:**
     * - User types a reference (variable name, type name, etc.)
     * - Auto-completion is triggered
     * - "Go to Definition" is requested
     * 
     * **How it works:**
     * 1. Check if this is a member access (e.g., `obj.field`)
     * 2. If yes: get members from the object's type
     * 3. If no: return local + global scope (variables, functions, types)
     * 
     * @param context Information about the reference being resolved
     * @returns Scope containing available symbols at this location
     */
    override getScope(context: ReferenceInfo): Scope {
        const container = context.container;

        // Check if we're resolving a member access expression
        if (scopeUtils.isMemberResolution(context.container, context)) {
            if (ast.isMemberAccess(container) && container.expr) {
                // Get scope from the type of the base expression
                return this.getScopeFromBaseExpressionType(container.expr);
            }

            if(ast.isMemberAccess(container) && ast.isThisExpression(container.$container)){
                return this.getScopeFromBaseExpressionType(container.$container);
            }
            // Handle edge case: TypeGuard created in expression context
            // This happens during autocomplete after "expr." where parser ambiguously
            // creates a TypeGuard node. Extract the actual expression from the QualifiedReference.
            
            if(ast.isQualifiedReference(container.$container)) {
                return this.getScopeFromBaseExpressionType(container.$container)
            }
        }
        else if (scopeUtils.isRefTypeQualifiedReference(container, context)) {
            // Another check to keep typing happy
            if (ast.isReferenceType(container) && container.parent) {
                return this.getScopeFromReferenceType(container);
            }
        }

        if (ast.isSubModule(container)) {
            return this.getExportedRefFromSubModule(context);
        }

        // A guard result `p is T` names a parameter of its own header: a function type's or
        // an interface method's as well as a function's (2.5.6).
        if (ast.isTypeGuard(container) && context.property === 'param') {
            const header = AstUtils.getContainerOfType(container, n => ast.isFunctionHeader(n) || ast.isFunctionTypeHeader(n));
            if (header) return this.createScopeForNodes(header.args.filter(a => a.name));
        }

        // `impl Name(field, ...)` names host fields of the class it sits in (3.1.18);
        // class members are not in the lexical scope, so the fields are looked up here.
        if (ast.isClassImplementationMethodDecl(container) && context.property === 'args') {
            const host = AstUtils.getContainerOfType(container, ast.isClassType);
            return this.createScopeForNodes(host?.attributes ?? []);
        }


        // Default: local + global scope
        return this.getCustomLocalScope(context);
    }

    /**
     * Gets the scope for member access based on the base expression's type.
     * 
     * **Example:**
     * ```typescript
     * let arr: u32[] = [1, 2, 3]
     * arr.  // <- cursor here
     * ```
     * 
     * **Flow:**
     * 1. Infer type of `arr` → `ArrayTypeDescription<u32>`
     * 2. Get identifiable fields → `[length, resize, slice]` (AST nodes)
     * 3. Create scope from these nodes
     * 4. Langium displays them in auto-completion
     * 
     * **Why this works:**
     * - Type provider handles generic substitution
     * - Scope provider just needs to expose the members
     * - AST nodes enable "Go to Definition"
     * 
     * @param expr The base expression (left side of the dot)
     * @returns Scope containing the members of the expression's type
     */
    private getScopeFromBaseExpressionType(expr: ast.Expression): Scope {
        const baseExprType = this.typeProvider.getExpressionType(expr);

        // Cache member scopes by the type DEFINITION node (class/struct/interface/impl).
        // This is safe because identifiable fields are determined by the type definition AST,
        // not by generic parameters or expression context. We ONLY cache when the key is a
        // stable type definition node — never expression nodes (MemberAccess, VariableDecl)
        // which can produce different types across build() calls.
        const cacheKey = this.getStableTypeCacheKey(baseExprType);
        if (cacheKey) {
            const cached = this.memberScopeCache.get(cacheKey);
            if (cached) {
                return cached;
            }
        }

        const nodes = this.typeProvider.getIdentifiableFields(baseExprType);
        const scope = this.createScopeForNodesWithMultipleNames(nodes);

        if (cacheKey) {
            this.memberScopeCache.set(cacheKey, scope);
        }

        return scope;
    }

    /**
     * Creates a scope from AST nodes, with support for operator overloading.
     * 
     * **Challenge:**
     * Type-C supports operator overloading, where a single method can have
     * multiple names (e.g., `fn [+, add](other: T) -> T`). Langium expects
     * one name per scope entry, so we need to create multiple entries.
     * 
     * **Solution:**
     * For methods with multiple names, create one AstNodeDescription per name,
     * all pointing to the same AST node. This enables both:
     * - Completion of `+` and `add`
     * - "Go to Definition" from either name
     * 
     * **Example:**
     * ```typescript
     * class Vec2 {
     *     fn [+, add](other: Vec2) -> Vec2 { ... }
     * }
     * 
     * // Creates two scope entries:
     * // "+": points to the method node
     * // "add": points to the same method node
     * ```
     * 
     * @param nodes AST nodes representing members (methods, fields, etc.)
     * @returns Scope with all names properly exposed
     */
    private createScopeForNodesWithMultipleNames(nodes: AstNode[]): Scope {
        const descriptions: AstNodeDescription[] = [];

        for (const node of nodes) {
            // Handle ClassMethod - methods can have multiple names (operator overloading)
            if (ast.isClassMethod(node) && node.method) {
                for (const name of node.method.names) {
                    descriptions.push(this.descriptions.createDescription(node, name));
                }
            }
            // Handle ImplementationMethodDecl - methods can have multiple names (operator overloading)
            else if (ast.isImplementationMethodDecl(node) && node.method) {
                for (const name of node.method.names) {
                    descriptions.push(this.descriptions.createDescription(node, name));
                }
            }
            // Handle MethodHeader directly (for interfaces)
            else if (ast.isMethodHeader(node)) {
                for (const name of node.names) {
                    descriptions.push(this.descriptions.createDescription(node, name));
                }
            }
            // Handle StructFieldKeyValuePair (duck-typed struct fields)
            else if (ast.isStructFieldKeyValuePair(node)) {
                // For duck-typed structs, the field name is stored directly in the node
                descriptions.push(this.descriptions.createDescription(node, node.name));
            }
            // Handle other nodes normally (attributes, struct fields, etc.)
            else {
                const name = this.nameProvider.getName(node);
                if (name !== undefined) {
                    descriptions.push(this.descriptions.createDescription(node, name));
                }
            }
        }

        return new StreamScope(stream(descriptions));
    }

    /**
     * Extracts a stable AST node suitable as a cache key for member scope caching.
     * Only returns a node for types whose identifiable fields are determined solely
     * by the type definition (class, interface, implementation) — not by the expression context.
     * Unwraps nullable and reference wrappers to reach the underlying definition.
     */
    private getStableTypeCacheKey(type: TypeDescription): AstNode | undefined {
        if (isClassType(type) || isImplementationType(type)) {
            return type.node;
        }
        if (isNullableType(type)) {
            return this.getStableTypeCacheKey(type.baseType);
        }
        if (isReferenceType(type)) {
            // Don't resolve references here — would require type provider access
            // and the reference type itself has a declaration node
            return type.declaration;
        }
        // Structs, interfaces, arrays, etc. — don't cache (complex or dynamic fields)
        return undefined;
    }

    getScopeFromReferenceType(container: ast.ReferenceType): Scope {
        const parent = container.parent;
        if (parent?.field?.ref) {
            // an alias names the type it stands for: its cases and constructors are that type's
            let named: AstNode = parent.field.ref;
            const seen = new Set<AstNode>();
            while (ast.isTypeDeclaration(named) && ast.isReferenceType(named.definition) && !named.definition.parent &&
                named.definition.field?.ref && !seen.has(named)) {
                seen.add(named);
                named = named.definition.field.ref;
            }
            if (ast.isTypeDeclaration(named) && ast.isVariantType(named.definition)) {
                return this.createScopeForNodes(named.definition.constructors ?? []);
            }
            if (ast.isTypeDeclaration(named) && ast.isEnumType(named.definition)) {
                return this.createScopeForNodes(named.definition.cases ?? []);
            }
            return this.createScopeForNodes(scopeUtils.getDeclarationsFromContainer(parent.field.ref));
        }

        return EMPTY_SCOPE;
    }

    /**
     * Resolve the module an import names (spec 2.1.2), applying the importing
     * file's own lookup places (its folder, the test folder for a test file, the
     * dependency it lives in).
     */
    resolveImport(fileImport: ast.Import): ModuleResolution {
        const segments = fileImport.sourcePackage?.segments ?? [];
        return this.workspaceManager.resolveModule(segments, AstUtils.getDocument(fileImport).uri);
    }

    /**
     * The URI of the module an import binds names from, or undefined when it
     * binds none: the path names no module, or names different modules at two
     * lookup places. An import of an undeclared package still binds from the
     * package when it is present, so its names do not fail on top of the
     * import's own error.
     */
    findURIForImport(fileImport: ast.Import): string | undefined {
        const resolution = this.resolveImport(fileImport);
        if (resolution.kind === 'ok') {
            return resolution.uri.toString();
        }
        if (resolution.kind === 'undeclared' && resolution.uri) {
            return resolution.uri.toString();
        }
        return undefined;
    }

    resolveDescriptionNode(description: AstNodeDescription): AstNode | undefined {
        if (description.node) {
            return description.node;
        }

        const document = this.services.shared.workspace.LangiumDocuments.getDocument(description.documentUri);
        if (!document) {
            return undefined;
        }

        return this.services.workspace.AstNodeLocator.getAstNode(document.parseResult.value, description.path);
    }

    private getExportedRefFromSubModule(context: ReferenceInfo): Scope {
        // A named import sees only the exports of the module its own path names.
        const subModule = context.container;
        if (ast.isSubModule(subModule) && ast.isImport(subModule.$container)) {
            const uri = this.findURIForImport(subModule.$container);
            if (uri) {
                const astNodeDescriptions = this.indexManager.allElements(ast.IdentifiableReference.$type, new Set([uri])).toArray();
                return this.createScope(stream(astNodeDescriptions));
            }
        }
        return EMPTY_SCOPE;
    }

    getAllExportedRefsFromModule(importEntry: ast.Import): AstNodeDescription[] {
        const uri = this.findURIForImport(importEntry);
        if (uri) {
            return this.indexManager
                .allElements(ast.IdentifiableReference.$type, new Set([uri]))
                .toArray();
        }
        return [];
    }

    getNamedImportRefsFromModule(importEntry: ast.Import, subModule: ast.SubModule): AstNodeDescription[] {
        const importedRef = subModule.reference.ref;
        if (!importedRef) {
            return [];
        }

        // Navigate through nested namespace path (e.g., engine.graphics)
        let targetNode: AstNode = importedRef;
        if (subModule.nestedPath.length > 0) {
            for (const segment of subModule.nestedPath) {
                if (!ast.isNamespaceDecl(targetNode)) {
                    return []; // Can only navigate into namespaces
                }
                const found = targetNode.definitions?.find(
                    def => ast.isNamespaceDecl(def) && def.name === segment
                );
                if (!found) {
                    return []; // Nested namespace not found
                }
                targetNode = found;
            }
        }

        // Import name: alias > last nested segment > reference name
        const importName = subModule.alias
            ?? (subModule.nestedPath.length > 0 ? subModule.nestedPath[subModule.nestedPath.length - 1] : null)
            ?? this.nameProvider.getName(importedRef);
        if (!importName) {
            return [];
        }

        const defaultImportRef = this.descriptions.createDescription(targetNode, importName);
        if (!ast.isFunctionDeclaration(targetNode)) {
            return [defaultImportRef];
        }

        const uri = this.findURIForImport(importEntry);
        if (!uri) {
            return [defaultImportRef];
        }

        const targetFn = targetNode;
        // Filter on description.name first (cheap string comparison), then resolve only matching entries
        const matchingDescriptions = this.indexManager
            .allElements(ast.IdentifiableReference.$type, new Set([uri]))
            .filter(desc => desc.name === targetFn.name)
            .toArray();

        if (matchingDescriptions.length === 0) {
            return [defaultImportRef];
        }

        // Resolve matched descriptions to AST nodes to verify they are function declarations,
        // and re-create descriptions with the import alias name
        const overloadDescriptions: AstNodeDescription[] = [];
        for (const desc of matchingDescriptions) {
            const node = this.resolveDescriptionNode(desc);
            if (node && ast.isFunctionDeclaration(node)) {
                overloadDescriptions.push(this.descriptions.createDescription(node, importName));
            }
        }

        return overloadDescriptions.length > 0 ? overloadDescriptions : [defaultImportRef];
    }

    /**
     * This is a reimplementation of the default getScope, minus the reflection check
     * Should scope provider care about the reflection check?
     * @param context
     * @returns local scope
     */
    /**
     * Returns the cached outer scope chain (module-level symbols + imports + global scope).
     * This chain is the same for every reference within the same document and referenceType,
     * so caching it avoids rebuilding StreamScope chains for every cross-reference.
     */
    private getOuterScope(
        document: ReturnType<typeof AstUtils.getDocument>,
        referenceType: string,
        context: ReferenceInfo,
        moduleNode: ast.Module,
        localSymbols: { has(node: AstNode): boolean; getStream(node: AstNode): Stream<AstNodeDescription> }
    ): Scope {
        return this.outerScopeCache.get(document.uri, `outer-${referenceType}`, () => {
            let result: Scope = this.getGlobalScope(referenceType, context);

            // Add import descriptions
            const docUri = document.uri;
            const importedModules = this.importCache.get(docUri, 'imports', () => {
                // A name is bound by at most one import: a later import that
                // binds a name an earlier one already bound adds nothing, so
                // overload sets never merge across modules. The validator
                // reports the collision.
                const modules: AstNodeDescription[] = [];
                const boundNames = new Set<string>();
                for (const importEntry of moduleNode.imports) {
                    const fromThisImport: AstNodeDescription[] = [];
                    if (importEntry.importAll) {
                        fromThisImport.push(...this.getAllExportedRefsFromModule(importEntry));
                    } else {
                        for (const subModule of importEntry.modules) {
                            fromThisImport.push(...this.getNamedImportRefsFromModule(importEntry, subModule));
                        }
                    }
                    const kept = fromThisImport.filter(d => !boundNames.has(d.name));
                    for (const d of kept) boundNames.add(d.name);
                    modules.push(...kept);
                }
                return modules;
            });
            result = this.createScope(stream(importedModules), result);

            // Add module-level symbols
            if (localSymbols.has(moduleNode)) {
                result = this.createScope(localSymbols.getStream(moduleNode), result);
            }

            return result;
        });
    }

    /**
     * Narrows the bindings a construct exposes to the part of it holding the reference.
     * Iteration bindings exist only in the loop body: the iteration source, range bounds
     * and step resolve outside them. let-in bindings are introduced in order: an
     * initializer (or annotation) of the i-th binding sees only the bindings before it.
     * Returns undefined when nothing is visible.
     */
    private visibleBindings(
        node: AstNode,
        fromChild: AstNode | undefined,
        symbols: Stream<AstNodeDescription>,
        typePosition: boolean
    ): Stream<AstNodeDescription> | undefined {
        if (ast.isForEachIterator(node) || ast.isForRangeIterator(node) || ast.isForEachTupleIterator(node)) {
            return fromChild !== undefined && fromChild === node.body ? symbols : undefined;
        }
        if (ast.isWhenExpression(node)) {
            return fromChild !== undefined && (fromChild === node.block || fromChild === node.expr) ? symbols : undefined;
        }
        if (ast.isLetInExpression(node) && fromChild !== undefined) {
            const index = node.vars.findIndex(v => v === fromChild);
            if (index >= 0) {
                const earlier = new Set<AstNode>(node.vars.slice(0, index).flatMap(v =>
                    ast.isVariableDeclSingle(v) ? [v] : 'elements' in v ? [v, ...(v.elements as AstNode[])] : [v]));
                return symbols.filter(d => d.node !== undefined && earlier.has(d.node));
            }
        }
        // A bare pattern name that names a type is a type pattern, not a binding (2.11.2).
        if (ast.isMatchCaseExpression(node) || ast.isMatchCaseStatement(node)) {
            return symbols.filter(d => !(ast.isVariablePattern(d.node) && this.typeProvider.isTypePattern(d.node)));
        }
        // A type written in a local's own initializer names no local of the block declared from
        // there on: `let Mixed = new Mixed()` builds the class Mixed.
        if (ast.isVariableDeclarationStatement(node) && typePosition) return undefined;
        if (ast.isBlockStatement(node) && fromChild && typePosition) {
            const at = node.statements.indexOf(fromChild as ast.Statement);
            if (at >= 0) {
                const later = new Set<AstNode>(node.statements.slice(at).flatMap(st => ast.isVariableDeclarationStatement(st)
                    ? st.declarations.variables.flatMap(v => [v, ...((v as { elements?: AstNode[] }).elements ?? [])]) : []));
                return symbols.filter(d => !d.node || !later.has(d.node));
            }
        }
        return symbols;
    }

    /**
     * What a bare pattern name resolves to in the scope around its match, before the arm's
     * bindings are introduced (2.11.2).
     */
    resolveTypePattern(node: ast.VariablePattern): AstNode | undefined {
        let arm: AstNode | undefined = node;
        while (arm && !ast.isMatchCaseExpression(arm) && !ast.isMatchCaseStatement(arm)) arm = arm.$container;
        const scope = this.getCustomLocalScope({
            container: arm?.$container ?? node, property: 'name', reference: { $refText: node.name, ref: undefined }
        }, ast.IdentifiableReference.$type);
        const description = scope.getElement(node.name);
        return description ? this.resolveDescriptionNode(description) : undefined;
    }

    protected getCustomLocalScope(context: ReferenceInfo, referenceType = this.reflection.getReferenceType(context)): Scope {
        const innerScopes: Array<Stream<AstNodeDescription>> = [];
        const document = AstUtils.getDocument(context.container);
        const localSymbols = document.localSymbols;
        let moduleNode: ast.Module | undefined;

        if (localSymbols) {
            const typePosition = ast.isReferenceType(context.container) && context.property === 'field';
            let currentNode: AstNode | undefined = context.container;
            // The child of currentNode on the path from the reference, used to tell
            // which part of a binding construct the reference sits in.
            let fromChild: AstNode | undefined = undefined;
            do {
                if (localSymbols.has(currentNode)) {
                    if (ast.isModule(currentNode)) {
                        moduleNode = currentNode;
                        // Module-level symbols are handled in the cached outer scope
                    } else {
                        const visible = this.visibleBindings(currentNode, fromChild, localSymbols.getStream(currentNode), typePosition);
                        if (visible) {
                            innerScopes.push(visible);
                        }
                    }
                }
                fromChild = currentNode;
                currentNode = currentNode.$container;
            } while (currentNode);
        }

        // Build outer scope (module + imports + global) — cached per document
        let result: Scope;
        if (moduleNode && localSymbols) {
            result = this.getOuterScope(document, referenceType, context, moduleNode, localSymbols);
        } else {
            result = this.getGlobalScope(referenceType, context);
        }

        // Inject the target struct's generic parameters when inside a StructPrototypeDeclaration.
        // This allows `prototype Pair { fn swap() -> Pair<T> { ... } }` to reference T
        // from `type Pair<T> = struct { ... }`.
        // Must be done here (not in scope computation) because target?.ref requires linking.
        // Guard: skip when resolving the prototype's own `target` reference to avoid cycles.
        const protoNode = AstUtils.getContainerOfType(context.container, ast.isStructPrototypeDeclaration);
        if (protoNode && context.container !== protoNode) {
            const targetDecl = protoNode.target?.ref;
            if (targetDecl && ast.isTypeDeclaration(targetDecl) && targetDecl.genericParameters?.length) {
                const genericDescs = targetDecl.genericParameters.map(gp =>
                    this.descriptions.createDescription(gp, gp.name, document)
                );
                result = this.createScope(stream(genericDescs), result);
            }
        }

        // Add inner scopes (function-local, block-local) on top — these vary per reference location
        for (let i = innerScopes.length - 1; i >= 0; i--) {
            result = this.createScope(innerScopes[i], result);
        }
        return result;
    }

    protected override getGlobalScope(
        referenceType: string,
        _context: ReferenceInfo
    ): Scope {
        const document = AstUtils.getDocument<ast.Module>(_context.container);
        return this.globalCache.get(document.uri, referenceType, () =>
            this.createGlobalScope(referenceType, document.parseResult.value)
        );
    }

    private createGlobalScope(referenceType: string, root: ast.Module): Scope {
        return new MapScope(this.getGlobalScopeElements(referenceType, root));
    }

    getGlobalScopeElements(
        referenceType: string,
        root: ast.Module,
        ownFile: boolean = false
    ): Stream<AstNodeDescription> {
        // The builtin language definition is implicitly imported by every file
        const uris = new Set<string>([
            builtins.ArrayPrototypeBuiltin,
            builtins.CoroutinePrototypeBuiltin,
            builtins.StringPrototypeBuiltin,
            builtins.ProcessPrototypeBuiltin,
            builtins.ChannelPrototypeBuiltin,
            builtins.SenderPrototypeBuiltin,
            builtins.ReceiverPrototypeBuiltin,
            builtins.ConcurrencyTypesBuiltin,
        ]);
        // @TODO: circulate over all imports and add them to the URIs array!

        if (ownFile) {
            uris.add(AstUtils.getDocument(root).uri.toString());
        }
        // Prioritize elements of type `RepeatingGroupDef` over `Record`, and `Message` over `MessageDecl`
        // Fields in `RepeatingGroupDef` have additional `req` and `opt` specifiers that override the type of the record fields
        const allElements = this.indexManager
            .allElements(referenceType, uris)
            .toArray();

        return stream(allElements);
    }
}
