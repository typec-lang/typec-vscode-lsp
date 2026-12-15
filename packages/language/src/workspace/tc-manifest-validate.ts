/**
 * Pure validators for the two Type-C package-manager artifacts:
 *   - `module.json`  -> {@link validateModuleConfig}
 *   - `module.lock`  -> {@link validateLockfile}
 *
 * These are dependency-free, hand-rolled validators (the typec workspace ships
 * no schema library such as zod). They are designed for reuse by the future
 * package-manager CLI: each returns a uniform `{ ok, errors, value? }` result
 * where `errors[].path` is a dotted JSON path into the offending field.
 */

import type { TypeCModuleConfig, TypeCNativeConfig } from "./tc-module.js";
import type { TypeCLockfile } from "./tc-lockfile.js";

// === Result shape ===

export type ValidationError = { path: string; message: string };

export type ValidationResult<T> = {
	ok: boolean;
	errors: ValidationError[];
	/**
	 * Non-fatal advisories. Optional and additive — existing consumers that only
	 * read `ok`/`errors`/`value` are unaffected. Populated e.g. when a deprecated
	 * but still-accepted shape is used (see the bare-string `repository`).
	 */
	warnings?: ValidationError[];
	value?: T;
};

// === Shared helpers ===

/** A single semver core: MAJOR.MINOR.PATCH with optional -prerelease and +build. */
const SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** One scoped-name segment: starts alnum, then alnum or hyphen. */
const NAME_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;

/** filename-safe identifier (C-identifier shape). */
const FILENAME_SAFE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A filename-safe artifact name (no path separators, no traversal): one or more
 * of letters/digits/underscore/hyphen/dot, used for the optional `native.artifact`
 * override (e.g. `libacme_term.dylib`). Disallows `/`, `\`, and bare `..`.
 */
const ARTIFACT_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** SRI form accepted in the lockfile (sha256 only). */
const INTEGRITY_RE = /^sha256-[A-Za-z0-9+/=]+$/;

/**
 * Slugify a scoped package name into a filename-safe prefix/default.
 * `acme/term` -> `acme_term`.
 */
export function slugifyPackageName(name: string): string {
	return name.replace(/\//g, "_");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
	return typeof v === "string" && v.length > 0;
}

/** A scoped name is exactly `scope/pkg`, each segment matching NAME_SEGMENT_RE. */
function isScopedName(v: unknown): v is string {
	if (typeof v !== "string") return false;
	const parts = v.split("/");
	if (parts.length !== 2) return false;
	return NAME_SEGMENT_RE.test(parts[0]) && NAME_SEGMENT_RE.test(parts[1]);
}

function isSemver(v: unknown): v is string {
	return typeof v === "string" && SEMVER_RE.test(v);
}

/**
 * A semver CONSTRAINT: `^x.y.z`, `~x.y.z`, exact `x.y.z`, or a simple
 * whitespace-joined range of comparator terms like `>=1.2 <2`.
 * Comparator operators: `^ ~ >= <= > < =` (or none for an exact pin).
 * Partial versions (`1`, `1.2`) are permitted in range terms.
 */
const CONSTRAINT_TERM_RE =
	/^(\^|~|>=|<=|>|<|=)?(0|[1-9]\d*)(\.(0|[1-9]\d*|x|\*))?(\.(0|[1-9]\d*|x|\*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isSemverConstraint(v: unknown): v is string {
	if (typeof v !== "string") return false;
	const trimmed = v.trim();
	if (trimmed.length === 0) return false;
	const terms = trimmed.split(/\s+/);
	return terms.every((t) => CONSTRAINT_TERM_RE.test(t));
}

/** Validate a `name -> constraint` dependency map, recording errors under `base`. */
function validateConstraintMap(
	raw: unknown,
	base: string,
	errors: ValidationError[],
): void {
	if (!isPlainObject(raw)) {
		errors.push({ path: base, message: `${base} must be an object` });
		return;
	}
	for (const [depName, constraint] of Object.entries(raw)) {
		if (!isScopedName(depName)) {
			errors.push({
				path: `${base}.${depName}`,
				message: `dependency name '${depName}' must be scoped (scope/pkg, lowercase)`,
			});
		}
		if (!isSemverConstraint(constraint)) {
			errors.push({
				path: `${base}.${depName}`,
				message: `'${String(constraint)}' is not a valid semver constraint`,
			});
		}
	}
}

function isHttpUrl(v: unknown): boolean {
	if (typeof v !== "string") return false;
	try {
		const u = new URL(v);
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

// === module.json ===

/**
 * Every legal top-level key in a `module.json`. Any other top-level key is an
 * unknown field (likely a typo) and is reported. `readme` is injected at publish
 * time (npm-packument style); `$schema` is an editor-support hint — both legal.
 */
const KNOWN_FIELDS = new Set<string>([
	"name",
	"version",
	"source",
	"compiler",
	"test",
	"deps",
	"dependencies",
	"testDependencies",
	"native",
	"natives",
	"security",
	"exclude",
	"typec",
	"registry",
	"description",
	"author",
	"license",
	"repository",
	"homepage",
	"bugs",
	"tags",
	"private",
	"llms",
	"csource",
	"readme",
	"$schema",
]);

/**
 * Classic iterative Levenshtein edit distance (two-row DP). Local + tiny so the
 * validator stays dependency-free; used only to suggest the nearest known field
 * for an unknown-field typo.
 */
function levenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	let prev = new Array<number>(n + 1);
	let curr = new Array<number>(n + 1);
	for (let j = 0; j <= n; j++) prev[j] = j;
	for (let i = 1; i <= m; i++) {
		curr[0] = i;
		for (let j = 1; j <= n; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			curr[j] = Math.min(
				prev[j] + 1, // deletion
				curr[j - 1] + 1, // insertion
				prev[j - 1] + cost, // substitution
			);
		}
		[prev, curr] = [curr, prev];
	}
	return prev[n];
}

/** Nearest known field within edit distance <= 2, or undefined. */
function nearestKnownField(key: string): string | undefined {
	let best: string | undefined;
	let bestDist = 3; // strictly require <= 2
	for (const known of KNOWN_FIELDS) {
		const d = levenshtein(key, known);
		if (d < bestDist) {
			bestDist = d;
			best = known;
		}
	}
	return best;
}

export function validateModuleConfig(
	raw: unknown,
): ValidationResult<TypeCModuleConfig> {
	const errors: ValidationError[] = [];
	const warnings: ValidationError[] = [];

	if (!isPlainObject(raw)) {
		return {
			ok: false,
			errors: [{ path: "", message: "module.json must be an object" }],
		};
	}

	// --- unknown-field detection (typo guard) ---
	for (const key of Object.keys(raw)) {
		if (KNOWN_FIELDS.has(key)) continue;
		const suggestion = nearestKnownField(key);
		errors.push({
			path: key,
			message:
				`unknown field "${key}"` +
				(suggestion ? ` — did you mean "${suggestion}"?` : ""),
		});
	}

	// --- name (required, scoped) ---
	if (raw.name === undefined) {
		errors.push({ path: "name", message: "name is required" });
	} else if (!isScopedName(raw.name)) {
		errors.push({
			path: "name",
			message:
				"name must be scoped (scope/pkg, exactly one '/', each segment ^[a-z0-9][a-z0-9-]*$)",
		});
	}

	// --- version (required, strict semver) ---
	if (raw.version === undefined) {
		errors.push({ path: "version", message: "version is required" });
	} else if (!isSemver(raw.version)) {
		errors.push({
			path: "version",
			message: "version must be strict semver (MAJOR.MINOR.PATCH)",
		});
	}

	// --- source (required, non-empty) ---
	if (raw.source === undefined) {
		errors.push({ path: "source", message: "source is required" });
	} else if (!isNonEmptyString(raw.source)) {
		errors.push({ path: "source", message: "source must be a non-empty string" });
	}

	// --- test (optional, non-empty) ---
	if (raw.test !== undefined && !isNonEmptyString(raw.test)) {
		errors.push({ path: "test", message: "test must be a non-empty string" });
	}

	// --- compiler (LEGACY, optional) ---
	// The `compiler` block (target/entry) is deprecated: library-vs-runnable is
	// inferred from the code, and the entry point is auto-detected as the single
	// top-level `fn main`. No longer required; warn (don't error) if still present
	// so existing manifests keep working — a future version will reject it.
	if (raw.compiler !== undefined) {
		if (!isPlainObject(raw.compiler)) {
			errors.push({ path: "compiler", message: "compiler must be an object" });
		} else if (raw.compiler.target !== undefined || raw.compiler.entry !== undefined) {
			warnings.push({
				path: "compiler",
				message:
					'the "compiler" block (target/entry) is legacy and will be removed in a ' +
					"future version — the entry point is auto-detected from the single " +
					"top-level `fn main`. Consider removing it.",
			});
		}
	}

	// --- deps (optional string) ---
	if (raw.deps !== undefined && !isNonEmptyString(raw.deps)) {
		errors.push({ path: "deps", message: "deps must be a non-empty string" });
	}

	// --- dependencies / testDependencies (optional constraint maps) ---
	if (raw.dependencies !== undefined) {
		validateConstraintMap(raw.dependencies, "dependencies", errors);
	}
	if (raw.testDependencies !== undefined) {
		validateConstraintMap(raw.testDependencies, "testDependencies", errors);
	}

	// --- native / natives (optional structured native build blocks) ---
	const pkgNameForNative = typeof raw.name === "string" ? raw.name : undefined;
	if (raw.native !== undefined) {
		validateNative(raw.native, pkgNameForNative, errors);
	}
	if (raw.natives !== undefined) {
		if (!Array.isArray(raw.natives)) {
			errors.push({ path: "natives", message: "natives must be an array" });
		} else {
			const seen = new Set<string>();
			raw.natives.forEach((entry, i) => {
				validateNative(entry, pkgNameForNative, errors, {
					path: `natives[${i}]`,
					requireName: true,
				});
				// Reject duplicate native names within the same package up front
				// (they would clobber each other in the shared nativeDir).
				if (isPlainObject(entry) && typeof entry.name === "string") {
					if (seen.has(entry.name)) {
						errors.push({
							path: `natives[${i}].name`,
							message: `duplicate native name '${entry.name}' in this package`,
						});
					}
					seen.add(entry.name);
				}
			});
		}
	}

	// --- security (optional BUILD-ONLY policy block) ---
	if (raw.security !== undefined) {
		validateSecurity(raw.security, errors);
	}

	// --- typec (optional constraint) ---
	if (raw.typec !== undefined && !isSemverConstraint(raw.typec)) {
		errors.push({
			path: "typec",
			message: "typec must be a valid semver constraint",
		});
	}

	// --- registry (optional http(s) URL) ---
	if (raw.registry !== undefined && !isHttpUrl(raw.registry)) {
		errors.push({
			path: "registry",
			message: "registry must be a valid http(s) URL",
		});
	}

	// --- metadata (all optional; validate only when present) ---
	if (raw.description !== undefined && !isNonEmptyString(raw.description)) {
		errors.push({
			path: "description",
			message: "description must be a non-empty string",
		});
	}
	if (raw.author !== undefined && !isNonEmptyString(raw.author)) {
		errors.push({ path: "author", message: "author must be a non-empty string" });
	}
	if (raw.license !== undefined && !isNonEmptyString(raw.license)) {
		errors.push({
			path: "license",
			message: "license must be a non-empty string",
		});
	}
	if (raw.homepage !== undefined && !isHttpUrl(raw.homepage)) {
		errors.push({
			path: "homepage",
			message: "homepage must be a valid http(s) URL",
		});
	}
	if (raw.bugs !== undefined && !isHttpUrl(raw.bugs)) {
		errors.push({ path: "bugs", message: "bugs must be a valid http(s) URL" });
	}
	if (raw.tags !== undefined) {
		if (
			!Array.isArray(raw.tags) ||
			!raw.tags.every((t) => typeof t === "string")
		) {
			errors.push({ path: "tags", message: "tags must be an array of strings" });
		}
	}
	if (raw.private !== undefined && typeof raw.private !== "boolean") {
		errors.push({ path: "private", message: "private must be a boolean" });
	}
	if (raw.llms !== undefined && raw.llms !== "auto") {
		errors.push({ path: "llms", message: 'llms must be "auto" (or omitted)' });
	}
	if (raw.exclude !== undefined) {
		if (
			!Array.isArray(raw.exclude) ||
			!raw.exclude.every((t) => typeof t === "string")
		) {
			errors.push({
				path: "exclude",
				message: "exclude must be an array of strings",
			});
		}
	}
	if (raw.csource !== undefined && !isNonEmptyString(raw.csource)) {
		errors.push({
			path: "csource",
			message: "csource must be a non-empty string",
		});
	}

	// --- repository: bare string (warned) OR { type?, url, directory? } object ---
	if (raw.repository !== undefined) {
		if (typeof raw.repository === "string") {
			if (!isNonEmptyString(raw.repository)) {
				errors.push({
					path: "repository",
					message: "repository must be a non-empty string",
				});
			} else {
				// A bare string is accepted, but the registry resolves the source link
				// from `repository.url` — the string form won't populate it.
				warnings.push({
					path: "repository",
					message:
						'repository is a bare string; the registry resolves the source link from "repository.url" — prefer the object form { "url": "..." }',
				});
			}
		} else if (isPlainObject(raw.repository)) {
			const repo = raw.repository;
			if (!isHttpUrl(repo.url)) {
				errors.push({
					path: "repository.url",
					message: "repository.url must be a valid http(s) URL",
				});
			}
			if (repo.type !== undefined && typeof repo.type !== "string") {
				errors.push({
					path: "repository.type",
					message: "repository.type must be a string",
				});
			}
			if (repo.directory !== undefined && typeof repo.directory !== "string") {
				errors.push({
					path: "repository.directory",
					message: "repository.directory must be a string",
				});
			}
		} else {
			errors.push({
				path: "repository",
				message:
					'repository must be a string or an object { type?, url, directory? }',
			});
		}
	}

	const ok = errors.length === 0;
	return {
		ok,
		errors,
		warnings,
		value: ok ? (raw as unknown as TypeCModuleConfig) : undefined,
	};
}

function validateNative(
	raw: unknown,
	pkgName: string | undefined,
	errors: ValidationError[],
	opts: { path?: string; requireName?: boolean } = {},
): void {
	const path = opts.path ?? "native";
	if (!isPlainObject(raw)) {
		errors.push({ path, message: `${path} must be an object` });
		return;
	}

	// name: OPTIONAL for a single `native` (defaults to slug(package name) via
	// resolveNativeName); REQUIRED for each `natives[]` entry (the slug default is
	// shared, so several modules would collide). When provided, must be
	// filename-safe AND begin with the scope-derived prefix — de-confliction in
	// the shared plugin dir (scopes are globally unique, so this guarantees no two
	// packages produce the same native library name).
	if (raw.name === undefined) {
		if (opts.requireName) {
			errors.push({
				path: `${path}.name`,
				message: `${path}.name is required (each natives[] entry must name its module)`,
			});
		}
	} else if (!isNonEmptyString(raw.name) || !FILENAME_SAFE_RE.test(raw.name)) {
		errors.push({
			path: `${path}.name`,
			message: `${path}.name must be filename-safe (^[A-Za-z_][A-Za-z0-9_]*$)`,
		});
	} else if (pkgName !== undefined && isScopedName(pkgName)) {
		const prefix = slugifyPackageName(pkgName.split("/")[0]) + "_";
		if (!raw.name.startsWith(prefix)) {
			errors.push({
				path: `${path}.name`,
				message: `${path}.name must begin with the scope-derived prefix '${prefix}'`,
			});
		}
	}

	// csource: non-empty string.
	if (!isNonEmptyString(raw.csource)) {
		errors.push({
			path: "native.csource",
			message: "native.csource must be a non-empty string",
		});
	}

	// build: enum. NOTE: "command" was removed per security policy (it would run
	// an arbitrary user-supplied shell command). builtin/make/cmake only.
	const builds: TypeCNativeConfig["build"][] = ["builtin", "make", "cmake"];
	if (!builds.includes(raw.build as TypeCNativeConfig["build"])) {
		errors.push({
			path: "native.build",
			message: "native.build must be one of: builtin, make, cmake",
		});
	}

	// artifact: OPTIONAL override for the expected build-output filename. When
	// present, must be a non-empty, filename-safe-ish string (no path separators
	// or traversal) so backends can never be tricked into copying from outside
	// the build tree.
	if (raw.artifact !== undefined) {
		if (
			!isNonEmptyString(raw.artifact) ||
			!ARTIFACT_NAME_RE.test(raw.artifact) ||
			raw.artifact === "." ||
			raw.artifact === ".."
		) {
			errors.push({
				path: "native.artifact",
				message:
					"native.artifact must be a filename-safe string (^[A-Za-z0-9_.-]+$, no path separators)",
			});
		}
	}
}

/**
 * Validate the optional BUILD-ONLY `security` block. Everything is optional and
 * shape-checked only:
 *   - `security`               must be an object;
 *   - `security.build`         (if present) must be an object;
 *   - `security.build.network` (if present) must be a boolean.
 * Absence anywhere means the default-deny posture (network=false). Runtime
 * capabilities are OUT OF SCOPE and are not modeled here.
 */
function validateSecurity(raw: unknown, errors: ValidationError[]): void {
	if (!isPlainObject(raw)) {
		errors.push({ path: "security", message: "security must be an object" });
		return;
	}

	if (raw.build !== undefined) {
		if (!isPlainObject(raw.build)) {
			errors.push({
				path: "security.build",
				message: "security.build must be an object",
			});
			return;
		}
		if (
			raw.build.network !== undefined &&
			typeof raw.build.network !== "boolean"
		) {
			errors.push({
				path: "security.build.network",
				message: "security.build.network must be a boolean",
			});
		}
	}
}

/**
 * Resolve the effective native library name for a manifest: the explicit
 * `native.name` when set, otherwise the slug of the package name. Returns
 * undefined for packages with no native block. This is where the
 * "native.name defaults to slug(name)" rule is applied (validators stay pure).
 */
export function resolveNativeName(
	config: TypeCModuleConfig,
): string | undefined {
	if (!config.native) return undefined;
	return config.native.name ?? slugifyPackageName(config.name);
}

/**
 * All native modules a package builds: the singular `native` (if present) plus
 * every `natives[]` entry, each paired with its resolved library name. The
 * single `native` defaults its name to slug(package name); `natives[]` entries
 * carry their own (validation requires it). This is the canonical iteration
 * surface for the installer/builder and the collision check.
 */
export function resolveNativeModules(
	config: TypeCModuleConfig,
): Array<{ name: string; native: TypeCNativeConfig }> {
	const out: Array<{ name: string; native: TypeCNativeConfig }> = [];
	if (config.native) {
		out.push({
			name: config.native.name ?? slugifyPackageName(config.name),
			native: config.native,
		});
	}
	for (const n of config.natives ?? []) {
		out.push({ name: n.name ?? slugifyPackageName(config.name), native: n });
	}
	return out;
}

// === module.lock ===

export function validateLockfile(raw: unknown): ValidationResult<TypeCLockfile> {
	const errors: ValidationError[] = [];

	if (!isPlainObject(raw)) {
		return {
			ok: false,
			errors: [{ path: "", message: "module.lock must be an object" }],
		};
	}

	// --- lockfileVersion === 1 ---
	if (raw.lockfileVersion !== 1) {
		errors.push({
			path: "lockfileVersion",
			message: "lockfileVersion must be 1",
		});
	}

	// --- root ---
	if (!isPlainObject(raw.root)) {
		errors.push({ path: "root", message: "root is required" });
	} else {
		if (!isScopedName(raw.root.name)) {
			errors.push({
				path: "root.name",
				message: "root.name must be a scoped name (scope/pkg)",
			});
		}
		if (!isSemver(raw.root.version)) {
			errors.push({
				path: "root.version",
				message: "root.version must be strict semver",
			});
		}
	}

	// --- nativeDir ---
	if (!isNonEmptyString(raw.nativeDir)) {
		errors.push({
			path: "nativeDir",
			message: "nativeDir must be a non-empty string",
		});
	}

	// --- packages ---
	if (!isPlainObject(raw.packages)) {
		errors.push({ path: "packages", message: "packages is required" });
	} else {
		for (const [key, entry] of Object.entries(raw.packages)) {
			validateLockfilePackage(key, entry, errors);
		}
	}

	const ok = errors.length === 0;
	return {
		ok,
		errors,
		value: ok ? (raw as unknown as TypeCLockfile) : undefined,
	};
}

/** Split a `name@version` lock key into its parts (last '@' separates version). */
function splitLockKey(key: string): { name: string; version: string } | undefined {
	const at = key.lastIndexOf("@");
	if (at <= 0 || at === key.length - 1) return undefined;
	return { name: key.slice(0, at), version: key.slice(at + 1) };
}

function validateLockfilePackage(
	key: string,
	raw: unknown,
	errors: ValidationError[],
): void {
	const base = `packages.${key}`;

	// Key parses into scoped name + semver.
	const parsed = splitLockKey(key);
	if (!parsed || !isScopedName(parsed.name) || !isSemver(parsed.version)) {
		errors.push({
			path: base,
			message: `package key '${key}' must be 'scoped-name@semver'`,
		});
	}

	if (!isPlainObject(raw)) {
		errors.push({ path: base, message: `${base} must be an object` });
		return;
	}

	// version: present, semver, and matches the key version.
	if (!isSemver(raw.version)) {
		errors.push({ path: `${base}.version`, message: "version must be strict semver" });
	} else if (parsed && raw.version !== parsed.version) {
		errors.push({
			path: `${base}.version`,
			message: `version '${raw.version}' does not match key version '${parsed.version}'`,
		});
	}

	// resolved: non-empty.
	if (!isNonEmptyString(raw.resolved)) {
		errors.push({ path: `${base}.resolved`, message: "resolved must be a non-empty string" });
	}

	// integrity: SRI sha256.
	if (typeof raw.integrity !== "string" || !INTEGRITY_RE.test(raw.integrity)) {
		errors.push({
			path: `${base}.integrity`,
			message: "integrity must match ^sha256-[A-Za-z0-9+/=]+$",
		});
	}

	// dependencies: optional constraint map.
	if (raw.dependencies !== undefined) {
		validateConstraintMap(raw.dependencies, `${base}.dependencies`, errors);
	}

	// source: non-empty.
	if (!isNonEmptyString(raw.source)) {
		errors.push({ path: `${base}.source`, message: "source must be a non-empty string" });
	}

	// native: optional { name } filename-safe.
	if (raw.native !== undefined) {
		if (!isPlainObject(raw.native)) {
			errors.push({ path: `${base}.native`, message: "native must be an object" });
		} else if (!isNonEmptyString(raw.native.name)) {
			errors.push({
				path: `${base}.native.name`,
				message: "native.name must be a non-empty string",
			});
		} else if (!FILENAME_SAFE_RE.test(raw.native.name)) {
			errors.push({
				path: `${base}.native.name`,
				message: "native.name must be filename-safe (^[A-Za-z_][A-Za-z0-9_]*$)",
			});
		}
	}
}
