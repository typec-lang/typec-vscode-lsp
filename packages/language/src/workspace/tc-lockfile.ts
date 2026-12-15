/**
 * The resolved lockfile (`module.lock`) for a Type-C project.
 *
 * Produced by the package manager after dependency resolution. It pins every
 * transitive dependency to an exact version + integrity-checked tarball so that
 * installs are reproducible. The VM is handed a single `nativeDir` (one `-L`)
 * into which the PM has built every native dependency.
 */

/** A package's identity: scoped name + exact semver. */
export type TypeCLockfileRoot = {
	/** scoped, registry-unique name (e.g. "acme/myapp") */
	name: string;
	/** exact resolved semver (e.g. "0.1.0") */
	version: string;
};

/**
 * Native marker on a locked package. Present ONLY if the package has a native
 * build; the PM uses it to know which built artifact name to expect in
 * `nativeDir`.
 */
export type TypeCLockfileNative = {
	/** filename-safe native artifact name */
	name: string;
};

/** A single resolved package entry, keyed in `packages` by `name@version`. */
export type TypeCLockfilePackage = {
	/** exact resolved version; must equal the version in the entry key */
	version: string;
	/** S3 key / URL of the exact source tarball */
	resolved: string;
	/** Subresource Integrity (SRI) of that exact tarball */
	integrity: string;
	/** resolved dependency edges: name -> semver constraint */
	dependencies?: Record<string, string>;
	/** local install path */
	source: string;
	/** present ONLY if the package has a native build */
	native?: TypeCLockfileNative;
};

export type TypeCLockfile = {
	/** lockfile schema version; currently always 1 */
	lockfileVersion: 1;
	/** identity of the project this lockfile belongs to */
	root: TypeCLockfileRoot;
	/** single folder the PM fills with all built natives (passed to VM as one -L) */
	nativeDir: string;
	/** resolved package set, keyed by `name@version` */
	packages: Record<string, TypeCLockfilePackage>;
};
