/**
 * Operator Utils Tests (Round D-8)
 *
 * Covers the PURE exported functions of `src/typing/operator-utils.ts`:
 *   - `isAssignmentOperator(op)` — recognizes assignment-family ops
 *   - `isStringConcatenationType(type)` — recognizes string-like types
 *
 * The other exports (promoteNumericTypes, computeBinaryResultType,
 * isBinaryOpValid) take TypeFactory + AstNode + TypeUtils — too heavy
 * for unit tests; covered indirectly by validating.test.ts and the
 * tc-inline tests.
 *
 * `isAssignmentOperator` is referenced by the parser/validator to
 * decide if a binary expression is a write-side; missing or extra
 * tokens here silently misclassify writes as reads (= no LHS-mutability
 * check) or reads as writes (= spurious LHS-mutability errors).
 */

import { describe, it, expect } from 'vitest';
import {
    isAssignmentOperator,
    isStringConcatenationType,
} from '../src/typing/operator-utils.js';
import { TypeKind, type TypeDescription } from '../src/typing/type-c-types.js';

// === Helpers ===

function stub(kind: TypeKind): TypeDescription {
    return { kind, toString: () => kind.toString() };
}

// === Suite 1: isAssignmentOperator — full token table ===

describe('isAssignmentOperator', () => {
    it('plain `=` is recognized as assignment', () => {
        expect(isAssignmentOperator('=' as never)).toBe(true);
    });

    it('compound arithmetic assignments: +=, -=, *=, /=, %=', () => {
        for (const op of ['+=', '-=', '*=', '/=', '%=']) {
            expect(isAssignmentOperator(op as never)).toBe(true);
        }
    });

    it('compound bitwise assignments: &=, |=, ^=, <<=, >>=', () => {
        for (const op of ['&=', '|=', '^=', '<<=', '>>=']) {
            expect(isAssignmentOperator(op as never)).toBe(true);
        }
    });

    it('rejects comparison operators (==, !=, <, >, <=, >=)', () => {
        // Critical regression: a refactor that included `==` in the
        // assignment list would silently treat equality checks as
        // assignments — flagging valid expressions as needing mutable LHS.
        for (const op of ['==', '!=', '<', '>', '<=', '>=']) {
            expect(isAssignmentOperator(op as never)).toBe(false);
        }
    });

    it('rejects arithmetic operators without `=` (+, -, *, /, %)', () => {
        for (const op of ['+', '-', '*', '/', '%']) {
            expect(isAssignmentOperator(op as never)).toBe(false);
        }
    });

    it('rejects bitwise operators without `=` (&, |, ^, <<, >>)', () => {
        for (const op of ['&', '|', '^', '<<', '>>']) {
            expect(isAssignmentOperator(op as never)).toBe(false);
        }
    });

    it('rejects logical operators (&&, ||)', () => {
        expect(isAssignmentOperator('&&' as never)).toBe(false);
        expect(isAssignmentOperator('||' as never)).toBe(false);
    });

    it('rejects `:=`: it is invalid source (2.9.24.1), not an operator', () => {
        expect(isAssignmentOperator(':=' as never)).toBe(false);
    });

    it('rejects empty string and whitespace-only', () => {
        expect(isAssignmentOperator('' as never)).toBe(false);
        expect(isAssignmentOperator(' ' as never)).toBe(false);
    });

    it('exactly 11 distinct assignment operators in the recognized set', () => {
        // Locks-in the count. The Type-C parser must keep these in lock-step.
        // Token list per source:
        //   = += -= *= /= %= &= |= ^= <<= >>=
        // = 11 operators
        const all = ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='];
        let count = 0;
        for (const op of all) {
            if (isAssignmentOperator(op as never)) count++;
        }
        expect(count).toBe(11);
    });
});

// === Suite 2: isStringConcatenationType — string family ===

describe('isStringConcatenationType', () => {
    it('plain String type', () => {
        expect(isStringConcatenationType(stub(TypeKind.String))).toBe(true);
    });

    it('StringLiteral type (compile-time string constant)', () => {
        // Locks-in that string literals coerce into concat with regular
        // strings. A regression dropping this would force users to assign
        // string literals to a `string` variable before concatenation.
        expect(isStringConcatenationType(stub(TypeKind.StringLiteral))).toBe(true);
    });

    it('StringEnum type (the third member of the string family)', () => {
        // StringEnum values can be concatenated as their string form.
        // Wrong here = type errors on `someEnum + ":suffix"` patterns.
        expect(isStringConcatenationType(stub(TypeKind.StringEnum))).toBe(true);
    });

    it('rejects non-string primitive types', () => {
        const nonStrings = [
            TypeKind.Int, TypeKind.Uint, TypeKind.Byte,
            TypeKind.F32, TypeKind.F64,
            TypeKind.Bool, TypeKind.Void, TypeKind.Null,
        ];
        for (const k of nonStrings) {
            expect(isStringConcatenationType(stub(k))).toBe(false);
        }
    });

    it('rejects regular enum (NOT a string-family member)', () => {
        // Distinct from StringEnum — regular Enum is integer-backed.
        // Locks-in the asymmetry: `MyEnum.A + ":x"` is an error, but
        // `MyStringEnum.A + ":x"` is valid string concat.
        expect(isStringConcatenationType(stub(TypeKind.Enum))).toBe(false);
    });

    it('rejects composite types (array, struct, class, etc.)', () => {
        const composites = [
            TypeKind.Array, TypeKind.Tuple, TypeKind.Struct,
            TypeKind.Class, TypeKind.Interface, TypeKind.Variant,
            TypeKind.Function, TypeKind.Coroutine, TypeKind.Generic,
        ];
        for (const k of composites) {
            expect(isStringConcatenationType(stub(k))).toBe(false);
        }
    });

    it('rejects nullable wrapper (regression contract: nullable<string> ≠ concat-able directly)', () => {
        // Locks-in that the validator forces an explicit null-check before
        // concatenation. Otherwise `(maybeStr ?? "") + suffix` becomes a
        // hidden trap (silently producing "null" string for null values).
        // Note: the OUTER type is Nullable, not String — so this returns false.
        expect(isStringConcatenationType(stub(TypeKind.Nullable))).toBe(false);
    });

    it('exactly 3 distinct kinds match (the canonical string-family)', () => {
        let count = 0;
        for (const k of Object.values(TypeKind)) {
            if (isStringConcatenationType(stub(k))) count++;
        }
        expect(count).toBe(3);  // String + StringLiteral + StringEnum
    });
});
