/**
 * The structured `native` block describing a package's OWN native build
 * (local C SOURCE). Present only for packages that ship native code; pure
 * Type-C packages omit it entirely.
 */
export type TypeCNativeConfig = {
	/** filename-safe native artifact name; OPTIONAL — defaults to slug(package name). Set only to override. */
	name?: string;
	/** folder of .c SOURCE (inputs only) */
	csource: string;
	/**
	 * How the native sources are built. The `"command"` backend was REMOVED per
	 * security policy (it would run an arbitrary user-supplied shell command).
	 * `"builtin"` is the safe default (fixed clang/cc recipe, no user script);
	 * `"cmake"`/`"make"` run a build SCRIPT and are gated behind
	 * `--allow-build-scripts`.
	 */
	build: "builtin" | "make" | "cmake";
	/**
	 * OPTIONAL override for the expected build-output filename a non-`builtin`
	 * backend produces inside its build tree (e.g. a multi-config generator that
	 * emits something other than `lib<name><ext>`). When unset, backends look
	 * for `lib<resolveNativeName><ext>`. The artifact is ALWAYS copied to the
	 * canonical `lib<resolveNativeName><ext>` final name regardless.
	 */
	artifact?: string;
};

/**
 * BUILD-ONLY security policy: what a package's NATIVE BUILD is permitted to do.
 * This block DECLARES the build's needs; the 3b sandbox ENFORCES it (a build that
 * needs a capability it did not declare is denied, so under-declaring breaks the
 * package); and the dangerous capability (network) additionally requires explicit
 * consumer CONSENT via `--allow-build-network`.
 *
 * Runtime capabilities are intentionally OUT OF SCOPE — this governs the build
 * step ONLY.
 */
export type TypeCSecurityConfig = {
	/** Capabilities the native BUILD step is permitted to use. */
	build?: {
		/**
		 * Whether the build needs NETWORK access (e.g. a cmake project that fetches
		 * sources). Defaults to false when absent: the sandbox denies network and a
		 * build that tries to reach the network fails. Declaring `true` only PERMITS
		 * the sandbox to allow network — the consumer must still consent at install
		 * time with `--allow-build-network`.
		 */
		network?: boolean;
	};
};

export type TypeCModuleConfig = {
	// Required
	name: string;
	version: string;
	/** folder holding the package's own `.tc` SOURCE files */
	source: string;
	/**
	 * @deprecated Legacy. Library-vs-runnable is inferred from the code and the
	 * entry point is auto-detected as the single top-level `fn main`. Optional and
	 * ignored; a future version will reject it. Manifests should omit it.
	 */
	compiler?: {
		target?: "library" | "runnable";
		entry?: string;
	};

	/**
	 * OPTIONAL folder holding the package's `.tc` TEST files. When present,
	 * files under this folder are treated as a separate "test" source root:
	 * they may import the package's own `source` modules AND any package listed
	 * in {@link testDependencies}, whereas `source` files may use only
	 * {@link dependencies}. Tests are NOT published. Omit for packages with no
	 * tests.
	 */
	test?: string;

	// Dependencies & FFI
	/** where resolved deps install (default "deps") */
	deps?: string;
	/** name -> semver constraint */
	dependencies?: Record<string, string>;
	/**
	 * TEST-only dependencies; name -> semver constraint. Installed alongside the
	 * regular {@link dependencies} into the same `deps` folder, but only visible
	 * to files under the {@link test} folder. A `source` file that imports one of
	 * these is a diagnostic — it would break consumers, who do NOT receive test
	 * dependencies when they install this package.
	 */
	testDependencies?: Record<string, string>;

	/**
	 * The package's own native build (local C SOURCE). Omit for pure-Type-C
	 * packages. For a package that ships SEVERAL native modules, use
	 * {@link natives} instead (or in addition).
	 */
	native?: TypeCNativeConfig;

	/**
	 * MULTIPLE native modules for one package (e.g. an app with several FFI
	 * plugins). Each entry is built independently into the shared nativeDir,
	 * exactly like {@link native}. Each entry MUST set its own `name` (the
	 * single-native slug default is ambiguous across several modules). A package
	 * may use `native`, `natives`, or both; all are built.
	 */
	natives?: TypeCNativeConfig[];

	/**
	 * BUILD-ONLY security policy. Optional; when absent, the build gets NO network
	 * (the default-deny posture). See {@link TypeCSecurityConfig}.
	 */
	security?: TypeCSecurityConfig;

	// Build
	exclude?: string[];
	/** OPTIONAL required-compiler-version constraint */
	typec?: string;
	/** OPTIONAL package registry; default official; override for private */
	registry?: string;

	// Metadata
	description?: string;
	author?: string;
	license?: string;
	/**
	 * Source repository. Either a bare URL string (accepted, but the registry
	 * can't resolve the source link from it — emits a validation warning) or the
	 * preferred object form `{ type?, url, directory? }` where `url` is the
	 * http(s) repository URL the hub links to.
	 */
	repository?: string | { type?: string; url: string; directory?: string };
	homepage?: string;
	bugs?: string;
	tags?: string[];
	private?: boolean;
	/**
	 * When `"auto"`, `typec publish` assembles an `llms.txt` (README + docs,
	 * AI-consumable) and ships it with the package. Omit to opt out.
	 */
	llms?: "auto";

	/**
	 * @deprecated Bare top-level C source folder. Superseded by the
	 * structured `native` block (`native.csource`). Kept as an optional
	 * alias so existing manifests/consumers continue to work.
	 */
	csource?: string;
}
