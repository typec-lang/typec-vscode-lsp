import {describe,expect,test} from 'vitest';
import {setupLanguageServices} from './test-utils.js';

describe('checked casts retain instance membership and permission contracts',()=>{
    const setup=setupLanguageServices();
    test.each([
        ['fn cast<T,U>(*x:T[])->U[]?=x as? U[] fn miss()->string[]?=cast<int,string>([1]) fn hit()->int[]?=cast<int,int>([1])',[]],
        ['type Cat=class{} fn toCat<T>(x:T)=x as? Cat fn either<T,U>(x:T)=x as? U fn use(){let _a=toCat(1) let _b=either<int,Cat>(1)}',[]],
        ['fn asCount<T>(x:T)->uint?=x as? uint fn miss()->uint?=asCount<int>(1)',[]],
        ['fn field<T>(*x:struct{value:T})->struct{value:int}?=x as? struct{value:int}',[]],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn bad(h:Handle)->Handle?=checked<Handle>(h)',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn bad(h:Handle)->Handle?{let f=checked<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn pass(h:Handle)->Handle=h',[]],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,h:Handle)->Handle?{let f=if flag => checked<Handle> else okay<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,h:Handle)->Handle?{let f=(if flag => checked<Handle> else null) ?? okay<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,h:Handle)->Handle?{let maybe=if flag => checked<Handle> else null let alias=maybe let f=alias ?? okay<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn good(h:Handle)->Handle?{let f=(if false => checked<Handle> else null) ?? okay<Handle> return f(h)}',[]],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,other:bool,h:Handle)->Handle?{let f=((if flag => null else checked<Handle>) ?? (if other => null else okay<Handle>)) ?? okay<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,h:Handle)->Handle?{let a: (fn(x:Handle)->Handle?)?=null if flag {a=checked<Handle>} let b=a let f=b ?? okay<Handle> return f(h)}',['TCE160']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn bad(flag:bool,h:Handle)->Handle?{let f=if flag => checked<Handle> else null return f(h)}',['TCE361']],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn good(h:Handle)->Handle?{let f=if true => okay<Handle> else checked<Handle> return f(h)}',[]],
        ['type Handle=opaque type Box<T> = class{let value:T?=null fn checked<U>(x:U)->U?=x as? U} fn good(b:Box<Handle>)->int?=b.checked<int>(1)',[]],
        ['type Handle=opaque type Box<T> = class{let value:T?=null fn checked<U>(x:U)->U?=x as? U} fn bad(b:Box<int>,h:Handle)->Handle?=b.checked<Handle>(h)',['TCE160']],
        ['type Handle=opaque type Box<T> = class{fn checked(x:T)->T?=x as? T} fn bad(b:Box<Handle>,h:Handle)->Handle?=b.checked(h)',['TCE160']],
        ['type Handle=opaque type Alias<T> = Box<T> type Box<T> = class{fn checked(x:T)->T?=x as? T} fn bad(b:Alias<Handle>,h:Handle)->Handle?=b.checked(h)',['TCE160']],
        ['type Handle=opaque fn outer<T>(x:T)->T{let _f=fn(y:T)->T?=y as? T return x} fn good(h:Handle)->Handle=outer<Handle>(h)',[]],
        ['type Handle=opaque fn checked<T>(x:T)->T?=x as? T fn okay<T>(x:T)->T?=x fn bad(flag:bool,h:Handle)->Handle?=(if flag => checked<Handle> else okay<Handle>)(h)',['TCE160']],
        ['type A=class{let v:int=0} fn view<T>(mut *x:T)->T?=x as? T fn bad(mut x:const A)->int{let y=view<const A>(x)! y.v=1 return y.v}',['TCE481']],
        ['type A=class{let v:int=0} fn view<T>(mut *x:T)->T?=x as? T fn good(mut x:const A)->int{let const y=view<const A>(x)! return y.v}',[]],
        ['fn identity(n:int)->int?=n as? int',['TCW010']],
        ['fn identity(b:bool)->bool?=b as? bool',['TCW010']],
        ['fn change(n:int)->uint?=n as? uint',['TCE160']],
        ['fn identity(n:int?)->int?=n as? int',[]],
        ['fn change(n:int?)->uint?=n as? uint',['TCE160']],
        ['fn bad(x:{a:int})->{a:int,b:int}?=x as? {a:int,b:int}',['TCE160']],
        ['fn good(*x:{a:int,b:int})->{a:int}?=x as? {a:int}',['TCW010']],
        ['fn bad(x:{a:int}?)->{a:int,b:int}?=x as? {a:int,b:int}',['TCE160']],
    ] as const)('%s',async(source,codes)=>{
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity]))
            .toEqual(codes.map(code=>[code,code.startsWith('TCW')?2:1]));
    });
    test('instance cast errors identify the invoking call and forbidden source operation',async()=>{
        const source='type Handle=opaque\nfn checked<T>(x:T)->T?=x as? T\nfn bad(h:Handle)->Handle?{let f=checked<Handle> return f(h)}';
        const document=await setup.parseAndValidate(source);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        const diagnostics=document.diagnostics??[];
        expect(diagnostics).toHaveLength(1);
        const callOffset=source.lastIndexOf('f(h)');
        expect(diagnostics[0]).toMatchObject({code:'TCE160',severity:1,range:{
            start:document.textDocument.positionAt(callOffset),
            end:document.textDocument.positionAt(callOffset+4)
        }});
        expect(diagnostics[0].message).toContain('In the instance checked<');
        expect(diagnostics[0].message).toContain("the cast 'as?");
        expect(diagnostics[0].message).toContain('on line 2');
        expect(diagnostics[0].message).toContain('opaque types do not permit casts');
    });
});
