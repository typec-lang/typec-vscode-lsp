import { DefaultWorkspaceManager, type FileSystemNode, LangiumDocument, LangiumDocumentFactory, URI, UriUtils, WorkspaceFolder } from "langium";
import { LangiumSharedServices } from "langium/lsp";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { builtins } from "../builtins/index.js";
import { TypeCModuleConfig } from "./tc-module.js";
import { CancellationToken } from "vscode-jsonrpc";
import { decodeUtf8Strict, sourceDecodeFailures, type SourceDecodeFailures } from "./tc-source-encoding.js";

export const StdlibScheme = "tcstd";

/** A place a module path is looked up in (spec 2.1.2). */
export type LookupPlace = 'stdlib' | 'test-folder' | 'importer-folder' | 'source-root' | 'package-name' | 'dependency';

/** One place that found a module path, and the file it found there. */
export interface ModuleRoute {
    place: LookupPlace;
    uri: URI;
}

/**
 * The outcome of resolving a module path:
 * - `ok`: one module, possibly reached by several routes;
 * - `unknown`: no lookup place finds the path;
 * - `ambiguous`: the places find different modules (every route is listed);
 * - `undeclared`: no lookup place finds the path, and its first two names are a
 *   package present in the dependencies folder but not declared in `module.json`
 *   (`uri` is the module inside that package, when it exists).
 */
export type ModuleResolution =
    | { kind: 'ok'; uri: URI; routes: ModuleRoute[] }
    | { kind: 'unknown' }
    | { kind: 'ambiguous'; routes: ModuleRoute[] }
    | { kind: 'undeclared'; packageName: string; uri?: URI };

/** True when `filePath` is `folder` itself or lies under it. */
function isInside(folder: string, filePath: string): boolean {
    const rel = path.relative(folder, filePath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve the stdlib/ directory. `TYPEC_STDLIB` wins, as it does for the compiler;
 * otherwise try multiple strategies:
 * 1. ESM: import.meta.url -> ../../stdlib/
 * 2. CJS bundle (extension): __dirname -> ../../../language/stdlib/
 * 3. CJS fallback: __dirname -> ../../stdlib/
 */
function resolveStdlibPath(): string {
    const fromEnvironment = process.env.TYPEC_STDLIB;
    if (fromEnvironment) {
        return path.resolve(fromEnvironment);
    }
    const candidates: string[] = [];

    // Try ESM resolution
    try {
        if (typeof import.meta?.url === 'string') {
            const thisDir = path.dirname(fileURLToPath(import.meta.url));
            candidates.push(path.resolve(thisDir, '..', '..', 'stdlib'));
        }
    } catch { /* not in ESM context */ }

    // Try CJS resolution (__dirname)
    if (typeof __dirname === 'string') {
        // From extension bundle: packages/extension/out/language/ -> packages/language/stdlib/
        candidates.push(path.resolve(__dirname, '..', '..', '..', 'language', 'stdlib'));
        // From language out: packages/language/out/workspace/ -> packages/language/stdlib/
        candidates.push(path.resolve(__dirname, '..', '..', 'stdlib'));
    }

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    // Return the first candidate even if it doesn't exist (will be handled gracefully)
    return candidates[0] ?? path.resolve('stdlib');
}


export class TCWorkspaceManager extends DefaultWorkspaceManager {
    private readonly documentFactory: LangiumDocumentFactory;
    private moduleConfig: TypeCModuleConfig | undefined;
    private moduleRootPath: URI | undefined;

    /** Absolute path to the stdlib/ directory on disk */
    private readonly stdlibPath: string;
    /** Map of stdlib relative paths (e.g. "io.tc") to their tcstd:/ URIs */
    private readonly stdlibUris: Map<string, URI> = new Map();
    /** The text this manager loaded for each standard library module, by URI */
    private readonly stdlibTexts: Map<string, string> = new Map();
    /** Source files that failed strict UTF-8 decoding, shared with the file system provider and validator */
    private readonly decodeFailures: SourceDecodeFailures;

    /**
     * RELEASE build flag. When true, `_`-prefixed files (and dirs) in the project
     * are NOT loaded — they are local/dev-only ("ghost") files excluded from the
     * shipped package. A public module that imports one then fails to resolve at
     * the author's own release build (and at publish), so we never ship a tarball
     * that breaks for consumers (publish drops `_*` files from the tarball). Set
     * by buildWorkspace before initializeWorkspace; default false (debug/local).
     */
    public releaseMode = false;

    constructor(services: LangiumSharedServices) {
        super(services);
        this.documentFactory = services.workspace.LangiumDocumentFactory;
        this.stdlibPath = resolveStdlibPath();
        this.decodeFailures = sourceDecodeFailures(services);
    }

    protected override async loadAdditionalDocuments(_folders: WorkspaceFolder[], collector: (document: LangiumDocument) => void): Promise<void> {
        // Load built-in prototypes (Array, String, Coroutine, etc.)
        for (const [uri, content] of Object.entries(builtins)) {
            if (uri === 'libraryScheme') continue;
            collector(this.documentFactory.fromString(content, URI.parse(uri)));
        }

        // Load stdlib .tc files from packages/language/stdlib/
        this.loadStdlibDocuments(collector);
    }

    /**
     * Recursively scan the stdlib/ directory and load all .tc files as documents.
     * Each file gets a tcstd:/ URI (e.g. tcstd:/io.tc, tcstd:/internal/io.tc).
     */
    private loadStdlibDocuments(collector: (document: LangiumDocument) => void): void {
        if (!fs.existsSync(this.stdlibPath)) {
            return;
        }

        const loadDir = (dirPath: string) => {
            const entries = fs.readdirSync(dirPath, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = path.join(dirPath, entry.name);
                if (entry.isDirectory()) {
                    loadDir(fullPath);
                } else if (entry.isFile() && entry.name.endsWith('.tc')) {
                    const relativePath = path.relative(this.stdlibPath, fullPath);
                    const uri = URI.parse(`${StdlibScheme}:/${relativePath}`);
                    const bytes = fs.readFileSync(fullPath);
                    const content = this.decodeFailures.record(uri, decodeUtf8Strict(bytes), bytes);
                    this.stdlibUris.set(relativePath, uri);
                    this.stdlibTexts.set(uri.toString(), content);
                    collector(this.documentFactory.fromString(content, uri));
                }
            }
        };

        loadDir(this.stdlibPath);
    }

    /**
     * Per-file load filter. In {@link releaseMode}, `_`-prefixed files/dirs are
     * skipped so the project builds exactly as it will ship.
     */
    override shouldIncludeEntry(entry: FileSystemNode): boolean {
        if (this.releaseMode && UriUtils.basename(entry.uri).startsWith('_')) {
            return false;
        }
        return super.shouldIncludeEntry(entry);
    }

    override async initializeWorkspace(folders: WorkspaceFolder[], cancelToken = CancellationToken.None): Promise<void> {
        this.folders = folders;
        await super.initializeWorkspace(folders, cancelToken);
        this.getModuleConfig()
    }

    /**
     * Make `folders` the project: the `module.json` read for the folders before is
     * forgotten, and the one of these folders is read. The documents are not touched.
     */
    useFolders(folders: WorkspaceFolder[]): void {
        this.folders = folders;
        this.moduleConfig = undefined;
        this.moduleRootPath = undefined;
        this.getModuleConfig();
    }

    public getModuleConfig(): TypeCModuleConfig | undefined {
        if (this.moduleConfig) {
            return this.moduleConfig;
        }

        const workingDirs = this.folders?.map(folder => URI.parse(folder.uri).fsPath);

        if(!workingDirs) {
            return undefined;
        }

        // find the module.json file in the working directories
        const moduleJsonPaths = workingDirs.map(dir => path.join(dir, 'module.json'));

        // Find the first module.json file that exists
        const moduleJsonPath = moduleJsonPaths.find(path => this.fileSystemProvider.existsSync(URI.parse(path)));
        // Assign the module root to where the module.json file is found
        this.moduleRootPath = moduleJsonPath ? URI.file(path.dirname(moduleJsonPath)) : undefined;
        
        if (!moduleJsonPath) {
            console.error('No module.json file found');
            return undefined;
        }
        const content = this.fileSystemProvider.readFileSync(URI.parse(moduleJsonPath));
        const parsed = JSON.parse(content);
        // Validate it's a proper TypeCModuleConfig object
        if (typeof parsed === 'object' && parsed !== null) {
            this.moduleConfig = parsed;
        }
        return this.moduleConfig;
    }

    /**
     * Returns the dependencies folder for the current module as a URI,
     */
    getDependenciesFolder(): URI | undefined {
        if (!this.moduleConfig?.deps) {
            return undefined;
        }

        return URI.parse(this.moduleConfig?.deps);
    }

    /**
     * True when `uri` is a `.tc` file living under the module's configured
     * `test` folder. Files under `test/` form a separate source root with access
     * to the package's own `source` modules AND its `testDependencies`; files
     * elsewhere (i.e. under `source/`) get only the regular `dependencies`.
     *
     * Returns false when no `test` folder is configured, when the module root is
     * unknown, or when `uri` lies outside the test folder.
     */
    isTestFile(uri: URI): boolean {
        if (!this.moduleConfig) {
            this.getModuleConfig();
        }
        const testFolder = this.moduleConfig?.test;
        const moduleRoot = this.moduleRootPath?.fsPath;
        if (!testFolder || !moduleRoot) {
            return false;
        }

        const testRoot = path.resolve(moduleRoot, testFolder);
        const filePath = path.resolve(uri.fsPath);
        const rel = path.relative(testRoot, filePath);
        // Inside the test root iff the relative path neither escapes upward
        // (`..`) nor is absolute (different drive/root on Windows).
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    }

    /**
     * True when `scopedName` (e.g. `acme/foo`) is a TEST-ONLY dependency: listed
     * under `testDependencies` and NOT under regular `dependencies`. Such a
     * package is visible only to files under the `test` folder; importing it from
     * a `source` file is a diagnostic (it would break consumers, who never
     * receive test dependencies). A package listed in BOTH is a normal
     * dependency and returns false.
     */
    isTestOnlyDependency(scopedName: string): boolean {
        if (!this.moduleConfig) {
            this.getModuleConfig();
        }
        const testDeps = this.moduleConfig?.testDependencies;
        const deps = this.moduleConfig?.dependencies;
        if (!testDeps || !(scopedName in testDeps)) {
            return false;
        }
        return !(deps && scopedName in deps);
    }

    /**
     * Resolve an import's `baseName` (a slash-joined module path ending in `.tc`)
     * to a file URI. A thin wrapper over {@link resolveModule}: it answers only
     * when the path names exactly one module.
     */
    findLibrary(baseName: string, importerUri?: URI): URI | undefined {
        const segments = baseName.replace(/\.tc$/, '').split(/[\\/]/);
        const resolution = this.resolveModule(segments, importerUri);
        return resolution.kind === 'ok' ? resolution.uri : undefined;
    }

    /**
     * Resolve a module path (its dotted names, `from a.b.c` -> ["a","b","c"])
     * against the lookup places of spec 2.1.2, for the file `importerUri`.
     *
     * A path starting with `std` names a standard library module and nothing
     * else. Other paths are looked up in every applicable place at once:
     *
     * - a file inside a dependency: that dependency's importer folder, source
     *   root and own name, plus the packages in the dependencies folder;
     * - any other file: the test folder (test files only), the importer's
     *   folder, the source root, the package's own name, and the declared
     *   dependencies.
     *
     * Every place that finds the path adds a route. Routes to one file are one
     * module; routes to different files are ambiguous. A test file that finds
     * the path in the test folder takes it from there, without comparing it with
     * the source root or the package's own name.
     */
    resolveModule(segments: readonly string[], importerUri?: URI): ModuleResolution {
        const segs = segments.filter(s => s.length > 0);
        if (segs.length === 0) {
            return { kind: 'unknown' };
        }
        if (segs[0] === 'std') {
            const uri = this.resolveStdlib(segs.slice(1));
            return uri ? { kind: 'ok', uri, routes: [{ place: 'stdlib', uri }] } : { kind: 'unknown' };
        }

        if (!this.moduleConfig) {
            this.getModuleConfig();
        }
        const importerPath = importerUri?.scheme === 'file' ? importerUri.fsPath : undefined;
        const routes: ModuleRoute[] = [];
        const add = (place: LookupPlace, uri: URI | undefined) => {
            if (uri) routes.push({ place, uri });
        };

        const dependency = importerPath ? this.dependencyContaining(importerPath) : undefined;
        if (dependency) {
            // Inside a dependency, imports resolve against that dependency's own
            // folders, never the project's source or test folders.
            add('importer-folder', this.resolveInRoot(path.dirname(importerPath!), segs));
            add('source-root', this.resolveInRoot(dependency.sourceDir, segs));
            if (dependency.name && segs.length >= 2 && `${segs[0]}/${segs[1]}` === dependency.name) {
                add('package-name', this.resolveInRoot(dependency.sourceDir, segs.slice(2)));
            }
            // A dependency's own dependencies are reached through the shared
            // dependencies folder, without a declaration check.
            if (segs.length >= 2) {
                add('dependency', this.resolveInPackage(segs[0], segs[1], segs.slice(2)));
            }
            return this.decide(routes);
        }

        const sourceDir = this.sourceRootPath();
        const testDir = importerUri && this.isTestFile(importerUri) ? this.testRootPath() : undefined;
        if (testDir) {
            add('test-folder', this.resolveInRoot(testDir, segs));
        }
        if (importerPath) {
            add('importer-folder', this.resolveInRoot(path.dirname(importerPath), segs));
        }
        if (sourceDir) {
            add('source-root', this.resolveInRoot(sourceDir, segs));
            const ownName = this.moduleConfig?.name;
            if (ownName && segs.length >= 2 && `${segs[0]}/${segs[1]}` === ownName) {
                add('package-name', this.resolveInRoot(sourceDir, segs.slice(2)));
            }
        }
        if (segs.length >= 2 && this.isDeclaredDependency(`${segs[0]}/${segs[1]}`)) {
            add('dependency', this.resolveInPackage(segs[0], segs[1], segs.slice(2)));
        }

        const considered = routes.some(r => r.place === 'test-folder')
            ? routes.filter(r => r.place !== 'source-root' && r.place !== 'package-name')
            : routes;
        if (considered.length === 0 && segs.length >= 2) {
            const packageName = `${segs[0]}/${segs[1]}`;
            if (!this.isDeclaredDependency(packageName) && this.isPackagePresent(segs[0], segs[1])) {
                return { kind: 'undeclared', packageName, uri: this.resolveInPackage(segs[0], segs[1], segs.slice(2)) };
            }
        }
        return this.decide(considered);
    }

    /** One module when every route reaches the same file, ambiguous when they reach several. */
    private decide(routes: ModuleRoute[]): ModuleResolution {
        if (routes.length === 0) {
            return { kind: 'unknown' };
        }
        const distinct = new Set(routes.map(r => r.uri.toString()));
        if (distinct.size === 1) {
            return { kind: 'ok', uri: routes[0].uri, routes };
        }
        return { kind: 'ambiguous', routes };
    }

    /** Accept the virtual module and its on-disk source only while their text matches. */
    isStdlibModule(document: LangiumDocument, rest: readonly string[]): boolean {
        const uri = this.resolveStdlib([...rest]);
        if (!uri || this.stdlibTexts.get(uri.toString()) !== document.textDocument.getText()) return false;
        if (document.uri.toString() === uri.toString()) return true;
        if (document.uri.scheme !== 'file') return false;

        const relative = uri.path.slice(1);
        if (document.uri.fsPath === path.join(this.stdlibPath, relative)) return true;

        // A packaged extension loads a separate copy. Identify a source checkout
        // from the file itself so opening shared.tc without a workspace also works.
        const suffix = path.join('packages', 'language', 'stdlib', relative);
        const file = document.uri.fsPath;
        if (!file.endsWith(path.sep + suffix)) return false;
        const root = file.slice(0, -suffix.length);
        const manifestName = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
        try {
            return manifestName(root) === 'type-c-workspace'
                && manifestName(path.join(root, 'packages', 'language')) === 'type-c-language';
        } catch {
            return false;
        }
    }

    /** The standard library module `rest` names: `<rest>.tc`, else `<rest>/index.tc`. */
    private resolveStdlib(rest: string[]): URI | undefined {
        if (rest.length > 0) {
            const file = this.stdlibUris.get(path.join(...rest) + '.tc');
            if (file) return file;
        }
        return this.stdlibUris.get(path.join(...rest, 'index.tc'));
    }

    /**
     * Resolve `rest` under `rootDir`: `<rest>.tc`, else the folder module
     * `<rest>/index.tc`. An empty `rest` names the root's own `index.tc`.
     */
    private resolveInRoot(rootDir: string, rest: readonly string[]): URI | undefined {
        if (rest.length > 0) {
            const file = URI.file(path.join(rootDir, ...rest) + '.tc');
            if (this.isFile(file)) return file;
        }
        const folderIndex = URI.file(path.join(rootDir, ...rest, 'index.tc'));
        return this.isFile(folderIndex) ? folderIndex : undefined;
    }

    /** Resolve `rest` in the source root of the package `<scope>/<name>` of the dependencies folder. */
    private resolveInPackage(scope: string, name: string, rest: readonly string[]): URI | undefined {
        const depsRoot = this.dependenciesRootPath();
        if (!depsRoot) return undefined;
        const config = this.readPackageConfig(path.join(depsRoot, scope, name));
        if (!config) return undefined;
        return this.resolveInRoot(path.join(depsRoot, scope, name, config.source), rest);
    }

    /** True when `<scope>/<name>` is listed under `dependencies` or `testDependencies`. */
    isDeclaredDependency(packageName: string): boolean {
        const config = this.moduleConfig;
        return !!config && (
            (!!config.dependencies && packageName in config.dependencies) ||
            (!!config.testDependencies && packageName in config.testDependencies));
    }

    /** True when the dependencies folder holds a package `<scope>/<name>` with a `module.json`. */
    private isPackagePresent(scope: string, name: string): boolean {
        const depsRoot = this.dependenciesRootPath();
        return !!depsRoot && this.readPackageConfig(path.join(depsRoot, scope, name)) !== undefined;
    }

    /**
     * The `source` folder and `name` of the package rooted at `packageRoot`, from
     * its `module.json`; undefined when there is no manifest. The source folder
     * defaults to `src` when the manifest omits it or cannot be read.
     */
    private readPackageConfig(packageRoot: string): { source: string; name?: string } | undefined {
        const manifest = URI.file(path.join(packageRoot, 'module.json'));
        if (!this.isFile(manifest)) return undefined;
        try {
            const config = JSON.parse(this.fileSystemProvider.readFileSync(manifest));
            const source = typeof config?.source === 'string' && config.source.length > 0 ? config.source : 'src';
            const name = typeof config?.name === 'string' ? config.name : undefined;
            return { source, name };
        } catch {
            return { source: 'src' };
        }
    }

    /**
     * The dependency package holding `filePath`: a folder `<deps>/<scope>/<name>`
     * with a `module.json`. Undefined for a file outside the dependencies folder.
     */
    private dependencyContaining(filePath: string): { root: string; sourceDir: string; name?: string } | undefined {
        const depsRoot = this.dependenciesRootPath();
        if (!depsRoot) return undefined;
        const rel = path.relative(depsRoot, filePath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
        const parts = rel.split(path.sep);
        if (parts.length < 3) return undefined;
        const root = path.join(depsRoot, parts[0], parts[1]);
        const config = this.readPackageConfig(root);
        if (!config) return undefined;
        return { root, sourceDir: path.join(root, config.source), name: config.name };
    }

    /**
     * The folder a module path is resolved in, for a project file: the root
     * (source root, test folder, or a dependency's source root) holding it.
     * The innermost one wins when they nest. Undefined for a file in none.
     */
    lookupRootOf(uri: URI): { root: string; kind: 'source' | 'test' | 'dependency' } | undefined {
        // Without a workspace folder there is no project, and so no lookup root.
        if (uri.scheme !== 'file' || !this.folders?.length) return undefined;
        if (!this.moduleConfig) {
            this.getModuleConfig();
        }
        const filePath = uri.fsPath;
        const dependency = this.dependencyContaining(filePath);
        if (dependency) {
            return isInside(dependency.sourceDir, filePath) ? { root: dependency.sourceDir, kind: 'dependency' } : undefined;
        }
        const candidates: { root: string; kind: 'source' | 'test' }[] = [];
        const sourceDir = this.sourceRootPath();
        const testDir = this.testRootPath();
        if (sourceDir && isInside(sourceDir, filePath)) candidates.push({ root: sourceDir, kind: 'source' });
        if (testDir && isInside(testDir, filePath)) candidates.push({ root: testDir, kind: 'test' });
        candidates.sort((a, b) => b.root.length - a.root.length);
        return candidates[0];
    }

    /** A file's path for messages: relative to the project folder, with `/` separators. */
    displayPath(uri: URI): string {
        const moduleRoot = this.moduleRootPath?.fsPath;
        const shown = moduleRoot && isInside(moduleRoot, uri.fsPath) ? path.relative(moduleRoot, uri.fsPath) : uri.fsPath;
        return shown.split(path.sep).join('/');
    }

    /** True when `uri` names an existing regular file. */
    isFile(uri: URI): boolean {
        try {
            return this.fileSystemProvider.existsSync(uri) && this.fileSystemProvider.statSync(uri).isFile;
        } catch {
            return false;
        }
    }

    private sourceRootPath(): string | undefined {
        const moduleRoot = this.moduleRootPath?.fsPath;
        return moduleRoot ? path.resolve(moduleRoot, this.moduleConfig?.source ?? '') : undefined;
    }

    private testRootPath(): string | undefined {
        const moduleRoot = this.moduleRootPath?.fsPath;
        const test = this.moduleConfig?.test;
        return moduleRoot && test ? path.resolve(moduleRoot, test) : undefined;
    }

    private dependenciesRootPath(): string | undefined {
        const moduleRoot = this.moduleRootPath?.fsPath;
        return moduleRoot ? path.resolve(moduleRoot, this.moduleConfig?.deps ?? 'deps') : undefined;
    }
}
