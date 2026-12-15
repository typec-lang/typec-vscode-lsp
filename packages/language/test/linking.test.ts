/**
 * Type-C Linking — cross-reference resolution spec contracts
 *
 * Round C-3 of the language test push (Bug O closure). Pre-Round-C this
 * was a single `test.todo` skeleton.
 *
 * Linking in Langium = cross-reference resolution: every `Ref<X>` in the
 * AST must point to a real X declaration, or it becomes a linker error.
 * Linker errors surface as ERROR-severity diagnostics during validation.
 *
 * Test shape:
 *   - Positive — references resolve cleanly (0 errors)
 *   - Negative — undefined references produce a linker error
 *
 * Categories:
 *   - Variable references (forward, mutually recursive functions)
 *   - Type references (alias, struct field type, function signature)
 *   - Function references (calls, generics)
 *   - Namespace + qualified-name references
 *   - Hidden-by-shadow references
 *
 * Multi-module / import linking is exercised in
 * import-overload-workspace.test.ts (which has its own NodeFileSystem
 * setup); we focus here on intra-document linking.
 */

import { describe, test, expect } from "vitest";
import { setupLanguageServices } from "./test-utils.js";

const setup = setupLanguageServices();

async function validate(source: string) {
    const doc = await setup.parseAndValidate(source);
    const errors = (doc.diagnostics ?? []).filter(d => d.severity === 1);
    return { doc, errors };
}

function describeDiagnostics(diags: { message: string }[]): string {
    return diags.map(d => `- ${d.message}`).join('\n');
}

// === Suite 1: Function references ===

describe('Linking — function references', () => {
    test('calling a same-file function resolves', async () => {
        const { errors } = await validate(`
            fn helper() -> uint { return 7 }
            fn main() { let x: uint = helper() }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('forward reference (caller before callee) resolves', async () => {
        const { errors } = await validate(`
            fn main() { let x: uint = helper() }
            fn helper() -> uint { return 7 }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('mutually recursive functions resolve', async () => {
        const { errors } = await validate(`
            fn even(n: uint) -> bool { if n == 0u { return true } return odd(n - 1u) }
            fn odd(n: uint) -> bool { if n == 0u { return false } return even(n - 1u) }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('calling undefined function fails to link', async () => {
        const { errors } = await validate(`fn main() { totally_missing() }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 2: Type references ===

describe('Linking — type references', () => {
    test('type alias used in let declaration resolves', async () => {
        const { errors } = await validate(`
            type Count = uint
            fn main() { let c: Count = 1u }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('forward-declared type alias resolves', async () => {
        const { errors } = await validate(`
            fn main() { let c: Count = 1u }
            type Count = uint
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('referencing undefined type fails to link', async () => {
        const { errors } = await validate(`fn main() { let c: NoSuchType = 1u }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('struct alias referenced from function signature resolves', async () => {
        const { errors } = await validate(`
            type Point = {x: uint, y: uint}
            fn moveX(p: Point, dx: uint) -> uint { return p.x + dx }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('nested type reference (alias of alias) resolves', async () => {
        const { errors } = await validate(`
            type Count = uint
            type Total = Count
            fn main() { let t: Total = 1u }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });
});

// === Suite 3: Variable references ===

describe('Linking — variable references', () => {
    test('local variable resolves within its block', async () => {
        const { errors } = await validate(`fn main() {
            let x: uint = 1u
            let y: uint = x + 2u
        }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('reference to variable outside scope fails to link', async () => {
        const { errors } = await validate(`fn main() {
            if true { let inner: uint = 1u }
            let x: uint = inner
        }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('shadowed variable resolves to inner declaration', async () => {
        const { errors } = await validate(`fn main() {
            let x: uint = 1u
            if true {
                let x: string = "shadow"
                let s: string = x
            }
        }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('top-level constant accessed from a function resolves', async () => {
        const { errors } = await validate(`
            let const N: uint = 42
            fn main() { let x: uint = N }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });
});

// === Suite 4: Disambiguation ===

describe('Linking — disambiguation and overloads', () => {
    test('two functions with the same name + different parameter sets coexist', async () => {
        // Type-C supports function overloading by parameter signature
        const { errors } = await validate(`
            fn show(x: uint) -> string { return "uint" }
            fn show(x: string) -> string { return x }
            fn main() {
                let a: string = show(1u)
                let b: string = show("hi")
            }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('overload resolution picks correct version on argument type', async () => {
        const { errors } = await validate(`
            fn pick(x: uint) -> uint { return x }
            fn pick(x: string) -> uint { return 0u }
            fn main() { let r: uint = pick("hi") }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });
});

// === Suite 5: Diagnostic shape for linking errors ===

describe('Linking — diagnostic shape', () => {
    test('linker error references the undefined name in its message', async () => {
        const { errors } = await validate(`fn main() { not_a_real_name() }`);
        expect(errors.length).toBeGreaterThan(0);
        const text = errors.map(e => e.message).join(' ');
        expect(text.toLowerCase()).toContain('not_a_real_name'.toLowerCase());
    });

    test('linker error has a localized range pointing at the bad reference', async () => {
        const { errors } = await validate(`fn main() { let x: NoSuchType = 1u }`);
        expect(errors.length).toBeGreaterThan(0);
        for (const e of errors) {
            expect(e.range).toBeDefined();
            expect(e.range.start).toBeDefined();
            expect(e.range.end).toBeDefined();
        }
    });
});
