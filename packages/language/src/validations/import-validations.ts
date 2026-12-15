import { AstNode, AstUtils, LangiumDocuments, URI, ValidationAcceptor, ValidationChecks } from "langium";
import * as path from "node:path";
import { DiagnosticTag } from "vscode-languageserver-types";
import { ErrorCode } from "../codes/errors.js";
import { WarningCode } from "../codes/warnings.js";
import * as ast from "../generated/ast.js";
import { TypeCScopeProvider } from "../scope-system/tc-scope-provider.js";
import { declaredNames } from "../scope-system/tc-scope-utils.js";
import { TypeCServices } from "../type-c-module.js";
import { type LookupPlace, TCWorkspaceManager } from "../workspace/tc-workspace-manager.js";
import { TypeCBaseValidation } from "./base-validation.js";

/** One name an import binds into the importing module. */
interface ImportBinding {
    name: string;
    importEntry: ast.Import;
    /** The named binding; undefined for a name bound by `*`. */
    subModule?: ast.SubModule;
    /** The declarations the name stands for (every overload of a function set). */
    targets: AstNode[];
}

/** The bindings of one module's imports, computed once per validation pass. */
interface ImportAnalysis {
    bindings: ImportBinding[];
    /** Bindings reported as a duplicate or shadowed name; never also reported unused. */
    rejected: Set<ImportBinding>;
}

type ModuleRoot = ast.Module | ast.Program;

/** How a lookup place reads in a diagnostic. */
function describePlace(place: LookupPlace): string {
    switch (place) {
        case 'stdlib': return 'standard library';
        case 'test-folder': return 'test folder';
        case 'importer-folder': return "importing file's folder";
        case 'source-root': return 'source root';
        case 'package-name': return "the package's own name";
        case 'dependency': return 'dependency';
    }
}

/**
 * Import-level validations: the names an import binds (2.1.5 to 2.1.7) and
 * the package manifest (module.json) boundaries.
 *
 * Currently enforces the test-vs-source dependency boundary: a package listed
 * only under `testDependencies` is installed alongside the regular
 * `dependencies` but is intended for the `test` source root ONLY. Importing such
 * a package from a `source` file compiles locally (the files are physically in
 * `deps/`) yet would break any CONSUMER of the package, because consumers never
 * receive test dependencies. We surface that here as a hard error.
 */
export class TypeCImportValidator extends TypeCBaseValidation {
    private readonly workspaceManager: TCWorkspaceManager;
    private readonly scopeProvider: TypeCScopeProvider;
    private readonly documents: LangiumDocuments;
    private analyses = new WeakMap<ModuleRoot, ImportAnalysis>();

    constructor(services: TypeCServices) {
        super();
        services.shared.workspace.DocumentBuilder.onUpdate(() => { this.analyses = new WeakMap(); });
        const scopeProvider = services.references.ScopeProvider;
        if (!(scopeProvider instanceof TypeCScopeProvider)) {
            throw new Error("ScopeProvider must be an instance of TypeCScopeProvider");
        }
        this.scopeProvider = scopeProvider;
        this.documents = services.shared.workspace.LangiumDocuments;
        const wsManager = services.shared.workspace.WorkspaceManager;
        if (!(wsManager instanceof TCWorkspaceManager)) {
            throw new Error("WorkspaceManager must be an instance of TCWorkspaceManager");
        }
        this.workspaceManager = wsManager;
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            Import: [this.checkModuleResolution, this.checkTestDependencyVisibility, this.checkRedundantIndexImport, this.checkSelfImport],
            SubModule: [this.checkImportedNameExists, this.checkImportedPath],
            MemberAccess: this.checkLocalNamespaceMember,
            // Duplicate-import detection is inherently module-wide (it compares
            // bindings across *all* import statements in the file), so it runs
            // once per module root rather than per `Import`. The grammar's entry
            // rule yields a `Module`, but `Import.$container` is `Module |
            // Program`, so we register both to be robust; a given root node only
            // matches one `$type`, so the check never fires twice for one file.
            Module: [this.checkModuleFile, this.checkDuplicateImports, this.checkShadowedImports, this.checkUnusedImports],
            Program: [this.checkModuleFile, this.checkDuplicateImports, this.checkShadowedImports, this.checkUnusedImports],
        };
    }

    /**
     * A name imported from a module must exist in it (TCE333), and must not be
     * one the module declares `local` (TCE335).
     */
    checkImportedNameExists = (node: ast.SubModule, accept: ValidationAcceptor): void => {
        if (node.reference?.ref || !node.reference?.$refText) return;
        const importEntry = node.$container;
        if (ast.isImport(importEntry) && this.isSelfImport(importEntry)) return;
        // When the path names no module, the import's own error is enough.
        if (ast.isImport(importEntry) && this.scopeProvider.findURIForImport(importEntry) === undefined) return;
        const name = node.reference.$refText;
        const from = ast.isImport(importEntry) ? importEntry.sourcePackage?.segments.join('.') : undefined;
        const target = ast.isImport(importEntry) ? this.targetModule(importEntry) : undefined;
        if (target && this.topLevelDeclarations(target).some(d => d.name === name && this.isLocalDeclaration(d.node))) {
            accept('error',
                `'${name}' is declared local in '${from}' and cannot be imported; only its module can use it`,
                { node, property: 'reference', code: ErrorCode.TC_IMPORT_LOCAL_NAME });
            return;
        }
        accept('error',
            `'${name}' is not exported by '${from ?? 'the imported module'}'`,
            { node, property: 'reference', code: ErrorCode.TC_UNRESOLVED_IMPORT_NAME });
    }

    /**
     * `from m import ns.inner` reaches a nested namespace (2.1.5): every name of the path is a
     * namespace of the one before (TCE333, import.unknown-name), and none is `local` (TCE335,
     * import.local-name).
     */
    checkImportedPath = (node: ast.SubModule, accept: ValidationAcceptor): void => {
        const first = node.reference?.ref;
        if (!first || node.nestedPath.length === 0 || !ast.isImport(node.$container)) return;
        const from = node.$container.sourcePackage?.segments.join('.');
        let at: AstNode = first;
        let path = node.reference.$refText;
        for (const segment of node.nestedPath) {
            const found = ast.isNamespaceDecl(at) ? at.definitions?.find(d => (d as { name?: string }).name === segment) : undefined;
            if (!ast.isNamespaceDecl(at) || !ast.isNamespaceDecl(found)) {
                const name = ast.isNamespaceDecl(at) ? segment : path;
                accept('error', `'${name}' is not a namespace of '${from}': only a namespace is reached through a path`,
                    { node, code: ErrorCode.TC_UNRESOLVED_IMPORT_NAME });
                return;
            }
            path = `${path}.${segment}`;
            if (this.isLocalDeclaration(found)) {
                accept('error', `'${path}' is declared local in '${from}'`, { node, code: ErrorCode.TC_IMPORT_LOCAL_NAME });
                return;
            }
            at = found;
        }
    }

    /**
     * A `local` member of a namespace is private to its module (2.1.4): read through the
     * namespace from another module, it is no member (TCE016, member.unknown).
     */
    checkLocalNamespaceMember = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const member = node.element?.ref;
        // the declaration's own namespace: a `let` member sits in its statement
        const namespace = member && AstUtils.getContainerOfType(member.$container, n =>
            ast.isNamespaceDecl(n) || ast.isFunctionDeclaration(n) || ast.isTypeDeclaration(n));
        if (!member || !ast.isNamespaceDecl(namespace) || !this.isLocalDeclaration(member)) return;
        if (AstUtils.getDocument(member) === AstUtils.getDocument(node)) return;
        accept('error', `member '${node.element.$refText}' of namespace '${namespace.name}' is local to its module`,
            { node, property: 'element', code: ErrorCode.TC_MEMBER_NOT_FOUND });
    }

    /**
     * Reject a name bound by two imports of one module (2.1.7), whether the
     * names come one by one or through `*`. The later import is reported, at
     * the colliding name for a named import and at the `*` for a `*` import
     * (one diagnostic per colliding name). Two imports of the same module
     * collide like any others. The scope provider binds the name to the first
     * import only, so overload sets never merge across modules.
     *
     * The bound name mirrors the scope provider's binding rule
     * (tc-scope-provider.getNamedImportRefsFromModule): alias, else the last
     * nested-path segment, else the imported name as written (so the check
     * still fires when the name fails to resolve).
     */
    checkDuplicateImports = (node: ModuleRoot, accept: ValidationAcceptor): void => {
        const analysis = this.analyse(node);
        const seen = new Map<string, ImportBinding>();
        for (const binding of analysis.bindings) {
            const previous = seen.get(binding.name);
            if (previous === undefined) {
                seen.set(binding.name, binding);
                continue;
            }
            const where = this.describeLocation(previous.subModule ?? previous.importEntry);
            const via = binding.subModule ? '' : ` (bound by 'from ${this.pathOf(binding.importEntry)} import *')`;
            this.reportAtBinding(binding, accept,
                `Duplicate import: the name '${binding.name}'${via} is already imported in this ` +
                    `module${where}. Imported names must be unique; use 'as' to alias one of them.`,
                ErrorCode.TC_DUPLICATE_IMPORT);
        }
    };

    /**
     * A module may not declare at its top level a name an import binds
     * (2.1.7). Both the import binding and the declaration are reported.
     * Declarations inside a namespace or a function may hide an import.
     */
    checkShadowedImports = (node: ModuleRoot, accept: ValidationAcceptor): void => {
        const analysis = this.analyse(node);
        const declarations = this.topLevelDeclarations(node);
        const reportedDeclarations = new Set<AstNode>();
        for (const binding of analysis.bindings) {
            const clashing = declarations.filter(d => d.name === binding.name);
            if (clashing.length === 0) continue;
            const from = this.pathOf(binding.importEntry);
            this.reportAtBinding(binding, accept,
                `'${binding.name}' is imported from '${from}' and also declared in this module; ` +
                    `a module may not declare a name it imports. Rename the declaration or alias the import with 'as'.`,
                ErrorCode.TC_IMPORT_SHADOWED);
            for (const declaration of clashing) {
                if (reportedDeclarations.has(declaration.node)) continue;
                reportedDeclarations.add(declaration.node);
                accept('error',
                    `'${binding.name}' is declared here and also imported from '${from}'; ` +
                        `a module may not declare a name it imports.`,
                    { node: declaration.node, property: 'name', code: ErrorCode.TC_IMPORT_SHADOWED });
            }
        }
    };

    /**
     * Warn on an imported name the module never uses, and on a `*` import none
     * of whose names is used (2.1.5). A name counts as used when a reference
     * outside the imports resolves to one of its declarations. Names whose
     * import failed, self-imports and names already rejected as duplicate or
     * shadowed are left to their own errors.
     */
    checkUnusedImports = (node: ModuleRoot, accept: ValidationAcceptor): void => {
        const analysis = this.analyse(node);
        const document = AstUtils.getDocument(node);
        const usedTargets = new Set<AstNode>();
        const unresolvedNames = new Set<string>();
        for (const reference of document.references) {
            if (AstUtils.getContainerOfType(reference.$refNode?.astNode, ast.isImport)) continue;
            const targets = 'items' in reference
                ? reference.items.map(item => item.ref)
                : reference.ref ? [reference.ref] : [];
            if (targets.length > 0) targets.forEach(t => usedTargets.add(t));
            else if (reference.$refText) unresolvedNames.add(reference.$refText);
        }
        const isUsed = (b: ImportBinding) => b.targets.some(t => usedTargets.has(t)) || unresolvedNames.has(b.name);

        const starBindings = new Map<ast.Import, ImportBinding[]>();
        for (const binding of analysis.bindings) {
            if (binding.targets.length === 0) continue;
            if (!binding.subModule) {
                const list = starBindings.get(binding.importEntry) ?? [];
                list.push(binding);
                starBindings.set(binding.importEntry, list);
                continue;
            }
            if (analysis.rejected.has(binding) || isUsed(binding)) continue;
            // Reported at the import, as the compiler does: a name on a later line of the
            // import is marked from the import's first line.
            const from = binding.importEntry.$cstNode?.range.start;
            const name = binding.subModule.$cstNode?.range;
            const range = from && name && name.start.line > from.line ? { start: from, end: name.end } : undefined;
            accept('warning',
                `'${binding.name}' is imported but never used.`,
                { node: binding.subModule, range, code: WarningCode.TC_UNUSED_IMPORT, tags: [DiagnosticTag.Unnecessary] });
        }
        for (const [importEntry, bindings] of starBindings) {
            if (bindings.some(b => analysis.rejected.has(b) || isUsed(b))) continue;
            accept('warning',
                `No name imported by 'from ${this.pathOf(importEntry)} import *' is used.`,
                { node: importEntry, code: WarningCode.TC_UNUSED_IMPORT, tags: [DiagnosticTag.Unnecessary] });
        }
    };

    /**
     * An import path must name exactly one module (2.1.2, 2.1.3): one no lookup
     * place finds is import.unknown-module, one that names different modules at
     * two places is import.ambiguous-path, and one naming a package present in
     * the dependencies folder but not declared in module.json is
     * import.undeclared-dependency. Reported at the path.
     */
    checkModuleResolution = (node: ast.Import, accept: ValidationAcceptor): void => {
        if (!node.sourcePackage || node.sourcePackage.segments.length === 0) return;
        const resolution = this.scopeProvider.resolveImport(node);
        const from = this.pathOf(node);
        switch (resolution.kind) {
            case 'ok':
                return;
            case 'unknown':
                accept('error',
                    from.startsWith('std.') || from === 'std'
                        ? `No standard library module '${from}'.`
                        : `No module '${from}': no file or folder matches this path in the importing file's folder, the source root or a declared dependency.`,
                    { node, property: 'sourcePackage', code: ErrorCode.TC_IMPORT_UNKNOWN_MODULE });
                return;
            case 'ambiguous': {
                // One entry per module, naming every place that finds it.
                const byModule = new Map<string, { shown: string; places: string[] }>();
                for (const route of resolution.routes) {
                    const key = route.uri.toString();
                    const entry = byModule.get(key) ?? { shown: this.workspaceManager.displayPath(route.uri), places: [] };
                    entry.places.push(describePlace(route.place));
                    byModule.set(key, entry);
                }
                const places = [...byModule.values()].map(e => `'${e.shown}' (${e.places.join(', ')})`);
                accept('error',
                    `Ambiguous import '${from}': it names ${places.join(' and ')}. ` +
                        `Name the module by a path that only one place matches, such as its path from the source root.`,
                    { node, property: 'sourcePackage', code: ErrorCode.TC_IMPORT_AMBIGUOUS_PATH });
                return;
            }
            case 'undeclared':
                accept('error',
                    `'${resolution.packageName}' is not declared in module.json. ` +
                        `Add it under 'dependencies' (or 'testDependencies' when only the tests use it) to import it.`,
                    { node, property: 'sourcePackage', code: ErrorCode.TC_IMPORT_UNDECLARED_DEPENDENCY });
                return;
        }
    };

    /**
     * Checks on the module file itself, reported at the start of the file:
     * - import.ambiguous-module (2.1.1): `a/b.tc` next to `a/b/index.tc`, on
     *   both files, whether or not any module imports `a.b`;
     * - module.reserved-std (2.1.2): a module `std.tc` or a folder `std/`
     *   directly in the project's source root.
     */
    checkModuleFile = (node: ModuleRoot, accept: ValidationAcceptor): void => {
        if (node.$container) return;
        const uri = AstUtils.getDocument(node).uri;
        const lookupRoot = this.workspaceManager.lookupRootOf(uri);
        if (!lookupRoot) return;
        const start = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
        const filePath = uri.fsPath;

        const other = this.sameModuleCounterpart(filePath, lookupRoot.root);
        if (other && this.workspaceManager.isFile(other)) {
            accept('error',
                `Ambiguous module: '${this.workspaceManager.displayPath(uri)}' and ` +
                    `'${this.workspaceManager.displayPath(other)}' are both the module ` +
                    `'${this.moduleNameOf(filePath, lookupRoot.root)}'. Keep only one of them.`,
                { node, range: start, code: ErrorCode.TC_IMPORT_AMBIGUOUS_MODULE });
        }

        if (lookupRoot.kind === 'source') {
            const first = path.relative(lookupRoot.root, filePath).split(path.sep)[0];
            if (first === 'std.tc' || first === 'std') {
                accept('error',
                    `The name 'std' is reserved for the standard library: the source root may not hold ` +
                        `a module or folder named 'std'. Rename '${this.workspaceManager.displayPath(uri)}'.`,
                    { node, range: start, code: ErrorCode.TC_MODULE_RESERVED_STD });
            }
        }
    };

    /**
     * The other file of the same module: `a/b/index.tc` for `a/b.tc`, and
     * `a/b.tc` for `a/b/index.tc`. Undefined for a root's own `index.tc`, whose
     * module is not a folder inside the root.
     */
    private sameModuleCounterpart(filePath: string, root: string): URI | undefined {
        if (path.basename(filePath) === 'index.tc') {
            const folder = path.dirname(filePath);
            if (path.relative(root, folder) === '') return undefined;
            return URI.file(folder + '.tc');
        }
        if (!filePath.endsWith('.tc')) return undefined;
        return URI.file(path.join(filePath.slice(0, -'.tc'.length), 'index.tc'));
    }

    /** The dotted module name of a file under `root`: `a/b.tc` and `a/b/index.tc` are both `a.b`. */
    private moduleNameOf(filePath: string, root: string): string {
        const parts = path.relative(root, filePath).replace(/\.tc$/, '').split(path.sep);
        if (parts[parts.length - 1] === 'index') parts.pop();
        return parts.join('.');
    }

    /** A module may not import from itself, whichever path names it (2.1.5). */
    checkSelfImport = (node: ast.Import, accept: ValidationAcceptor): void => {
        if (!this.isSelfImport(node)) return;
        accept('error',
            `A module may not import from itself: '${this.pathOf(node)}' names this module.`,
            { node, property: 'sourcePackage', code: ErrorCode.TC_IMPORT_SELF });
    };

    /** Compute (once per module root) the names every import binds. */
    private analyse(root: ModuleRoot): ImportAnalysis {
        const cached = this.analyses.get(root);
        if (cached) return cached;
        const analysis: ImportAnalysis = { bindings: [], rejected: new Set() };
        for (const importEntry of root.imports) {
            if (this.isSelfImport(importEntry)) continue;
            if (importEntry.importAll) {
                const byName = new Map<string, AstNode[]>();
                for (const description of this.scopeProvider.getAllExportedRefsFromModule(importEntry)) {
                    const target = this.scopeProvider.resolveDescriptionNode(description);
                    const list = byName.get(description.name) ?? [];
                    if (target) list.push(target);
                    byName.set(description.name, list);
                }
                for (const [name, targets] of byName) {
                    analysis.bindings.push({ name, importEntry, targets });
                }
                continue;
            }
            for (const subModule of importEntry.modules) {
                const name = this.finalBoundName(subModule);
                if (!name) continue;
                const targets = this.scopeProvider.getNamedImportRefsFromModule(importEntry, subModule)
                    .map(d => this.scopeProvider.resolveDescriptionNode(d))
                    .filter((t): t is AstNode => t !== undefined);
                analysis.bindings.push({ name, importEntry, subModule, targets });
            }
        }
        const seen = new Set<string>();
        const declared = new Set(this.topLevelDeclarations(root).map(d => d.name));
        for (const binding of analysis.bindings) {
            if (seen.has(binding.name) || declared.has(binding.name)) analysis.rejected.add(binding);
            seen.add(binding.name);
        }
        this.analyses.set(root, analysis);
        return analysis;
    }

    /** True when the import's path resolves to the importing document itself. */
    private isSelfImport(importEntry: ast.Import): boolean {
        const uri = this.scopeProvider.findURIForImport(importEntry);
        return uri !== undefined && uri === AstUtils.getDocument(importEntry).uri.toString();
    }

    /** The root of the module an import names, when it resolves and is loaded. */
    private targetModule(importEntry: ast.Import): ModuleRoot | undefined {
        const uri = this.scopeProvider.findURIForImport(importEntry);
        if (!uri) return undefined;
        const root = this.documents.getDocument(URI.parse(uri))?.parseResult.value;
        return ast.isModule(root) ? root : undefined;
    }

    /** Every top-level declaration of a module with the name it declares. */
    private topLevelDeclarations(root: ModuleRoot): { name: string; node: AstNode & { name: string } }[] {
        const result: { name: string; node: AstNode & { name: string } }[] = [];
        for (const definition of root.definitions) {
            if (ast.isVariableDeclarationStatement(definition)) {
                for (const variable of definition.declarations.variables.flatMap(declaredNames)) {
                    if (variable.name) result.push({ name: variable.name, node: variable as AstNode & { name: string } });
                }
            } else if (ast.isFunctionDeclaration(definition) || ast.isTypeDeclaration(definition)
                || ast.isNamespaceDecl(definition) || ast.isExternFFIDecl(definition)) {
                if (definition.name) result.push({ name: definition.name, node: definition });
            }
        }
        return result;
    }

    private isLocalDeclaration(node: AstNode): boolean {
        const declaration = ast.isDestructuringElement(node) ? node.$container : node;
        return !!declaration && 'isLocal' in declaration && declaration.isLocal === true;
    }

    /** Report an error at a binding: the name for a named import, the `*` for a `*` import. */
    private reportAtBinding(binding: ImportBinding, accept: ValidationAcceptor, message: string, code: ErrorCode): void {
        if (binding.subModule) {
            accept('error', message, { node: binding.subModule, code });
        } else {
            accept('error', message, { node: binding.importEntry, property: 'importAll', code });
        }
    }

    private pathOf(importEntry: ast.Import): string {
        return importEntry.sourcePackage?.segments.join('.') ?? '';
    }

    /**
     * The name a `SubModule` binds into the importing module's scope. Kept in
     * lock-step with the scope provider so the validator flags exactly the
     * collisions that would actually shadow at resolution time.
     */
    private finalBoundName(subModule: ast.SubModule): string | undefined {
        if (subModule.alias) {
            return subModule.alias;
        }
        if (subModule.nestedPath.length > 0) {
            return subModule.nestedPath[subModule.nestedPath.length - 1];
        }
        // `$refText` is the literal imported name as written; using it (rather
        // than the resolved ref's name) means the check still fires even when
        // the import fails to resolve.
        return subModule.reference?.$refText || undefined;
    }

    /**
     * A short " (first imported at line L)" suffix for the diagnostic, pointing
     * at the original binding when its source position is available. Cheap, and
     * avoids pulling in the structured related-information machinery.
     */
    private describeLocation(first: AstNode): string {
        const start = first.$cstNode?.range.start;
        if (!start) {
            return '';
        }
        return ` (first imported at line ${start.line + 1})`;
    }

    /**
     * Flag an import that explicitly names a folder's `index` default module.
     *
     * `index.tc` is the module resolved when an import stops at a folder/package
     * (`from moon.semver import ...`), so spelling `from moon.semver.index import
     * ...` is redundant — and reintroduces the stutter the convention removes.
     */
    checkRedundantIndexImport = (node: ast.Import, accept: ValidationAcceptor): void => {
        const segments = node.sourcePackage?.segments;
        if (!segments || segments.length === 0 || segments[segments.length - 1] !== 'index') {
            return;
        }
        const withoutIndex = segments.slice(0, -1).join('.');
        const suggestion = withoutIndex.length > 0
            ? `import the folder directly: 'from ${withoutIndex} import ...'`
            : 'import the folder directly instead of its index module';
        accept(
            'error',
            `Redundant 'index' import: 'index' is a folder's default module and is ` +
                `resolved implicitly — ${suggestion}.`,
            { node, property: 'sourcePackage', code: ErrorCode.TC_REDUNDANT_INDEX_IMPORT },
        );
    };

    /**
     * Flag a `source` file that imports a test-only dependency.
     *
     * No-ops when the importer is itself a test file (test files MAY use test
     * dependencies) or when the imported package is not a test-only dependency
     * (regular deps, stdlib imports, and local source modules all pass through).
     */
    checkTestDependencyVisibility = (node: ast.Import, accept: ValidationAcceptor): void => {
        const segments = node.sourcePackage?.segments;
        // A package reference is `<scope>/<pkg>/...`; fewer than two segments
        // cannot name a dependency (local single-segment modules, etc.).
        if (!segments || segments.length < 2) {
            return;
        }

        const importerUri = AstUtils.getDocument(node).uri;
        // Test files are allowed to reach test dependencies.
        if (this.workspaceManager.isTestFile(importerUri)) {
            return;
        }

        const scopedName = `${segments[0]}/${segments[1]}`;
        if (!this.workspaceManager.isTestOnlyDependency(scopedName)) {
            return;
        }

        accept(
            "error",
            `'${scopedName}' is a test dependency and cannot be imported from a source file. ` +
                `Move this import into the test folder, or promote '${scopedName}' from ` +
                `'testDependencies' to 'dependencies' in module.json.`,
            { node, property: "sourcePackage", code: ErrorCode.TC_TEST_DEPENDENCY_IN_SOURCE },
        );
    };
}
