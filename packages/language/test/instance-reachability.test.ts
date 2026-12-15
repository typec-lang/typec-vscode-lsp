import {describe,expect,test} from 'vitest';
import {setupLanguageServices} from './test-utils.js';

describe('generic instance execution paths',()=>{
    const setup=setupLanguageServices();
    test.each([
        ['opaque cast in an impossible selected arm', 'fn gate<T>(x:T)->T?{if x is int{return x as? T} return null}', []],
        ['reachable opaque cast in the other arm', 'fn gate<T>(x:T)->T?{if x is int{return null}else{return x as? T}}', ['TCE160']],
        ['conditional expression selects only one result', 'fn gate<T>(x:T)->T?=if x is int => x as? T else null', []],
        ['selected early return ends the instance path', 'fn gate<T>(x:T)->T?{if !(x is int){return null} return x as? T}', []],
        ['short circuit excludes the right call', 'fn gate<T>(x:T)->bool=(x is int) && ((x as? T)!=null)', []],
        ['false loop condition excludes its body', 'fn gate<T>(x:T)->T?{while x is int {let const _y=x as? T} return null}', []],
        ['do loop executes its body before the condition', 'fn gate<T>(x:T)->T?{do {let const _y=x as? T} while x is int return null}', ['TCE160']],
    ] as const)('%s',async(_name,body,codes)=>{
        const document=await setup.parseAndValidate(`type Handle=opaque ${body} fn use(h:Handle){let _result=gate<Handle>(h)}`);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(codes.map(code=>[code,1]));
    });
    test.each([
        ['short-circuit alternatives', 'fn andCase<T>(x:T)->bool=(x is int)&&((x as? T)!=null) fn orCase<T>(x:T)->bool=(x is int)||((x as? T)!=null) fn safe(h:Handle)->bool=andCase<Handle>(h) fn bad(h:Handle)->bool=orCase<Handle>(h)', ['TCE160']],
        ['throw ends a selected path', 'fn byThrow<T>(x:T)->T?{if !(x is int){throw "skip"}return x as? T} fn safe(h:Handle){let const _result=byThrow<Handle>(h)}', []],
        ['a known never call has no normal successor', 'fn abort()->never=throw "stop" fn f<T>(x:T)->T?{abort() return x as? T} fn use(h:Handle)->Handle?=f<Handle>(h)', ['TCW050']],
        ['an ordinary call retains its normal successor', 'fn proceed()->void{} fn f<T>(x:T)->T?{proceed() return x as? T} fn use(h:Handle)->Handle?=f<Handle>(h)', ['TCE160']],
        ['never call arguments are still evaluated', 'fn abort<T>(x:T?)->never=throw "stop" fn f<T>(x:T)->T?{abort<T>(x as? T) return null} fn use(h:Handle)->Handle?=f<Handle>(h)', ['TCW050', 'TCE160']],
        ['do return is local', 'fn f<T>(x:T)->T?{let _n=do{return 0}return x as? T} fn use(h:Handle)->Handle?=f<Handle>(h)', ['TCE160']],
        ['runtime interface guard retains the cast', 'type I=interface{fn read()->int} type C=class{fn read()->int=1} fn f<T>(x:T,p:I)->T?{if p is C{return x as? T}return null} fn use(h:Handle,p:I)->Handle?=f<Handle>(h,p)', ['TCE160']],
        ['custom NOT retains its possible true outcome', 'type Flip=class{fn !()->bool=true} fn f<T>(x:T,flip:Flip)->T?{if !flip{return x as? T}return null} fn use(h:Handle,flip:Flip)->Handle?=f<Handle>(h,flip)', ['TCE160']],
        ['custom NOT retains its possible false outcome', 'type Flip=class{fn !()->bool=true} fn f<T>(x:T,flip:Flip)->T?{if !flip{return null}else{return x as? T}} fn use(h:Handle,flip:Flip)->Handle?=f<Handle>(h,flip)', ['TCE160']],
        ['conditional break retains the loop exit', 'fn f<T>(x:T,flag:bool)->T?{while true{if flag{break}return null}return x as? T} fn use(h:Handle,flag:bool)->Handle?=f<Handle>(h,flag)', ['TCE160']],
        ['do-while body return has no loop exit', 'fn f<T>(x:T)->T?{do{return null}while true return x as? T} fn use(h:Handle)->Handle?=f<Handle>(h)', ['TCW050']],
        ['assignment invalidates membership', 'fn f<T>(x:T,mut p:int?)->T?{if p is null{return null}p=null if p is null{return x as? T}return null} fn use(h:Handle,p:int?)->Handle?=f<Handle>(h,p)', ['TCE160']],
        ['unchanged membership excludes a contradictory guard', 'fn f<T>(x:T,p:int?)->T?{if p is null{return null}if p is null{return x as? T}return null} fn use(h:Handle,p:int?)->Handle?=f<Handle>(h,p)', ['TCW021']],
        ['creating a named function preserves the current value facts', 'fn f<T>(x:T,p:int?)->T?{if p is null{return null}fn unused()->int=1 if p is null{return x as? T}return null} fn use(h:Handle,p:int?)->Handle?=f<Handle>(h,p)', ['TCW021']],
        ['loop backedge invalidates first-iteration membership', 'fn f<T>(x:T,mut p:int?,run:bool)->T?{if p is null{return null}while run{if p is null{return x as? T}p=null}return null} fn use(h:Handle,p:int?,run:bool)->Handle?=f<Handle>(h,p,run)', ['TCE160']],
        ['nested functions retain their own exits', 'fn safe<T>(x:T)->T?{let _unused=fn()->T?=x as? T return null} fn bad<T>(x:T)->T?{let _unused=fn()->T?{return null}return x as? T} fn use(h:Handle){let const _a=safe<Handle>(h) let const _b=bad<Handle>(h)}', ['TCE160']],
        ['unresolved recursive identity retains both paths', 'type DriftA<T> = struct{v:int,next:DriftA<T[]>?} type DriftB<T> = struct{v:int,next:DriftB<T?>?} fn f<T>(x:T,p:DriftA<int>[])->T?{if p is DriftB<int>[]{return x as? T}return null} fn use(h:Handle,p:DriftA<int>[])->Handle?=f<Handle>(h,p)', ['TCE160']],
    ] as const)('%s',async(_name,source,codes)=>{
        const document=await setup.parseAndValidate(`type Handle=opaque ${source}`);
        await setup.services.shared.workspace.DocumentBuilder.build([document],{validation:true});
        expect(document.parseResult.lexerErrors).toEqual([]);
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics??[]).map(d=>[d.code,d.severity])).toEqual(codes.map(code=>[code,code.startsWith('TCW')?2:1]));
    });
});
