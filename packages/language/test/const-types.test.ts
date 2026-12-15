import { describe, expect, test } from 'vitest';
import { AstUtils, type LangiumDocument } from 'langium';
import * as ast from '../src/generated/ast.js';
import { isArrayType, isConstType, isNullableType, isStructType, TypeKind, type TypeDescription } from '../src/typing/type-c-types.js';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();
const definitions = 'type Point = struct { x: int }\n';
async function validate(body: string) {
    const doc = await setup.parseAndValidate(definitions + body);
    await setup.services.shared.workspace.DocumentBuilder.build([doc], { validation: true });
    expect(doc.parseResult.parserErrors).toEqual([]);
    return doc;
}
function errors(doc: LangiumDocument) { return (doc.diagnostics ?? []).filter(d => d.severity === 1); }
function named(doc: LangiumDocument, name: string): TypeDescription {
    const decl = AstUtils.streamAllContents(doc.parseResult.value).find(n => ast.isTypeDeclaration(n) && n.name === name)!;
    return setup.services.TypeC.typing.TypeFactory.qualifierBase(setup.typeProvider.getType(decl));
}

describe('written const type syntax', () => {
    test('prefix binds before postfix and parentheses qualify the container', async () => {
        const doc = await validate('type Elements = const Point[]\ntype Whole = const (Point[])\ntype Nested = const Point[][]\ntype Maybe = const Point?');
        expect(errors(doc)).toEqual([]);
        const elements = named(doc, 'Elements');
        expect(isArrayType(elements) && isConstType(elements.elementType)).toBe(true);
        const whole = named(doc, 'Whole');
        expect(isConstType(whole) && isArrayType(whole.baseType)).toBe(true);
        const nested = named(doc, 'Nested');
        expect(isArrayType(nested) && isArrayType(nested.elementType) && isConstType(nested.elementType.elementType)).toBe(true);
        const maybe = named(doc, 'Maybe');
        expect(isNullableType(maybe) && isConstType(maybe.baseType)).toBe(true);
    });

    test('refuses const written on a tuple result; an element that is a reference is const on its own', async () => {
        const refused = await validate('type Callback = fn() -> const (Point, int)');
        expect(errors(refused).map(d => d.code)).toEqual(['TCE499']);
        const doc = await validate('type Callback = fn() -> (const Point, int)');
        expect(errors(doc)).toEqual([]);
        const tuple = AstUtils.streamAllContents(doc.parseResult.value).find(ast.isTupleType)!;
        expect(setup.typeProvider.getType(tuple).toString()).toBe('(const (Point), int)');
    });

    test.each(['int', 'bool', 'string', '"a" | "b"', 'fn() -> Point', 'process<Point>', 'channel<Point>', 'sender<Point>', 'receiver<Point>', 'coro() -> Point'])
    ('rejects written const on copied %s at the qualifier', async type => {
        const doc = await validate(`type Bad = const (${type})`);
        expect(errors(doc).map(d => d.code)).toEqual(['TCE490']);
        expect(errors(doc)[0]).toMatchObject({ severity: 1, range: {
            start: { line: 1, character: 11 }, end: { line: 1, character: 16 }
        } });
        expect(errors(doc)[0].message).toContain('copied-value');
    });

    test.each(['const const Point', 'const ReadOnly'])('rejects written redundancy: %s', async type => {
        const doc = await validate(`type ReadOnly = const Point\ntype Bad = ${type}`);
        expect(errors(doc).map(d => d.code)).toEqual(['TCE491']);
        expect(errors(doc)[0].range).toEqual({ start: { line: 2, character: 11 }, end: { line: 2, character: 16 } });
    });

    test('an alias cannot hide a copied kind and a const type is not a join operand', async () => {
        expect(errors(await validate('type Copy = int\ntype Bad = const Copy')).map(d => d.code)).toEqual(['TCE490']);
        const doc = await validate('type Other = struct { y:int }\ntype Bad = const Point & Other');
        expect(errors(doc).some(d => String(d.message).includes('Join type invalid member'))).toBe(true);
    });

    test.each([
        'fn check(p: Point) -> bool = p is const Point',
        'fn check(p: {item:Point}) -> bool = p is struct {item:const Point}',
        'fn check(p: Point) { let const q = p as? const Point }',
        'fn check(p: Point) { match p { const Point { } } }'
    ])('rejects qualifiers in runtime type positions: %s', async source => {
        const doc = await validate(source);
        const found = errors(doc).filter(d => d.code === 'TCE492');
        expect(found).toHaveLength(1);
        expect(doc.textDocument.getText(found[0].range)).toBe('const');
        expect(found[0].message).toContain('runtime type test');
    });
});

describe('substituted qualification', () => {
    test('basic and repeated qualification normalize while generic slots retain explicit const', async () => {
        const doc = await validate(`
            type Read<T> = const T
            type Id<T> = T
            type Basic = Read<int>
            type Again = Read<const Point>
            type Nested = Read<Read<Point>>
            type DeepBasic = Read<Id<Id<int>>>
            type Box<T> = struct { item:T }
            type Stored = Box<const Point>
        `);
        expect(errors(doc)).toEqual([]);
        expect(named(doc, 'Basic').kind).toBe(TypeKind.Int);
        expect(named(doc, 'DeepBasic').kind).toBe(TypeKind.Int);
        for (const name of ['Again', 'Nested']) {
            const t = named(doc, name);
            expect(isConstType(t) && !isConstType(t.baseType)).toBe(true);
        }
        const stored = named(doc, 'Stored');
        expect(isStructType(stored) && isConstType(stored.fields[0].type)).toBe(true);
    });

    test('copied function substitution keeps the callable signature', async () => {
        const doc = await validate('type Read<T> = const T\ntype Callback = Read<fn(p:Point)->Point>');
        expect(errors(doc)).toEqual([]);
        expect(named(doc, 'Callback').kind).toBe(TypeKind.Function);
    });

    test('const does not hide alias cycles or impossible flat recursive definitions', async () => {
        for (const source of ['type Loop = const Loop', 'type Loop = struct { next: const Loop }']) {
            const doc = await validate(source);
            expect(errors(doc).some(d => ['TCE144', 'TCE390'].includes(String(d.code)))).toBe(true);
        }
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URI } from 'langium';
import { createTypeCServices, TypeCNodeFileSystem } from '../src/index.js';
import { DEFAULT_MODULE_JSON } from './workspace-test-utils.js';

test('alias-only qualifier edits agree with a clean workspace, including invalid intermediate syntax', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qualifier-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify(DEFAULT_MODULE_JSON));
    const library = path.join(root, 'src/lib.tc');
    fs.writeFileSync(library, 'type Item = int');
    fs.writeFileSync(path.join(root, 'src/main.tc'), 'from lib import Item\ntype Read = const Item');
    const initialize = async () => {
        const services = createTypeCServices(TypeCNodeFileSystem);
        services.shared.workspace.WorkspaceManager.initialBuildOptions = { validation: true };
        await services.shared.workspace.WorkspaceManager.initializeWorkspace([{ uri: URI.file(root).toString(), name: 'qualifiers' }]);
        return services;
    };
    const snapshot = (services: ReturnType<typeof createTypeCServices>) => services.shared.workspace.LangiumDocuments.all
        .filter(d => d.uri.path.startsWith(root)).map(d => ({
            file: d.uri.path.slice(root.length),
            diagnostics: (d.diagnostics ?? []).map(({ code, severity, message, range }) => ({ code, severity, message, range }))
        })).toArray().sort((a, b) => a.file.localeCompare(b.file));
    try {
        const incremental = await initialize();
        expect(snapshot(incremental).find(d => d.file.endsWith('main.tc'))?.diagnostics.map(d => d.code)).toContain('TCE490');
        for (const source of ['type Item = struct { x:int }', 'type Item = const', 'type Item = int']) {
            fs.writeFileSync(library, source);
            await incremental.shared.workspace.DocumentBuilder.update([URI.file(library)], []);
            const clean = await initialize();
            expect(snapshot(incremental)).toEqual(snapshot(clean));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// Source regressions from the bounded qualifier review.
test('recursive nullable qualification terminates with an explicit diagnostic', async () => {
    const doc = await validate('type Loop = Loop?\ntype Read = const Loop');
    expect(errors(doc).length).toBeGreaterThan(0);
    expect(errors(doc).every(d => d.code !== undefined && !d.message.includes('call stack'))).toBe(true);
    expect(errors(doc).some(d => d.message.includes('Cannot normalize a recursive const type'))).toBe(true);
});

test('written const on an already qualified alias remains redundant: const Point?', async () => {
    const doc = await validate('type Read = const Point?\ntype Twice = const Read');
    expect(errors(doc).map(d => d.code)).toEqual(['TCE491']);
});

test('const written on a tuple, directly or through an alias, is tuple.misplaced-type each time', async () => {
    const doc = await validate('type Read = const (Point, int)\ntype Twice = const Read');
    expect(errors(doc).map(d => d.code)).toEqual(['TCE499', 'TCE499']);
});

test('reference union bound qualification does not become a copied-value error', async () => {
    const doc = await validate('type Other = struct { y:int }\nfn read<T:const (Point | Other)>(*p:T)->T=p');
    expect(errors(doc)).toEqual([]);
    const parameter = AstUtils.streamAllContents(doc.parseResult.value).find(ast.isGenericType)!;
    expect(setup.typeProvider.getType(parameter.constraint!).toString()).toBe('const (Point) | const (Other)');
});

test('nested generic copied aliases normalize without relying on prior queries', async () => {
    const doc = await validate('type Read<T> = const T\ntype Nested = Read<Read<int>>');
    expect(errors(doc)).toEqual([]);
    expect(named(doc, 'Nested').kind).toBe(TypeKind.Int);
});

test('nullable substitution normalizes through a qualified generic alias', async () => {
    const doc = await validate('type Read<T> = const T\ntype Maybe<T> = T?\ntype Result = Maybe<Read<Point?>>');
    expect(errors(doc)).toEqual([]);
    const result = named(doc, 'Result');
    expect(isNullableType(result) && isConstType(result.baseType)).toBe(true);
});
