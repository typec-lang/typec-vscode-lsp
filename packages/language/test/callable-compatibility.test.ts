import { describe, expect, test } from 'vitest';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

const setup = setupLanguageServices();
const definitions = `
type E = enum { A, B }
type Handle = opaque
type Ptr = opaque<ptr>
type AliasHandle = Handle
type AliasEnum = E
type AliasInt = int
type Small = struct { a:int }
type Big = struct { a:int, b:int }
type Mode = "read" | "write"
`;
async function validate(body: string) {
    const document = await setup.parseAndValidate(definitions + body);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    expect(document.parseResult.lexerErrors).toEqual([]);
    expect(document.parseResult.parserErrors).toEqual([]);
    return document;
}
const basics = ['int', 'uint', 'byte', 'f32', 'f64', 'bool', 'E', 'Handle', 'AliasEnum', 'AliasHandle'];

describe('conversion-free function signatures', () => {
    test.each(basics)('rejects %s result adaptation', async type => {
        const document = await validate(`fn f(mut source:fn()->${type}) { let _target:fn()->${type}?=source }`);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE006', 1]]);
    });
    test.each(basics)('rejects %s parameter adaptation', async type => {
        const document = await validate(`fn f(mut source:fn(x:${type}?)->void) { let _target:fn(x:${type})->void=source }`);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE006', 1]]);
    });
    test.each([
        ['numeric result', 'fn()->int', 'fn()->f64'],
        ['numeric parameter', 'fn(x:f64)->void', 'fn(x:int)->void'],
        ['null-only basic result', 'fn()->null', 'fn()->int?'],
        ['tuple basic result', 'fn()->(int,string)', 'fn()->(int?,string)'],
        ['nested function result', 'fn()->fn()->int', 'fn()->fn()->int?'],
        ['increased mut demand', 'fn(mut x:Small)->void', 'fn(x:Small)->void'],
        ['nullable-basic removal', 'fn()->int?', 'fn()->int']
    ])('rejects %s', async (_name, from, to) => {
        const document = await validate(`fn f(mut source:${from}) { let _target:${to}=source }`);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE006', 1]]);
    });
    test.each([
        ...basics.map(type => [`same ${type} nullability`, `fn()->${type}?`, `fn()->${type}?`]),
        ['nullable primitive alias', 'fn()->AliasInt?', 'fn()->int?'],
        ['tuple reference result', 'fn()->(Small,string)', 'fn()->(Small?,string?)'],
        ['never basic result', 'fn()->never', 'fn()->int?'],
        ['struct nullable result', 'fn()->Small', 'fn()->Small?'],
        ['string nullable result', 'fn()->string', 'fn()->string?'],
        ['string-enum nullable result', 'fn()->Mode', 'fn()->Mode?'],
        ['pointer opaque result', 'fn()->Ptr', 'fn()->Ptr?'],
        ['null-only reference result', 'fn()->null', 'fn()->Small?'],
        ['struct prefix result', 'fn()->Big', 'fn()->Small'],
        ['struct prefix parameter', 'fn(x:Small)->void', 'fn(x:Big)->void'],
        ['reference nullable parameter', 'fn(x:Small?)->void', 'fn(x:Small)->void'],
        ['decreased mut demand', 'fn(x:Small)->void', 'fn(mut x:Small)->void']
    ])('accepts %s', async (_name, from, to) => {
        expect((await validate(`fn f(mut source:${from}) { let _target:${to}=source }`)).diagnostics).toEqual([]);
    });
});

describe('method and implementation contracts', () => {
    test.each(basics)('rejects %s method result adaptation', async type => {
        const document = await validate(`
            type I=interface{fn get()->${type}?}
            type C=class{fn get()->${type}{throw "unused"}}
            fn f(mut source:C) { let _target:I=source }
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE007', 1]]);
    });
    test.each(basics)('rejects %s readonly implementation field adaptation', async type => {
        const document = await validate(`
            type Read=impl(const value:${type}?) { fn read()->${type}?=this.value }
            type Host=class{let value:${type} mut fn init(mut value:${type}){this.value=value} impl Read(value)}
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE104', 1]]);
        expect(document.diagnostics?.[0].message).toContain('Implementation argument 1');
    });
    test.each([
        ['reference method result', 'type I=interface{fn get()->Small?}\ntype C=class{fn get()->Small={a:1}}\nfn f(mut x:C){let _view:I=x}'],
        ['decreased method mut demand', 'type I=interface{fn read(mut x:Small)->int}\ntype C=class{fn read(x:Small)->int=x.a}\nfn f(mut x:C){let _view:I=x}'],
        ['readonly prefix field', 'type Read=impl(const value:Small){fn read()->int=this.value.a}\ntype Host=class{let value:Big mut fn init(mut *value:Big){this.value=value} impl Read(value)}'],
        ['readonly pointer nullable field', 'type Read=impl(const value:Ptr?){fn *read()->Ptr?=this.value}\ntype Host=class{let value:Ptr mut fn init(*value:Ptr){this.value=value} impl Read(value)}'],
        ['ordinary nullable result construction', 'fn count()->int=1\nfn maybe()->int?=count()']
    ])('accepts %s', async (_name, source) => {
        expect((await validate(source)).diagnostics).toEqual([]);
    });
    test('interface parameter types remain exact', async () => {
        const document = await validate(`
            type I=interface{fn read(x:Big)->int}
            type C=class{fn read(x:Small)->int=x.a}
            fn f(mut x:C){let _view:I=x}
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity])).toEqual([['TCE007', 1]]);
    });
    test('rejects the historical nullable_result_mismatch at the binding', async () => {
        const line = 'let _f: fn() -> int? = make';
        const start = line.indexOf('make');
        const source = `fn make()->int=7\nfn main()->int {\n/// @Error(TCE006)[${start}:${start + 4}]: Return type is not covariant\n${line}\nreturn 0\n}`;
        const document = await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        const result = await runInlineTestOnSource(source, document, undefined, { exactDiagnostics: true });
        expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics)).toEqual([]);
    });
});

describe('readonly binding conversion boundaries', () => {
    test.each([
        ['numeric field', 'int', 'f64'],
        ['function field result', 'fn()->int', 'fn()->int?'],
        ['basic nullable removal', 'int?', 'int'],
        ['array elements', 'int[]', 'int?[]']
    ])('rejects %s', async (_name, from, to) => {
        const document = await validate(`
            type Read=impl(const value:${to}) { fn touch()->void {} }
            type Host=class{let value:${from} mut fn init(mut value:${from}){this.value=value} impl Read(value)}
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE104', 1]]);
        expect(document.diagnostics?.[0].message).toContain('Implementation argument 1');
    });
    test.each(['int?', 'E?', 'Handle?', 'AliasInt?'])('accepts identical %s binding', async type => {
        const document = await validate(`
            type Read=impl(const value:${type}) { fn touch()->void {} }
            type Host=class{let value:${type} mut fn init(mut value:${type}){this.value=value} impl Read(value)}
        `);
        expect(document.diagnostics).toEqual([]);
    });
});

describe('generic signatures require a representation proof', () => {
    test.each([
        ['result', 'fn adapt<T>(mut source:fn()->T){let _target:fn()->T?=source}\nfn main(){adapt<int>(fn()->int=1)}'],
        ['parameter', 'fn adapt<T>(mut source:fn(x:T?)->void){let _target:fn(x:T)->void=source}'],
        ['mixed bound', 'fn adapt<T:Small | int>(mut source:fn()->T){let _target:fn()->T?=source}']
    ])('rejects unproved generic %s adaptation', async (_name, source) => {
        const document = await validate(source);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE006', 1]]);
    });
    test('rejects an unproved generic readonly field view', async () => {
        const document = await validate(`
            type Read<T> =impl(const value:T?){fn touch()->void{}}
            type Host<T> =class{let value:T mut fn init(mut *value:T){this.value=value} impl Read<T>(value)}
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE104', 1]]);
    });
    test.each([
        ['reference-bound result', 'fn adapt<T:Small>(mut source:fn()->T){let _target:fn()->T?=source}'],
        ['reference-bound parameter', 'fn adapt<T:Small>(mut source:fn(x:T?)->void){let _target:fn(x:T)->void=source}'],
        ['nullable reference bound', 'fn adapt<T:Small?>(mut source:fn()->T){let _target:fn()->T?=source}'],
        ['reference join bound', 'type Extra=struct{b:int}\nfn adapt<T:Small & Extra>(mut source:fn()->T){let _target:fn()->T?=source}'],
        ['reference union bound', 'fn adapt<T:Small | Big>(mut source:fn()->T){let _target:fn()->T?=source}'],
        ['reference-bound readonly field', 'type Read<T:Small> =impl(const value:T?){fn touch()->void{}}\ntype Host<T:Small> =class{let value:T mut fn init(mut *value:T){this.value=value} impl Read<T>(value)}'],
        ['exact interface alias', 'type I=interface{fn read(x:int)->int}\ntype C=class{fn read(x:AliasInt)->int=x}\nfn f(mut x:C){let _view:I=x}']
    ])('accepts %s', async (_name, source) => {
        const document = await validate(source);
        expect(document.diagnostics, JSON.stringify(document.diagnostics)).toEqual([]);
    });
});

describe('type-guard callable results', () => {
    test('a guard result can be read as bool without conversion', async () => {
        const document = await validate(`
            type Value=variant{Number(value:int),Text(value:string)}
            fn isNumber(v:Value)->v is Value.Number=v is Value.Number
            fn f(){let _predicate:fn(v:Value)->bool=isNumber}
        `);
        expect(document.diagnostics, JSON.stringify(document.diagnostics)).toEqual([]);
    });
    test('a plain bool result cannot promise narrowing', async () => {
        const document = await validate(`
            type Value=variant{Number(value:int),Text(value:string)}
            fn predicate(v:Value)->bool=true
            fn f(){let _guard:fn(v:Value)->v is Value.Number=predicate}
        `);
        expect(document.diagnostics?.map(d => [d.code, d.severity]), JSON.stringify(document.diagnostics)).toEqual([['TCE006', 1]]);
    });
});

test('guard propositions fit by their claimed types and preserve their parameter index', async () => {
    const { TypeFactory: factory, TypeUtils: relations, TypeProvider: provider } = setup.services.TypeC.typing;
    const document = await validate('');
    const named = (name: string) => provider.getType(document.parseResult.value.definitions.find(d => 'name' in d && d.name === name)!);
    const guard = (type: ReturnType<typeof named>, index = 0) => factory.createTypeGuardType('value', index, type);
    expect(relations.isAssignable(guard(factory.createIntType()), guard(factory.createF64Type())).success).toBe(false);
    expect(relations.isAssignable(guard(factory.createIntType()), guard(factory.createNullableType(factory.createIntType()))).success).toBe(true);
    expect(relations.isAssignable(guard(factory.createNullableType(factory.createIntType())), guard(factory.createIntType())).success).toBe(false);
    expect(relations.isAssignable(guard(named('Big')), guard(named('Small'))).success).toBe(true);
    expect(relations.isAssignable(guard(named('Big')), guard(named('Small'), 1)).success).toBe(false);
});
