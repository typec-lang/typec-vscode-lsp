import { describe, expect, test } from 'vitest';
import { inferredEnumBacking } from '../src/validations/literal-validations.js';
import { TypeKind } from '../src/typing/type-c-types.js';

/** The backing type an enum without `as …` takes (3.1.13). */
describe('inferred enum backing type', () => {
    test.each([
        { values: [0n, 1n, 2n], kind: TypeKind.Byte },
        { values: [10n, 11n, 255n], kind: TypeKind.Byte },
        { values: [0n, 256n], kind: TypeKind.Uint },
        { values: [18446744073709551615n], kind: TypeKind.Uint },
        { values: [-1n, 0n, 1n], kind: TypeKind.Int },
        { values: [-1n, 300n], kind: TypeKind.Int },
        { values: [-9223372036854775808n, 9223372036854775807n], kind: TypeKind.Int },
    ])('$values -> $kind', ({ values, kind }) => {
        expect(inferredEnumBacking(values)).toBe(kind);
    });

    test.each([
        { values: [-1n, 9223372036854775808n] },
        { values: [18446744073709551616n] },
        { values: [-9223372036854775809n] },
    ])('$values has no backing type', ({ values }) => {
        expect(inferredEnumBacking(values)).toBeUndefined();
    });
});
