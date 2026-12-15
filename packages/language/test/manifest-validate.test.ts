/**
 * Package-manager artifact validator tests.
 *
 * Covers the PURE exported validators of
 * `src/workspace/tc-manifest-validate.ts`:
 *   - `validateModuleConfig(raw)` — validates a `module.json`
 *   - `validateLockfile(raw)`     — validates a `module.lock`
 *   - `slugifyPackageName(name)`  — `acme/term` -> `acme_term`
 *
 * The schema is LOCKED; these tests pin every documented field rule and each
 * individual failure mode, asserting the specific `errors[].path` so a
 * regression that silently relaxes a check (or moves an error to the wrong
 * field) is caught.
 */

import { describe, it, expect } from 'vitest';
import {
    validateModuleConfig,
    validateLockfile,
    slugifyPackageName,
    resolveNativeName,
} from '../src/workspace/tc-manifest-validate.js';

// === Helpers ===

/** A fully-valid module.json with every documented field populated. */
function validModule(): Record<string, unknown> {
    return {
        name: 'acme/term',
        version: '1.2.0',
        source: 'src',
        test: 'test',
        deps: 'deps',
        dependencies: { 'acme/ansi': '^1.0.0' },
        testDependencies: { 'acme/testkit': '^0.3.0' },
        native: { name: 'acme_term', csource: 'native', build: 'cmake' },
        typec: '^0.9.0',
        registry: 'https://reg.type-c.org',
        private: false,
        exclude: ['*.test.tc'],
        description: 'a terminal lib',
        author: 'acme',
        license: 'MIT',
        repository: 'https://github.com/acme/term',
        homepage: 'https://acme.dev',
        bugs: 'https://github.com/acme/term/issues',
        tags: ['terminal'],
    };
}

/** A fully-valid module.lock. */
function validLock(): Record<string, unknown> {
    return {
        lockfileVersion: 1,
        root: { name: 'acme/myapp', version: '0.1.0' },
        nativeDir: 'deps/.native',
        packages: {
            'acme/ansi@1.0.3': {
                version: '1.0.3',
                resolved: 'packages/acme/ansi/1.0.3/source.tar.gz',
                integrity: 'sha256-abcDEF123+/=',
                dependencies: { 'acme/io': '^2.1.0' },
                source: 'deps/acme/ansi',
                native: { name: 'acme_ansi' },
            },
        },
    };
}

/** True iff `errors` contains an entry at the exact dotted `path`. */
function hasError(
    errors: { path: string; message: string }[],
    path: string,
): boolean {
    return errors.some((e) => e.path === path);
}

// === slugifyPackageName ===

describe('slugifyPackageName', () => {
    it('replaces the scope separator with underscore', () => {
        expect(slugifyPackageName('acme/term')).toBe('acme_term');
    });
});

describe('resolveNativeName', () => {
    const base = { version: '1.0.0', source: 'src', compiler: { target: 'library' } };
    it('defaults to slug(name) when native.name is omitted', () => {
        const cfg = { ...base, name: 'acme/term', native: { csource: 'native', build: 'cmake' } } as any;
        expect(resolveNativeName(cfg)).toBe('acme_term');
    });
    it('uses the explicit native.name when provided', () => {
        const cfg = { ...base, name: 'acme/term', native: { name: 'acme_terminal', csource: 'native', build: 'cmake' } } as any;
        expect(resolveNativeName(cfg)).toBe('acme_terminal');
    });
    it('returns undefined when there is no native block', () => {
        const cfg = { ...base, name: 'acme/term' } as any;
        expect(resolveNativeName(cfg)).toBeUndefined();
    });
});

// === validateModuleConfig — happy path ===

describe('validateModuleConfig — valid', () => {
    it('accepts a fully-populated, valid manifest', () => {
        const res = validateModuleConfig(validModule());
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.value).toBeDefined();
    });

    it('accepts a minimal pure-Type-C manifest (no native, no deps)', () => {
        const res = validateModuleConfig({
            name: 'acme/term',
            version: '0.0.1',
            source: 'src',
            compiler: { target: 'library' },
        });
        expect(res.ok).toBe(true);
    });

    it('accepts a runnable target with an entry', () => {
        const res = validateModuleConfig({
            name: 'acme/app',
            version: '1.0.0',
            source: 'src',
            compiler: { target: 'runnable', entry: 'src/main.tc' },
        });
        expect(res.ok).toBe(true);
    });

    it('accepts a prerelease+build semver version', () => {
        const m = validModule();
        m.version = '1.2.0-rc.1+build.5';
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('accepts a native block with name omitted (defaults to slug)', () => {
        const m = validModule();
        m.native = { csource: 'native', build: 'cmake' };
        expect(validateModuleConfig(m).ok).toBe(true);
    });
});

// === validateModuleConfig — failure modes ===

describe('validateModuleConfig — failures', () => {
    it('rejects non-object input', () => {
        const res = validateModuleConfig(null);
        expect(res.ok).toBe(false);
        expect(res.value).toBeUndefined();
    });

    it('rejects an unscoped name', () => {
        const m = validModule();
        m.name = 'term';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'name')).toBe(true);
    });

    it('rejects a name with more than one slash', () => {
        const m = validModule();
        m.name = 'acme/sub/term';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'name')).toBe(true);
    });

    it('rejects an uppercase name segment', () => {
        const m = validModule();
        m.name = 'Acme/Term';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'name')).toBe(true);
    });

    it('reports a missing name', () => {
        const m = validModule();
        delete m.name;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'name')).toBe(true);
    });

    it('rejects a bad semver version', () => {
        const m = validModule();
        m.version = '1.2';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'version')).toBe(true);
    });

    it('reports a missing version', () => {
        const m = validModule();
        delete m.version;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'version')).toBe(true);
    });

    it('reports a missing source', () => {
        const m = validModule();
        delete m.source;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'source')).toBe(true);
    });

    it('accepts an omitted test folder (optional)', () => {
        const m = validModule();
        delete m.test;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
    });

    it('rejects an empty test folder', () => {
        const m = validModule();
        m.test = '';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'test')).toBe(true);
    });

    // The `compiler` block (target/entry) is LEGACY: no longer required, and a
    // present block is accepted with a deprecation warning rather than rejected.
    // The entry point is auto-detected as the single top-level `fn main`.
    it('accepts a missing compiler block (no longer required)', () => {
        const m = validModule();
        delete m.compiler;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
    });

    it('warns (does not error) on a legacy compiler block with target/entry', () => {
        const m = validModule();
        m.compiler = { target: 'runnable', entry: 'src/main.tc' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
        expect((res.warnings ?? []).some((w) => w.path === 'compiler')).toBe(true);
    });

    it('rejects a bad dependency constraint', () => {
        const m = validModule();
        m.dependencies = { 'acme/ansi': 'not-a-version' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'dependencies.acme/ansi')).toBe(true);
    });

    it('rejects an unscoped dependency name', () => {
        const m = validModule();
        m.dependencies = { ansi: '^1.0.0' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'dependencies.ansi')).toBe(true);
    });

    it('rejects a bad testDependency constraint', () => {
        const m = validModule();
        m.testDependencies = { 'acme/testkit': 'latest' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'testDependencies.acme/testkit')).toBe(true);
    });

    it('rejects a native.name that is not filename-safe', () => {
        const m = validModule();
        m.native = { name: 'acme-term', csource: 'native', build: 'cmake' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.name')).toBe(true);
    });

    it('rejects a native.name missing the scope prefix', () => {
        const m = validModule();
        // filename-safe but does NOT begin with 'acme_'
        m.native = { name: 'foo_term', csource: 'native', build: 'cmake' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.name')).toBe(true);
    });

    it('rejects an empty native.csource', () => {
        const m = validModule();
        m.native = { name: 'acme_term', csource: '', build: 'cmake' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.csource')).toBe(true);
    });

    it('rejects a bad native.build enum', () => {
        const m = validModule();
        m.native = { name: 'acme_term', csource: 'native', build: 'ninja' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.build')).toBe(true);
    });

    it("rejects the removed 'command' native.build (security policy)", () => {
        const m = validModule();
        m.native = { name: 'acme_term', csource: 'native', build: 'command' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.build')).toBe(true);
    });

    it('accepts an optional filename-safe native.artifact override', () => {
        const m = validModule();
        m.native = {
            name: 'acme_term',
            csource: 'native',
            build: 'cmake',
            artifact: 'libacme_term.dylib',
        };
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('rejects a native.artifact containing a path separator', () => {
        const m = validModule();
        m.native = {
            name: 'acme_term',
            csource: 'native',
            build: 'cmake',
            artifact: '../libacme_term.dylib',
        };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.artifact')).toBe(true);
    });

    it('rejects an empty native.artifact', () => {
        const m = validModule();
        m.native = {
            name: 'acme_term',
            csource: 'native',
            build: 'cmake',
            artifact: '',
        };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'native.artifact')).toBe(true);
    });

    it('accepts a native.name equal to the slug default', () => {
        const m = validModule();
        // slug(acme/term) = acme_term; also has prefix acme_
        m.native = { name: 'acme_term', csource: 'native', build: 'make' };
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('rejects a bad typec constraint', () => {
        const m = validModule();
        m.typec = 'garbage';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'typec')).toBe(true);
    });

    it('rejects a non-http registry URL', () => {
        const m = validModule();
        m.registry = 'ftp://reg.type-c.org';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'registry')).toBe(true);
    });
});

// === validateModuleConfig — unknown fields + metadata + repository ===

describe('validateModuleConfig — unknown fields', () => {
    it('rejects an unknown top-level field (e.g. a typo for repository.url)', () => {
        // `url` is not a top-level field — repository.url is. Its nearest known
        // field is distance 3 (> the <= 2 suggestion threshold), so no "did you
        // mean" is offered; the unknown-field error is still raised and names it.
        const m = { ...validModule(), url: 'https://x' } as Record<string, unknown>;
        delete (m as any).repository;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'url')).toBe(true);
        const e = res.errors.find((x) => x.path === 'url')!;
        expect(e.message).toContain('unknown field "url"');
    });

    it('suggests "repository" for a misspelled "repostiory" key', () => {
        const m = validModule();
        delete m.repository;
        (m as any).repostiory = 'https://github.com/acme/term';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        const e = res.errors.find((x) => x.path === 'repostiory');
        expect(e).toBeDefined();
        expect(e!.message).toContain('did you mean "repository"');
    });

    it('allows the publish-injected readme and the $schema editor hint', () => {
        const m = { ...validModule(), readme: '# hi', $schema: './schema.json' };
        expect(validateModuleConfig(m).ok).toBe(true);
    });
});

describe('validateModuleConfig — metadata', () => {
    it('rejects a non-url homepage', () => {
        const m = validModule();
        m.homepage = 'not-a-url';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'homepage')).toBe(true);
    });

    it('rejects a non-url bugs', () => {
        const m = validModule();
        m.bugs = 'mailto:x@y.z';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'bugs')).toBe(true);
    });

    it('rejects tags that are not an array', () => {
        const m = validModule();
        m.tags = 'x';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'tags')).toBe(true);
    });

    it('rejects a non-boolean private', () => {
        const m = validModule();
        m.private = 'yes';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'private')).toBe(true);
    });

    it('rejects exclude that is not an array of strings', () => {
        const m = validModule();
        m.exclude = [1, 2];
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'exclude')).toBe(true);
    });

    it('rejects an empty description / author / license', () => {
        for (const k of ['description', 'author', 'license'] as const) {
            const m = validModule();
            (m as any)[k] = '';
            const res = validateModuleConfig(m);
            expect(res.ok).toBe(false);
            expect(hasError(res.errors, k)).toBe(true);
        }
    });
});

describe('validateModuleConfig — repository', () => {
    it('accepts a bare-string repository but emits a warning', () => {
        const m = validModule();
        m.repository = 'https://github.com/acme/term';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
        expect(res.warnings).toBeDefined();
        expect(res.warnings!.length).toBeGreaterThan(0);
        expect(res.warnings!.some((w) => w.path === 'repository')).toBe(true);
    });

    it('accepts the object form { url } with no repository warning', () => {
        const m = validModule();
        m.repository = { url: 'https://github.com/x/y' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
        expect((res.warnings ?? []).some((w) => w.path === 'repository')).toBe(false);
    });

    it('accepts the full object form { type, url, directory }', () => {
        const m = validModule();
        m.repository = { type: 'git', url: 'https://github.com/x/y', directory: 'packages/z' };
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('rejects a repository object missing url', () => {
        const m = validModule();
        m.repository = { type: 'git' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'repository.url')).toBe(true);
    });

    it('rejects a repository object with a non-http url', () => {
        const m = validModule();
        m.repository = { url: 'git@github.com:x/y.git' };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'repository.url')).toBe(true);
    });

    it('rejects a repository that is neither string nor object', () => {
        const m = validModule();
        m.repository = 42;
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'repository')).toBe(true);
    });
});

// === validateModuleConfig — security (BUILD-ONLY policy) ===

describe('validateModuleConfig — security block', () => {
    it('accepts a manifest with security.build.network: true', () => {
        const m = validModule();
        m.security = { build: { network: true } };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
    });

    it('accepts a manifest with security.build.network: false', () => {
        const m = validModule();
        m.security = { build: { network: false } };
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('accepts security.build as an empty object (network defaults to false)', () => {
        const m = validModule();
        m.security = { build: {} };
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('accepts an empty security object', () => {
        const m = validModule();
        m.security = {};
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('accepts a manifest with no security block at all', () => {
        const m = validModule();
        delete m.security;
        expect(validateModuleConfig(m).ok).toBe(true);
    });

    it('rejects a non-boolean security.build.network', () => {
        const m = validModule();
        m.security = { build: { network: 'yes' } };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'security.build.network')).toBe(true);
    });

    it('rejects a non-object security', () => {
        const m = validModule();
        m.security = 'open';
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'security')).toBe(true);
    });

    it('rejects a non-object security.build', () => {
        const m = validModule();
        m.security = { build: true };
        const res = validateModuleConfig(m);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'security.build')).toBe(true);
    });
});

// === validateLockfile — happy path ===

describe('validateLockfile — valid', () => {
    it('accepts a fully-valid lockfile', () => {
        const res = validateLockfile(validLock());
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.value).toBeDefined();
    });

    it('accepts a package entry without native (pure Type-C dep)', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        delete pkgs['acme/ansi@1.0.3'].native;
        expect(validateLockfile(lock).ok).toBe(true);
    });

    it('accepts an empty packages map', () => {
        const lock = validLock();
        lock.packages = {};
        expect(validateLockfile(lock).ok).toBe(true);
    });
});

// === validateLockfile — failure modes ===

describe('validateLockfile — failures', () => {
    it('rejects non-object input', () => {
        const res = validateLockfile(42);
        expect(res.ok).toBe(false);
        expect(res.value).toBeUndefined();
    });

    it('rejects the wrong lockfileVersion', () => {
        const lock = validLock();
        lock.lockfileVersion = 2;
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'lockfileVersion')).toBe(true);
    });

    it('rejects an unscoped root.name', () => {
        const lock = validLock();
        lock.root = { name: 'myapp', version: '0.1.0' };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'root.name')).toBe(true);
    });

    it('rejects a bad root.version', () => {
        const lock = validLock();
        lock.root = { name: 'acme/myapp', version: 'v1' };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'root.version')).toBe(true);
    });

    it('rejects an empty nativeDir', () => {
        const lock = validLock();
        lock.nativeDir = '';
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'nativeDir')).toBe(true);
    });

    it('rejects a malformed package key', () => {
        const lock = validLock();
        lock.packages = {
            'acme/ansi': {
                version: '1.0.3',
                resolved: 'x',
                integrity: 'sha256-abc',
                source: 'deps/acme/ansi',
            },
        };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi')).toBe(true);
    });

    it('rejects an unscoped name inside the package key', () => {
        const lock = validLock();
        lock.packages = {
            'ansi@1.0.3': {
                version: '1.0.3',
                resolved: 'x',
                integrity: 'sha256-abc',
                source: 'deps/ansi',
            },
        };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.ansi@1.0.3')).toBe(true);
    });

    it('rejects an entry.version that mismatches the key version', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        pkgs['acme/ansi@1.0.3'].version = '1.0.4';
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.version')).toBe(true);
    });

    it('rejects a malformed integrity string', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        pkgs['acme/ansi@1.0.3'].integrity = 'md5-deadbeef';
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.integrity')).toBe(true);
    });

    it('rejects an empty resolved field', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        pkgs['acme/ansi@1.0.3'].resolved = '';
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.resolved')).toBe(true);
    });

    it('rejects an empty source field', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        delete pkgs['acme/ansi@1.0.3'].source;
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.source')).toBe(true);
    });

    it('rejects a bad dependency constraint inside an entry', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        pkgs['acme/ansi@1.0.3'].dependencies = { 'acme/io': 'whatever' };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.dependencies.acme/io')).toBe(true);
    });

    it('rejects a native.name that is not filename-safe', () => {
        const lock = validLock();
        const pkgs = lock.packages as Record<string, Record<string, unknown>>;
        pkgs['acme/ansi@1.0.3'].native = { name: 'acme-ansi' };
        const res = validateLockfile(lock);
        expect(res.ok).toBe(false);
        expect(hasError(res.errors, 'packages.acme/ansi@1.0.3.native.name')).toBe(true);
    });
});
