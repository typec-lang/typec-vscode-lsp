/**
 * Type Equality Tests (Round D-9)
 *
 * Covers the primitive + composite paths of `src/typing/type-equality.ts`.
 * The full file is 495 lines covering struct/class/variant/etc. with
 * complex fixtures requiring TypeFactory; this test focuses on the
 * paths that can be exercised with minimal stubs:
 *
 *   - Reference equality (`a === b`)
 *   - Different-kind rejection
 *   - Primitive type equality (kind-only sufficient)
 *   - StringEnum value-set equality (set-based, order-independent)
 *   - Array recursive element equality
 *   - Nullable recursive base equality
 *   - Union / Tuple / Join unsupported (returns failure)
 *
 * These paths handle the bulk of "does X equal Y" checks in the
 * type system. Class/struct/variant/function paths get covered by
 * the integration suites (validating.test.ts and the tc-inline tests).
 */

import { describe, it, expect } from 'vitest';
import {
    areTypesEqual,
    type TypeCheckResult,
} from '../src/typing/type-equality.js';
import { TypeKind, type TypeDescription } from '../src/typing/type-c-types.js';

// === Helpers ===

function stub(kind: TypeKind, extra: object = {}): TypeDescription {
    return { kind, toString: () => kind.toString(), ...extra } as TypeDescription;
}

function arrayStub(elementType: TypeDescription): TypeDescription {
    return { kind: TypeKind.Array, elementType, toString: () => `${elementType.toString()}[]` } as TypeDescription;
}

function nullableStub(baseType: TypeDescription): TypeDescription {
    return { kind: TypeKind.Nullable, baseType, toString: () => `${baseType.toString()}?` } as TypeDescription;
}

function stringEnumStub(values: string[]): TypeDescription {
    return { kind: TypeKind.StringEnum, values, toString: () => `string-enum<${values.join('|')}>` } as TypeDescription;
}

// Identity resolveIfReference (no Reference resolution in these tests)
const resolve = (t: TypeDescription) => t;

function ok(r: TypeCheckResult): boolean { return r.success; }
function err(r: TypeCheckResult): string { return r.message ?? ''; }

// === Suite 1: Reference & cross-kind shortcuts ===

describe('areTypesEqual: reference equality and kind mismatch', () => {
    it('reference equality: same object instance returns success immediately', () => {
        // Locks-in the optimization: if a === b, no further analysis
        // needed. This is also defensive against pathological recursive
        // types that could otherwise infinite-loop.
        const a = stub(TypeKind.Int);
        const r = areTypesEqual(a, a, resolve);
        expect(ok(r)).toBe(true);
    });

    it('different kinds always fail (regardless of toString equivalence)', () => {
        const intT = stub(TypeKind.Int);
        const uintT = stub(TypeKind.Uint);
        const r = areTypesEqual(intT, uintT, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/expected.*'uint'.*got.*'int'/);
    });

    it("error message format: \"expected 'B', got 'A'\" (B is the second arg)", () => {
        // Locks-in the canonical error format. Validators emit these in
        // diagnostics; reordering "expected"/"got" silently confuses users.
        const a = stub(TypeKind.Int);
        const b = stub(TypeKind.Bool);
        const r = areTypesEqual(a, b, resolve);
        expect(err(r)).toBe(`expected 'bool', got 'int'`);
    });
});

// === Suite 2: Primitive type equality ===

describe('areTypesEqual: primitives (kind-only sufficient)', () => {
    const primitives = [
        TypeKind.Int, TypeKind.Uint, TypeKind.Byte,
        TypeKind.F32, TypeKind.F64,
        TypeKind.Bool, TypeKind.Void, TypeKind.String,
        TypeKind.StringLiteral, TypeKind.Null,
        TypeKind.Never, TypeKind.Any,
    ];

    it('every primitive is equal to itself when constructed twice (kind-only equality)', () => {
        // Lock-in: primitives don't carry payload data — constructing
        // two int types must produce equal types. A regression that
        // started checking object identity would silently break this.
        for (const k of primitives) {
            const r = areTypesEqual(stub(k), stub(k), resolve);
            expect(ok(r)).toBe(true);
        }
    });

    it('different primitives all pairwise unequal (12 × 12 - 12 = 132 inequality cases)', () => {
        for (const a of primitives) {
            for (const b of primitives) {
                if (a === b) continue;
                const r = areTypesEqual(stub(a), stub(b), resolve);
                expect(ok(r)).toBe(false);
            }
        }
    });
});

// === Suite 3: StringEnum value-set equality ===

describe('areTypesEqual: StringEnum (set-based, order-independent)', () => {
    it('same values, same order → equal', () => {
        const a = stringEnumStub(['red', 'green', 'blue']);
        const b = stringEnumStub(['red', 'green', 'blue']);
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('same values, different order → equal (order-independent)', () => {
        // Locks-in the structural-equality semantics: the validator should
        // not reject `{red, green}` vs `{green, red}` as different types.
        // A regression making this order-sensitive would cause spurious
        // type errors on perfectly-equivalent enum declarations.
        const a = stringEnumStub(['red', 'green', 'blue']);
        const b = stringEnumStub(['blue', 'red', 'green']);
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('different value count → unequal with count-mismatch message', () => {
        const a = stringEnumStub(['red', 'green']);
        const b = stringEnumStub(['red', 'green', 'blue']);
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/value count mismatch.*2 vs 3/);
    });

    it('same count but different values → unequal with missing-value message', () => {
        const a = stringEnumStub(['red', 'green']);
        const b = stringEnumStub(['red', 'blue']);
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/value.*not found in target/);
    });

    it('empty enum vs empty enum → equal', () => {
        expect(ok(areTypesEqual(stringEnumStub([]), stringEnumStub([]), resolve))).toBe(true);
    });
});

// === Suite 4: Array recursive equality ===

describe('areTypesEqual: Array (recursive on elementType)', () => {
    it('equal element type → equal array types', () => {
        const a = arrayStub(stub(TypeKind.Int));
        const b = arrayStub(stub(TypeKind.Int));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('different element type → unequal with descended error', () => {
        const a = arrayStub(stub(TypeKind.Int));
        const b = arrayStub(stub(TypeKind.Uint));
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/Array element types differ/);
    });

    it('nested array of array (int[][] vs int[][]) → equal (recursive descent)', () => {
        const a = arrayStub(arrayStub(stub(TypeKind.Int)));
        const b = arrayStub(arrayStub(stub(TypeKind.Int)));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('int[][] vs uint[][] → unequal at innermost type', () => {
        const a = arrayStub(arrayStub(stub(TypeKind.Int)));
        const b = arrayStub(arrayStub(stub(TypeKind.Uint)));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(false);
    });

    it('int[] vs int[][] → unequal at outer kind (Array vs Array but different depth)', () => {
        // Both are Array, so the kind check passes — but the inner element
        // types are Int vs Array which fail at the inner equality call.
        const a = arrayStub(stub(TypeKind.Int));
        const b = arrayStub(arrayStub(stub(TypeKind.Int)));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(false);
    });
});

// === Suite 5: Nullable recursive equality ===

describe('areTypesEqual: Nullable (recursive on baseType)', () => {
    it('int? equals int? → equal', () => {
        const a = nullableStub(stub(TypeKind.Int));
        const b = nullableStub(stub(TypeKind.Int));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('int? vs uint? → unequal with descended error', () => {
        const a = nullableStub(stub(TypeKind.Int));
        const b = nullableStub(stub(TypeKind.Uint));
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/Nullable base types differ/);
    });

    it('int? vs int → unequal at outer kind (Nullable vs Int)', () => {
        // Locks-in: Nullable<T> is NOT equal to T. The validator catches
        // attempts to assign a non-nullable to a nullable parameter without
        // an explicit null-check.
        const a = nullableStub(stub(TypeKind.Int));
        const b = stub(TypeKind.Int);
        expect(ok(areTypesEqual(a, b, resolve))).toBe(false);
    });

    it('nested nullable: (int?)? vs (int?)? → equal', () => {
        // Type-C technically allows but discourages double-nullable. The
        // equality check still works recursively.
        const a = nullableStub(nullableStub(stub(TypeKind.Int)));
        const b = nullableStub(nullableStub(stub(TypeKind.Int)));
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });
});

// === Suite 6: Union / Tuple / Join always-fail contract ===

describe('areTypesEqual: Union / Tuple / Join (always reject)', () => {
    it('Union types are never compared for equality (only used as generic constraints)', () => {
        // Locks-in: even when both sides are Union, areTypesEqual fails.
        // Unions in Type-C are not first-class types in the Curry sense —
        // they're constraints. A regression that allowed Union equality
        // would let user code define union-typed variables (currently
        // blocked at the validator).
        const a = stub(TypeKind.Union);
        const b = stub(TypeKind.Union);
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/cannot be compared for equality/);
    });

    it('Tuples ARE compared element-wise (required for e.g. coro() -> (T, bool) equality)', () => {
        // Same-arity, element-wise-equal tuples are equal.
        const a = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int), stub(TypeKind.Bool)] } as any;
        const b = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int), stub(TypeKind.Bool)] } as any;
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);

        // Element-type mismatch → unequal.
        const c = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int), stub(TypeKind.Bool)] } as any;
        const d = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int), stub(TypeKind.Int)] } as any;
        expect(ok(areTypesEqual(c, d, resolve))).toBe(false);

        // Arity mismatch → unequal.
        const e = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int)] } as any;
        const f = { kind: TypeKind.Tuple, elementTypes: [stub(TypeKind.Int), stub(TypeKind.Bool)] } as any;
        const r = areTypesEqual(e, f, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/length mismatch/);
    });

    it('Join types are never compared for equality (resolved before this point)', () => {
        const a = stub(TypeKind.Join);
        const b = stub(TypeKind.Join);
        expect(ok(areTypesEqual(a, b, resolve))).toBe(false);
    });
});

// === Suite 7: Opaque (nominal) ===

describe('areTypesEqual: Opaque (nominal — same AST node only)', () => {
    it('opaque with same node ref → equal', () => {
        const node = {} as object;
        const a = stub(TypeKind.Opaque, { node });
        const b = stub(TypeKind.Opaque, { node });
        expect(ok(areTypesEqual(a, b, resolve))).toBe(true);
    });

    it('opaque with different nodes → unequal', () => {
        const a = stub(TypeKind.Opaque, { node: {} });
        const b = stub(TypeKind.Opaque, { node: {} });
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
        expect(err(r)).toMatch(/Opaque types differ/);
    });

    it('opaque with no node on either side → unequal (defensive: no nominal anchor)', () => {
        const a = stub(TypeKind.Opaque);
        const b = stub(TypeKind.Opaque);
        const r = areTypesEqual(a, b, resolve);
        expect(ok(r)).toBe(false);
    });
});
