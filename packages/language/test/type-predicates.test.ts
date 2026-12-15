/**
 * Type Predicates Tests (Round D-7)
 *
 * Covers the 30+ pure type-discriminator predicates in
 * `src/typing/type-c-types.ts` (e.g. `isIntegerType`, `isFunctionType`,
 * etc.) plus `getMinArity` / `getMaxArity`. These guards drive type
 * inference and validation throughout the language pkg — wrong
 * dispatch here means wrong type errors (false-positive or
 * false-negative), wrong codegen, or silent acceptance of invalid
 * code.
 *
 * The predicates are pure functions that only read `type.kind`, so
 * we can construct minimal `TypeDescription` stubs without the
 * TypeFactory. The TypeKind enum's string values are also locked in
 * so a refactor can't silently rename them (the bytecode emitter
 * compares some kind values via string matching).
 */

import { describe, it, expect } from 'vitest';
import {
    TypeKind,
    isIntegerType,
    isFloatType,
    isNumericType,
    isPrimitiveType,
    isArrayType,
    isNullableType,
    isUnionType,
    isJoinType,
    isTupleType,
    isStructType,
    isVariantType,
    isMetaVariantType,
    isVariantConstructorType,
    isMetaVariantConstructorType,
    isEnumType,
    isMetaEnumType,
    isStringEnumType,
    isOpaqueType,
    isInterfaceType,
    isClassType,
    isMetaClassType,
    isImplementationType,
    isSelfType,
    isFunctionType,
    isCoroutineType,
    isReturnType,
    isReferenceType,
    isGenericType,
    isPrototypeType,
    isNamespaceType,
    isFFIType,
    isErrorType,
    getMinArity,
    getMaxArity,
    type TypeDescription,
    type FunctionParameterType,
} from '../src/typing/type-c-types.js';

// === Helpers ===

function stub(kind: TypeKind): TypeDescription {
    return {
        kind,
        toString: () => kind.toString(),
    };
}

// === Suite 1: TypeKind enum — string-value contract ===

describe('TypeKind: enum values lock-in', () => {
    // The TypeKind enum's string values are referenced by various
    // language-pkg consumers (validators emit them in error messages;
    // the compiler may compare them in serialization). Locking-in the
    // string forms prevents a "consistency" refactor that silently
    // breaks downstream reads.
    it('primitive kinds use lowercase canonical names', () => {
        expect(TypeKind.Int).toBe('int');
        expect(TypeKind.Uint).toBe('uint');
        expect(TypeKind.Byte).toBe('byte');
        expect(TypeKind.F32).toBe('f32');
        expect(TypeKind.F64).toBe('f64');
        expect(TypeKind.Bool).toBe('bool');
        expect(TypeKind.Void).toBe('void');
        expect(TypeKind.String).toBe('string');
        expect(TypeKind.Null).toBe('null');
    });

    it('composite kinds: array, nullable, union, join, tuple', () => {
        expect(TypeKind.Array).toBe('array');
        expect(TypeKind.Nullable).toBe('nullable');
        expect(TypeKind.Union).toBe('union');
        expect(TypeKind.Join).toBe('join');
        expect(TypeKind.Tuple).toBe('tuple');
    });

    it('structural kinds: struct/variant/enum + their meta- variants', () => {
        expect(TypeKind.Struct).toBe('struct');
        expect(TypeKind.Variant).toBe('variant');
        expect(TypeKind.MetaVariant).toBe('meta-variant');
        expect(TypeKind.VariantConstructor).toBe('variant-constructor');
        expect(TypeKind.MetaVariantConstructor).toBe('meta-variant-constructor');
        expect(TypeKind.Enum).toBe('enum');
        expect(TypeKind.MetaEnum).toBe('meta-enum');
        expect(TypeKind.StringEnum).toBe('string-enum');
    });

    it('OO kinds: class/metaclass/interface/impl/self', () => {
        expect(TypeKind.Class).toBe('class');
        expect(TypeKind.MetaClass).toBe('meta-class');
        expect(TypeKind.Interface).toBe('interface');
        expect(TypeKind.Implementation).toBe('impl');
        expect(TypeKind.Self).toBe('self');
    });

    it('functional kinds: function/coroutine/return-type/type-guard', () => {
        expect(TypeKind.Function).toBe('function');
        expect(TypeKind.Coroutine).toBe('coroutine');
        expect(TypeKind.ReturnType).toBe('return-type');
        expect(TypeKind.TypeGuard).toBe('type-guard');
    });

    it('concurrency kinds: process/channel/sender/receiver', () => {
        // Locks-in the channel-family quartet. The IR-level
        // PointerKind has the same names + handles them specially in
        // `isPointer` (Round D-3).
        expect(TypeKind.Process).toBe('process');
        expect(TypeKind.Channel).toBe('channel');
        expect(TypeKind.Sender).toBe('sender');
        expect(TypeKind.Receiver).toBe('receiver');
    });

    it('meta kinds: error/never/any/unset', () => {
        expect(TypeKind.Error).toBe('error');
        expect(TypeKind.Never).toBe('never');
        expect(TypeKind.Any).toBe('any');
        expect(TypeKind.Unset).toBe('unset');
    });
});

// === Suite 2: Numeric predicates ===

describe('type predicates: numeric family', () => {
    it('isIntegerType: true for int/uint/byte (the three integer kinds)', () => {
        expect(isIntegerType(stub(TypeKind.Int))).toBe(true);
        expect(isIntegerType(stub(TypeKind.Uint))).toBe(true);
        expect(isIntegerType(stub(TypeKind.Byte))).toBe(true);
    });

    it('isIntegerType: false for floats and non-numeric kinds', () => {
        expect(isIntegerType(stub(TypeKind.F32))).toBe(false);
        expect(isIntegerType(stub(TypeKind.F64))).toBe(false);
        expect(isIntegerType(stub(TypeKind.Bool))).toBe(false);
        expect(isIntegerType(stub(TypeKind.String))).toBe(false);
        expect(isIntegerType(stub(TypeKind.Class))).toBe(false);
    });

    it('isFloatType: true ONLY for f32/f64', () => {
        expect(isFloatType(stub(TypeKind.F32))).toBe(true);
        expect(isFloatType(stub(TypeKind.F64))).toBe(true);
    });

    it('isFloatType: false for integer types (no auto-coercion semantics)', () => {
        // Locks-in the "float means f32 or f64, NOT int" contract. Codegen
        // dispatch (FADD vs ADD) depends on this — wrong here = wrong opcode.
        expect(isFloatType(stub(TypeKind.Int))).toBe(false);
        expect(isFloatType(stub(TypeKind.Uint))).toBe(false);
        expect(isFloatType(stub(TypeKind.Byte))).toBe(false);
    });

    it('isNumericType: union of integer + float (NOT bool)', () => {
        expect(isNumericType(stub(TypeKind.Int))).toBe(true);
        expect(isNumericType(stub(TypeKind.Uint))).toBe(true);
        expect(isNumericType(stub(TypeKind.Byte))).toBe(true);
        expect(isNumericType(stub(TypeKind.F32))).toBe(true);
        expect(isNumericType(stub(TypeKind.F64))).toBe(true);
        expect(isNumericType(stub(TypeKind.Bool))).toBe(false);
        expect(isNumericType(stub(TypeKind.String))).toBe(false);
    });

    it('isPrimitiveType: covers int/float/bool/void/string/null', () => {
        const primitives = [
            TypeKind.Int, TypeKind.Uint, TypeKind.Byte,
            TypeKind.F32, TypeKind.F64,
            TypeKind.Bool, TypeKind.Void, TypeKind.String, TypeKind.Null,
        ];
        for (const k of primitives) {
            expect(isPrimitiveType(stub(k))).toBe(true);
        }
    });

    it('isPrimitiveType: false for composite/structural/OO kinds', () => {
        const nonPrimitives = [
            TypeKind.Array, TypeKind.Nullable, TypeKind.Union,
            TypeKind.Tuple, TypeKind.Struct, TypeKind.Class,
            TypeKind.Function, TypeKind.Generic,
        ];
        for (const k of nonPrimitives) {
            expect(isPrimitiveType(stub(k))).toBe(false);
        }
    });
});

// === Suite 3: Composite predicates ===

describe('type predicates: composite types', () => {
    it('isArrayType / isNullableType / isUnionType / isJoinType / isTupleType', () => {
        expect(isArrayType(stub(TypeKind.Array))).toBe(true);
        expect(isArrayType(stub(TypeKind.Tuple))).toBe(false);

        expect(isNullableType(stub(TypeKind.Nullable))).toBe(true);
        expect(isNullableType(stub(TypeKind.Union))).toBe(false);

        expect(isUnionType(stub(TypeKind.Union))).toBe(true);
        expect(isUnionType(stub(TypeKind.Join))).toBe(false);

        expect(isJoinType(stub(TypeKind.Join))).toBe(true);
        expect(isJoinType(stub(TypeKind.Union))).toBe(false);

        expect(isTupleType(stub(TypeKind.Tuple))).toBe(true);
        expect(isTupleType(stub(TypeKind.Array))).toBe(false);
    });
});

// === Suite 4: Structural predicates ===

describe('type predicates: structural types', () => {
    it('isStructType', () => {
        expect(isStructType(stub(TypeKind.Struct))).toBe(true);
        expect(isStructType(stub(TypeKind.Class))).toBe(false);
    });

    it('Variant family: Variant vs MetaVariant vs VariantConstructor vs MetaVariantConstructor', () => {
        // Each is distinct from the others — locking-in the family doesn't
        // collapse during a "simplify" refactor.
        expect(isVariantType(stub(TypeKind.Variant))).toBe(true);
        expect(isVariantType(stub(TypeKind.MetaVariant))).toBe(false);
        expect(isMetaVariantType(stub(TypeKind.MetaVariant))).toBe(true);
        expect(isVariantConstructorType(stub(TypeKind.VariantConstructor))).toBe(true);
        expect(isMetaVariantConstructorType(stub(TypeKind.MetaVariantConstructor))).toBe(true);
    });

    it('Enum family: Enum vs MetaEnum vs StringEnum', () => {
        expect(isEnumType(stub(TypeKind.Enum))).toBe(true);
        expect(isEnumType(stub(TypeKind.MetaEnum))).toBe(false);
        expect(isMetaEnumType(stub(TypeKind.MetaEnum))).toBe(true);
        expect(isStringEnumType(stub(TypeKind.StringEnum))).toBe(true);
    });

    it('isOpaqueType', () => {
        expect(isOpaqueType(stub(TypeKind.Opaque))).toBe(true);
        expect(isOpaqueType(stub(TypeKind.Class))).toBe(false);
    });
});

// === Suite 5: OO predicates ===

describe('type predicates: object-oriented types', () => {
    it('Class vs MetaClass — distinct kinds', () => {
        // Locks-in the meta- distinction. MetaClass refers to the class
        // *type itself* (e.g. `MyClass` as a value); Class refers to an
        // *instance type*. Conflating them silently breaks reflection.
        expect(isClassType(stub(TypeKind.Class))).toBe(true);
        expect(isClassType(stub(TypeKind.MetaClass))).toBe(false);
        expect(isMetaClassType(stub(TypeKind.MetaClass))).toBe(true);
        expect(isMetaClassType(stub(TypeKind.Class))).toBe(false);
    });

    it('isInterfaceType / isImplementationType / isSelfType', () => {
        expect(isInterfaceType(stub(TypeKind.Interface))).toBe(true);
        expect(isInterfaceType(stub(TypeKind.Implementation))).toBe(false);

        expect(isImplementationType(stub(TypeKind.Implementation))).toBe(true);
        expect(isImplementationType(stub(TypeKind.Class))).toBe(false);

        expect(isSelfType(stub(TypeKind.Self))).toBe(true);
        expect(isSelfType(stub(TypeKind.Class))).toBe(false);
    });
});

// === Suite 6: Function & flow predicates ===

describe('type predicates: function / coroutine / return / generic', () => {
    it('isFunctionType vs isCoroutineType — distinct kinds', () => {
        // Function and Coroutine are NOT the same kind. Conflating would
        // silently break suspension-aware codegen.
        expect(isFunctionType(stub(TypeKind.Function))).toBe(true);
        expect(isFunctionType(stub(TypeKind.Coroutine))).toBe(false);
        expect(isCoroutineType(stub(TypeKind.Coroutine))).toBe(true);
        expect(isCoroutineType(stub(TypeKind.Function))).toBe(false);
    });

    it('isReturnType / isReferenceType / isGenericType', () => {
        expect(isReturnType(stub(TypeKind.ReturnType))).toBe(true);
        expect(isReferenceType(stub(TypeKind.Reference))).toBe(true);
        expect(isGenericType(stub(TypeKind.Generic))).toBe(true);
    });

    it('isPrototypeType / isNamespaceType / isFFIType / isErrorType', () => {
        expect(isPrototypeType(stub(TypeKind.Prototype))).toBe(true);
        expect(isNamespaceType(stub(TypeKind.Namespace))).toBe(true);
        expect(isFFIType(stub(TypeKind.FFI))).toBe(true);
        expect(isErrorType(stub(TypeKind.Error))).toBe(true);
    });
});

// === Suite 7: Arity helpers ===

describe('arity helpers: getMinArity / getMaxArity', () => {
    function param(name: string, hasDefault: boolean): FunctionParameterType {
        return {
            name,
            type: stub(TypeKind.Int),
            isMut: false,
            hasDefault,
        };
    }

    it('empty parameter list → 0/0', () => {
        expect(getMinArity([])).toBe(0);
        expect(getMaxArity([])).toBe(0);
    });

    it('all-required → min == max == count', () => {
        const params = [param('a', false), param('b', false), param('c', false)];
        expect(getMinArity(params)).toBe(3);
        expect(getMaxArity(params)).toBe(3);
    });

    it('all-optional → min=0, max=count', () => {
        const params = [param('a', true), param('b', true), param('c', true)];
        expect(getMinArity(params)).toBe(0);
        expect(getMaxArity(params)).toBe(3);
    });

    it('mixed required/optional → min counts required, max counts all', () => {
        // Locks-in the arity contract used by call-site validation:
        // a function `fn f(a, b, c=1, d=2)` accepts 2..4 arguments.
        // Bug shape: if getMinArity counted optionals too, 0-arg calls
        // would silently get too-many-args errors.
        const params = [
            param('a', false),
            param('b', false),
            param('c', true),
            param('d', true),
        ];
        expect(getMinArity(params)).toBe(2);
        expect(getMaxArity(params)).toBe(4);
    });

    it('getMaxArity is order-independent (uses params.length)', () => {
        const a = [param('a', true), param('b', false)];
        const b = [param('b', false), param('a', true)];
        expect(getMaxArity(a)).toBe(getMaxArity(b));
    });
});

// === Suite 8: Cross-predicate exclusivity ===

describe('predicate cross-exclusivity', () => {
    it('any single TypeKind matches at most ONE major-family predicate', () => {
        // Catches a refactor that accidentally relaxes a predicate.
        // For each kind, count how many of these structural predicates
        // match. The relevant "shape" predicates are pairwise-disjoint:
        // a kind cannot be both `array` and `tuple`, etc.
        const families: ((t: TypeDescription) => boolean)[] = [
            isArrayType, isNullableType, isUnionType, isJoinType, isTupleType,
            isStructType, isVariantType, isEnumType, isStringEnumType,
            isClassType, isInterfaceType, isImplementationType, isSelfType,
            isFunctionType, isCoroutineType, isOpaqueType, isReferenceType,
            isGenericType, isPrototypeType, isNamespaceType, isFFIType,
        ];
        for (const k of Object.values(TypeKind)) {
            const t = stub(k);
            const matches = families.filter(p => p(t)).length;
            // Each kind matches AT MOST ONE major-family predicate
            // (some kinds match 0, e.g. Int matches none of the families
            // above — covered by isIntegerType separately).
            expect(matches).toBeLessThanOrEqual(1);
        }
    });
});
