/**
 * Type-C Validating — semantic-check spec contracts
 *
 * Round C-2 of the language test push (Bug O closure). Pre-Round-C this
 * was a single `test.todo` skeleton.
 *
 * Test shape:
 *   - Positive spec — valid program produces 0 ERROR-severity diagnostics
 *   - Negative spec — invalid program produces ≥1 ERROR diagnostic of
 *     the expected category (type mismatch, undefined ref, arity, etc.)
 *
 * `parseAndValidate(src)` runs both parser AND validation. We filter
 * diagnostics for severity 1 (LSP "Error") to ignore Hint/Warn/Info.
 *
 * Categories:
 *   - Primitive type ops (numeric/string/bool dispatch)
 *   - Variable & scope (decl, init, redecl, undef)
 *   - Functions (arity, arg type, return type, signature compat)
 *   - Arrays (uniformity, indexing)
 *   - Nullables (?, null assignment, widening)
 *   - Structs (field access, undefined field, field type)
 *   - Cast / coercion (explicit casts, signedness)
 *   - Diagnostic shape invariants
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

// === Suite 1: Primitive type ops ===

describe('Validating — primitive type ops', () => {
    test('uint+uint is valid', async () => {
        const { errors } = await validate(`fn main() { let x: uint = 1u + 2u }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('int default literal arithmetic', async () => {
        // Bare integer literals default to `int`; locks in this convention
        const { errors } = await validate(`fn main() { let x: int = 1 + 2 }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('string concatenation type check', async () => {
        const { errors } = await validate(`fn main() { let s: string = "a" + "b" }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('bool comparison yields bool', async () => {
        const { errors } = await validate(`fn main() { let b: bool = 1 < 2 }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('assigning string to uint variable is an error', async () => {
        const { errors } = await validate(`fn main() { let x: uint = "hello" }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('assigning uint to bool variable is an error', async () => {
        const { errors } = await validate(`fn main() { let x: bool = 42 }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 2: Variables & scope ===

describe('Validating — variables and scope', () => {
    test('let declaration with matching init type', async () => {
        const { errors } = await validate(`fn main() { let x: uint = 5 }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('using undefined variable is an error', async () => {
        const { errors } = await validate(`fn main() { let y = undefined_var + 1 }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('shadowing variable in inner block is allowed', async () => {
        const { errors } = await validate(`fn main() {
            let x: uint = 1
            if true { let x: string = "shadow" }
        }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('redeclaring variable in same scope is an error', async () => {
        const { errors } = await validate(`fn main() {
            let x: uint = 1
            let x: uint = 2
        }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 3: Functions ===

describe('Validating — functions', () => {
    test('correct arity and types', async () => {
        const { errors } = await validate(`
            fn add(a: uint, b: uint) -> uint { return a + b }
            fn main() { let r: uint = add(1, 2) }
        `);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('arity mismatch is an error (too few)', async () => {
        const { errors } = await validate(`
            fn add(a: uint, b: uint) -> uint { return a + b }
            fn main() { let r: uint = add(1) }
        `);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('arity mismatch is an error (too many)', async () => {
        const { errors } = await validate(`
            fn add(a: uint, b: uint) -> uint { return a + b }
            fn main() { let r: uint = add(1, 2, 3) }
        `);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('argument type mismatch is an error', async () => {
        const { errors } = await validate(`
            fn add(a: uint, b: uint) -> uint { return a + b }
            fn main() { let r: uint = add("a", "b") }
        `);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('return type mismatch is an error', async () => {
        const { errors } = await validate(`
            fn add(a: uint, b: uint) -> uint { return "wrong" }
        `);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('calling undefined function is an error', async () => {
        const { errors } = await validate(`fn main() { let r = totallyMissing(1, 2) }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 4: Arrays ===

describe('Validating — arrays', () => {
    test('uniform-typed array is valid', async () => {
        const { errors } = await validate(`fn main() { let a: uint[] = [1, 2, 3] }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('array element-type mismatch is an error', async () => {
        const { errors } = await validate(`fn main() { let a: uint[] = ["a", "b"] }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('indexing returns element type', async () => {
        const { errors } = await validate(`fn main() {
            let a: uint[] = [1, 2, 3]
            let x: uint = a[0]
        }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });
});

// === Suite 5: Nullables ===

describe('Validating — nullables', () => {
    test('null assigned to nullable type is valid', async () => {
        const { errors } = await validate(`fn main() { let x: string? = null }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('null assigned to non-nullable type is an error', async () => {
        const { errors } = await validate(`fn main() { let x: string = null }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('non-null value to nullable variable is valid (widening)', async () => {
        const { errors } = await validate(`fn main() { let x: string? = "hi" }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });
});

// === Suite 6: Structs ===

describe('Validating — structs', () => {
    test('struct field access', async () => {
        const { errors } = await validate(`fn main() {
            let p = {x: 1u, y: 2u}
            let v: uint = p.x
        }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('access to undefined struct field is an error', async () => {
        const { errors } = await validate(`fn main() {
            let p = {x: 1u, y: 2u}
            let v = p.z
        }`);
        expect(errors.length).toBeGreaterThan(0);
    });

    test('struct field type mismatch on read is an error', async () => {
        const { errors } = await validate(`fn main() {
            let p = {x: 1u, y: 2u}
            let v: string = p.x
        }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 7: Cast / coercion ===

describe('Validating — cast and coercion', () => {
    test('explicit cast uint→int', async () => {
        const { errors } = await validate(`fn main() { let x: int = (1u as int) }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('explicit cast uint→f64', async () => {
        const { errors } = await validate(`fn main() { let x: f64 = (1u as f64) }`);
        expect(errors, describeDiagnostics(errors)).toHaveLength(0);
    });

    test('uint and int do NOT auto-coerce in arithmetic', async () => {
        // signedness mismatch in arithmetic: requires explicit cast
        const { errors } = await validate(`fn main() {
            let a: uint = 1
            let b: int = -1
            let c: uint = a + b
        }`);
        expect(errors.length).toBeGreaterThan(0);
    });
});

// === Suite 8: Diagnostic shape ===

describe('Validating — diagnostic shape', () => {
    test('every error diagnostic has a non-empty message', async () => {
        const { errors } = await validate(`fn main() { let x: uint = "no" }`);
        for (const e of errors) {
            expect(typeof e.message).toBe('string');
            expect(e.message.length).toBeGreaterThan(0);
        }
    });

    test('error diagnostics are localized (have a range)', async () => {
        const { errors } = await validate(`fn main() { let x: uint = "no" }`);
        expect(errors.length).toBeGreaterThan(0);
        for (const e of errors) {
            expect(e.range).toBeDefined();
            expect(e.range.start).toBeDefined();
            expect(e.range.end).toBeDefined();
        }
    });
});

// === Suite 9: Resilience to malformed AST (Bug D closure) ===

describe('Validating — resilience to parse-broken AST', () => {
    // Bug D: a malformed match-case body (e.g., a tuple-pattern arm that
    // fails to parse a `=>`) leaves the case body undefined. The validator
    // used to crash with `Cannot read properties of undefined (reading
    // '$type')` because inferExpression dereferenced node.$type without a
    // null guard. Surfaced during select-multi-sender-race authoring
    // around `.await()` returning a tuple.

    test('match with tuple-pattern arm does not crash validator', async () => {
        const { doc, errors } = await validate(`
            fn worker() -> uint = 42
            fn main() -> uint {
                let p = spawn worker()
                let result = match p.await() {
                    (v, _) => v,
                }
                return result
            }
        `);
        // The program is malformed — we expect parser errors. The test
        // is that validation completes without throwing, surfacing
        // diagnostics rather than a TypeError.
        expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
        // No diagnostic message should contain the crash signature.
        for (const e of errors) {
            expect(e.message).not.toMatch(/Cannot read properties of undefined/);
            expect(e.message).not.toMatch(/\bnode\.\$type\b/);
        }
    });

    test('match with empty case body does not crash validator', async () => {
        const { doc, errors } = await validate(`
            fn main() -> uint {
                let x: uint = 1
                let result = match x {
                    1 => ,
                    _ => 0,
                }
                return result
            }
        `);
        // Parser fails; validator must surface diagnostics without throwing.
        expect(doc.parseResult.parserErrors.length).toBeGreaterThan(0);
        for (const e of errors) {
            expect(e.message).not.toMatch(/Cannot read properties of undefined/);
        }
    });
});

// === Suite 10: Resilience to self-referential let (Bug U closure) ===

describe('Validating — resilience to self-referential let', () => {
    // Bug U: a self-referential `let` without a type annotation crashes
    // the validator with `RangeError: Maximum call stack size exceeded`
    // because type inference recurses unboundedly: getType(varDecl) →
    // getType(initializer) → getType(varDecl-via-self-reference) → ...
    // The variable-usage validator correctly diagnoses "used before
    // declared" but only when type inference completes — so for the
    // annotated case it fires cleanly, but for the un-annotated case
    // inference crashes first.
    //
    // Surfaced 2026-04-30 during the audit closure of the Bug-D-era
    // .await() parked observation, after Phase B classification reduced
    // the failure mode from match-tuple-pattern-specific to the broader
    // self-referential-let class. See stories/bnt-v2-2/story.md for the
    // full audit trail.

    test('let v = v does not crash validator', async () => {
        const { doc, errors } = await validate(`
            fn main() -> uint {
                let v = v
                return v
            }
        `);
        // The program is well-formed syntax but semantically invalid
        // (variable used before declared). Validator must surface this
        // as a clean diagnostic, not a stack overflow.
        const allMessages = [
            ...errors.map(e => e.message),
            ...doc.parseResult.parserErrors.map(p => p.message),
        ].join('\n');
        expect(allMessages, `unexpected stack-overflow diagnostic in:\n${allMessages}`)
            .not.toMatch(/Maximum call stack size exceeded/);
        expect(allMessages).not.toMatch(/RangeError/);
        // Diagnostics must be non-empty (the source is invalid)
        expect(doc.parseResult.parserErrors.length + errors.length).toBeGreaterThan(0);
    });

    test('let v = v + 1 does not crash validator', async () => {
        const { errors } = await validate(`
            fn main() -> uint {
                let v = v + 1
                return v
            }
        `);
        for (const e of errors) {
            expect(e.message).not.toMatch(/Maximum call stack size exceeded/);
            expect(e.message).not.toMatch(/RangeError/);
        }
    });

    test('let v = match 1 { 1 => v, _ => 0 } does not crash validator', async () => {
        const { errors } = await validate(`
            fn main() -> uint {
                let v = match 1 {
                    1 => v,
                    _ => 0,
                }
                return v
            }
        `);
        for (const e of errors) {
            expect(e.message).not.toMatch(/Maximum call stack size exceeded/);
            expect(e.message).not.toMatch(/RangeError/);
        }
    });

    test('annotated self-ref let surfaces clean diagnostic (positive control)', async () => {
        const { errors } = await validate(`
            fn main() -> uint {
                let v: uint = v + 1
                return v
            }
        `);
        // Annotated case bypasses the inference cycle and the
        // variable-usage validator fires cleanly. Should produce a
        // "used before declared" style diagnostic, not crash.
        for (const e of errors) {
            expect(e.message).not.toMatch(/Maximum call stack size exceeded/);
        }
        // The diagnostic should mention 'declared' or 'used before'
        const hasUseBeforeDecl = errors.some(e => /used before|declared/i.test(e.message));
        expect(hasUseBeforeDecl, `expected use-before-declared diagnostic, got:\n${errors.map(e => '  ' + e.message).join('\n')}`).toBe(true);
    });

    test('non-self-referential let typechecks correctly (negative control)', async () => {
        const { errors } = await validate(`
            fn main() -> uint {
                let v = 1u
                let w = v + 1u
                return w
            }
        `);
        // Negative control: cycle detection must not over-trigger on
        // ordinary let bindings.
        expect(errors, errors.map(e => '  ' + e.message).join('\n')).toHaveLength(0);
    });

    test('mutual recursion let a = b; let b = a does not crash validator', async () => {
        const { doc, errors } = await validate(`
            fn main() -> uint {
                let a = b
                let b = a
                return a
            }
        `);
        // Mutual self-reference cycle via different shape:
        //   getType(a) → infer a's initializer (b) → getType(b) →
        //   infer b's initializer (a) → getType(a) → cycle
        // Cycle detection must catch this even though the cycle goes
        // through TWO different nodes alternating, not one node alone.
        const allMessages = [
            ...errors.map(e => e.message),
            ...doc.parseResult.parserErrors.map(p => p.message),
        ].join('\n');
        expect(allMessages).not.toMatch(/Maximum call stack size exceeded/);
        expect(allMessages).not.toMatch(/RangeError/);
    });
});
