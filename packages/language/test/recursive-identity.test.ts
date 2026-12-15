/**
 * Recursive structural identity (spec 3.2): fully substituted states, finite symbolic
 * proofs for growing templates, and rejection of every unfinished comparison.
 * The fixtures under tc-inline/recursive-identity hold the accept/reject matrix; this
 * file checks what fixtures cannot: messages, query order and the standalone relation.
 */
import { describe, expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';
import { areTypesEqual, MAX_IDENTITY_DEPTH } from '../src/typing/type-equality.js';
import { SUBSTITUTION_LIMIT_CAUSE, TypeKind, type TypeDescription } from '../src/typing/type-c-types.js';

const setup = setupLanguageServices();
const templates = `
type GrowingA<T> = struct { value: T, next: GrowingA<T[]>? }
type GrowingB<T> = struct { value: T, next: GrowingB<T[]>? }
type Different<T> = struct { value: T, next: Different<string>? }
type DriftA<T> = struct { v: int, next: DriftA<T[]>? }
type DriftB<T> = struct { v: int, next: DriftB<T?>? }
type TwoA<K, V> = struct { k: K, v: V, next: TwoA<K[], V?>? }
type TwoB<K, V> = struct { k: K, v: V, next: TwoB<K[], V?>? }
type TwoC<K, V> = struct { k: K, v: V, next: TwoC<K?, V[]>? }
`;

async function errors(body: string) {
    const document = await setup.parseAndValidate(templates + body);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    expect(document.parseResult.parserErrors).toEqual([]);
    return document.diagnostics?.filter(d => d.severity === 1) ?? [];
}

describe('recursive identity outcomes', () => {
    test('matching growing templates are identical in both query orders', async () => {
        expect(await errors(`
            fn ab(*x: GrowingA<int>[]) -> GrowingB<int>[] = x
            fn ba(*x: GrowingB<int>[]) -> GrowingA<int>[] = x
        `)).toEqual([]);
    });

    test('independent generic pairs are related in one comparison', async () => {
        expect(await errors('fn two(*x: TwoA<int, string>[]) -> TwoB<int, string>[] = x')).toEqual([]);
        const swapped = await errors('fn two(x: TwoA<int, string>[]) -> TwoC<int, string>[] = x');
        expect(swapped.map(d => d.code)).toEqual(['TCE041']);
    });

    test('differing recursive arguments are a proven difference, in both query orders', async () => {
        for (const body of [
            'fn f(x: Different<int>[]) -> GrowingA<int>[] = x',
            'fn f(x: GrowingA<int>[]) -> Different<int>[] = x',
        ]) {
            const found = await errors(body);
            expect(found.map(d => d.code)).toEqual(['TCE041']);
            expect(found[0].message).not.toContain('could not be completed');
        }
    });

    test('an unfinished comparison is rejected and says so', async () => {
        const found = await errors('fn f(x: DriftA<int>) -> DriftB<int> = x');
        expect(found.map(d => d.code)).toEqual(['TCE041']);
        expect(found[0].message).toContain('could not be completed');
    });
});

describe('standalone identity relation', () => {
    const stub = (kind: TypeKind, extra: object = {}): TypeDescription =>
        ({ kind, toString: () => kind.toString(), ...extra }) as TypeDescription;

    test('a type whose substitution ran out of depth is never identical', () => {
        const limit = stub(TypeKind.Error, { message: 'depth', cause: SUBSTITUTION_LIMIT_CAUSE });
        const twin = stub(TypeKind.Error, { message: 'depth', cause: SUBSTITUTION_LIMIT_CAUSE });
        const result = areTypesEqual(limit, twin, t => t);
        expect(result.success).toBe(false);
        expect(result.incomplete).toBe(true);
    });

    test('a growing chain without a symbolic proof is rejected, never assumed', () => {
        // GrowA<T> expands to GrowA<T[]>[], GrowB likewise: every state is new, and with
        // no symbolic proof available the comparison must end in rejection.
        const arrayOf = (t: TypeDescription): TypeDescription =>
            ({ kind: TypeKind.Array, elementType: t, toString: () => `${t}[]` }) as TypeDescription;
        const ref = (name: string, decl: object, arg: TypeDescription): TypeDescription =>
            ({ kind: TypeKind.Reference, declaration: decl, genericArgs: [arg], toString: () => `${name}<${arg}>` }) as unknown as TypeDescription;
        const declA = { name: 'GrowA' };
        const declB = { name: 'GrowB' };
        let expansions = 0;
        const resolve = (t: TypeDescription): TypeDescription => {
            const r = t as unknown as { declaration: { name: string }; genericArgs: TypeDescription[] };
            expansions++;
            return arrayOf(ref(r.declaration.name, r.declaration, arrayOf(r.genericArgs[0])));
        };
        const result = areTypesEqual(ref('GrowA', declA, stub(TypeKind.Int)), ref('GrowB', declB, stub(TypeKind.Int)), resolve);
        expect(result.success).toBe(false);
        expect(result.incomplete).toBe(true);
        expect(result.message).toContain('could not be completed');
        expect(expansions).toBeLessThanOrEqual(2 * MAX_IDENTITY_DEPTH);
    });
});
