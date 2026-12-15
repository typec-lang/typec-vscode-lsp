/**
 * Type Narrowing — excludeType Tests (Round D-10)
 *
 * Covers the pure `excludeType` function from `src/typing/narrowing.ts`.
 * The other narrowing exports (blockDefinitelyTerminates, allPathsReturn,
 * checkMatchExhaustiveness) walk Langium AST nodes and are tested via
 * the validating.test.ts E2E suite.
 *
 * `excludeType(original, excluded, factory)` answers: "after a narrowing
 * check has eliminated `excluded` from possible types of a value, what's
 * the new type?". Used by the type-narrowing pass after `if x != null`,
 * `match`, etc.
 *
 * Current implementation is conservative — only the single rule "T?
 * minus null → T" produces a tighter type. Other cases fall back to
 * the original. Locking-in this behavior so a future expansion to
 * full type-equality narrowing has a regression contract.
 *
 * Note: the `typeFactory` parameter is reserved for future expansion
 * (e.g. constructing fresh union types after exclusion); it is not
 * currently invoked. Tests pass an empty stub.
 */

import { describe, it, expect } from 'vitest';
import { excludeType } from '../src/typing/narrowing.js';
import { TypeKind, type TypeDescription } from '../src/typing/type-c-types.js';
import type { TypeCTypeFactory } from '../src/typing/type-factory.js';

// === Helpers ===

function stub(kind: TypeKind, extra: object = {}): TypeDescription {
    return { kind, toString: () => kind.toString(), ...extra } as TypeDescription;
}

function nullableStub(baseType: TypeDescription): TypeDescription {
    return {
        kind: TypeKind.Nullable,
        baseType,
        toString: () => `${baseType.toString()}?`,
    } as TypeDescription;
}

// Empty factory stub — `excludeType` does not currently call it.
const factoryStub = {} as TypeCTypeFactory;

// === Suite 1: T? minus null → T (the load-bearing rule) ===

describe('excludeType: T? minus null narrows to T', () => {
    it('int? minus null → int (canonical case for `if x != null` narrowing)', () => {
        const intT = stub(TypeKind.Int);
        const nullT = stub(TypeKind.Null);
        const result = excludeType(nullableStub(intT), nullT, factoryStub);
        expect(result).toBe(intT);  // returns the actual baseType reference
    });

    it('uint? minus null → uint', () => {
        const uintT = stub(TypeKind.Uint);
        const result = excludeType(nullableStub(uintT), stub(TypeKind.Null), factoryStub);
        expect(result.kind).toBe(TypeKind.Uint);
    });

    it('class? minus null → class (heap-pointer narrowing)', () => {
        const classT = stub(TypeKind.Class);
        const result = excludeType(nullableStub(classT), stub(TypeKind.Null), factoryStub);
        expect(result.kind).toBe(TypeKind.Class);
    });

    it('string? minus null → string', () => {
        const strT = stub(TypeKind.String);
        const result = excludeType(nullableStub(strT), stub(TypeKind.Null), factoryStub);
        expect(result.kind).toBe(TypeKind.String);
    });

    it('returns the EXACT baseType reference (no copy/clone)', () => {
        // Locks-in: narrowing must not allocate a fresh type — downstream
        // code may compare types by reference (e.g. for caching). A
        // regression that wraps in a new object would break those caches.
        const intT = stub(TypeKind.Int);
        const result = excludeType(nullableStub(intT), stub(TypeKind.Null), factoryStub);
        expect(result).toBe(intT);
    });
});

// === Suite 2: T? minus T (non-null) — currently conservative ===

describe('excludeType: T? minus T (non-null) — conservative fallback', () => {
    it('int? minus int → int? (currently conservative — see source comment)', () => {
        // Per the source: "If the excluded type matches the base type, narrow
        // to null. This is conservative — we'd need full type equality check.
        // For now, just return original (conservative)."
        // Locks-in the conservative behavior. When narrowing improves to
        // do full equality, this test SHOULD start failing — that's a
        // signal to update the test, not a regression.
        const original = nullableStub(stub(TypeKind.Int));
        const result = excludeType(original, stub(TypeKind.Int), factoryStub);
        expect(result).toBe(original);  // same reference, conservative
    });

    it('class? minus class → class? (conservative — would need nominal eq)', () => {
        const original = nullableStub(stub(TypeKind.Class));
        const result = excludeType(original, stub(TypeKind.Class), factoryStub);
        expect(result).toBe(original);
    });
});

// === Suite 3: Non-nullable original — pass-through ===

describe('excludeType: non-nullable original returns unchanged', () => {
    it('int minus null → int (excluding null from non-nullable is a no-op)', () => {
        // The validator should never call this case (an `int` can't BE null
        // so the narrowing is moot), but the function must defensively handle
        // it without throwing or mutating. Locks-in defensive contract.
        const intT = stub(TypeKind.Int);
        const result = excludeType(intT, stub(TypeKind.Null), factoryStub);
        expect(result).toBe(intT);
    });

    it('class minus class → class (no narrowing possible from a single concrete type)', () => {
        const classT = stub(TypeKind.Class);
        const result = excludeType(classT, classT, factoryStub);
        expect(result).toBe(classT);
    });

    it('void minus int → void (cross-kind exclusion is a no-op)', () => {
        const voidT = stub(TypeKind.Void);
        const result = excludeType(voidT, stub(TypeKind.Int), factoryStub);
        expect(result).toBe(voidT);
    });
});

// === Suite 4: Nullable-vs-Nullable exclusion — conservative ===

describe('excludeType: T? minus U? — conservative (returns T?)', () => {
    it('int? minus int? returns int? (no narrowing — both sides nullable)', () => {
        // The function only narrows on the very specific shape "T? minus
        // null". Anything else (incl. T? minus T?) falls through to the
        // conservative fallback.
        const original = nullableStub(stub(TypeKind.Int));
        const excluded = nullableStub(stub(TypeKind.Int));
        const result = excludeType(original, excluded, factoryStub);
        expect(result).toBe(original);
    });

    it('class? minus int? returns class? (cross-base nullable exclusion)', () => {
        const original = nullableStub(stub(TypeKind.Class));
        const excluded = nullableStub(stub(TypeKind.Int));
        const result = excludeType(original, excluded, factoryStub);
        expect(result).toBe(original);
    });
});

// === Suite 5: Edge cases ===

describe('excludeType: edge cases', () => {
    it('factoryStub is never invoked (function does not currently use it)', () => {
        // Defensive lock-in: if a refactor adds factory calls, this test
        // catches it (since our stub has no methods, any call would throw).
        // Wrap with a Proxy to throw on any access.
        const trap = new Proxy({}, {
            get: () => { throw new Error('factory was unexpectedly invoked'); },
        }) as TypeCTypeFactory;
        const intT = stub(TypeKind.Int);
        // Should not throw: the function never accesses the factory in any path.
        expect(() => excludeType(nullableStub(intT), stub(TypeKind.Null), trap)).not.toThrow();
        expect(() => excludeType(intT, stub(TypeKind.Int), trap)).not.toThrow();
    });

    it('nested nullable: (int?)? minus null → int? (single-level unwrap)', () => {
        // Locks-in: only ONE level of nullable is removed per call. Deep
        // unwrapping requires repeated narrowing.
        const inner = nullableStub(stub(TypeKind.Int));
        const outer = nullableStub(inner);
        const result = excludeType(outer, stub(TypeKind.Null), factoryStub);
        expect(result).toBe(inner);  // returns the inner T? (the baseType of outer)
    });
});
