import { AstUtils, URI } from "langium";
import { builtins } from "../src/builtins/index.js";
import { isBuiltinSymbol, isTypeDeclaration, isMethodHeader } from "../src/generated/ast.js";
import { expect, test } from 'vitest';
import { CompletionItemKind as Kind } from 'vscode-languageserver';
import { setupLanguageServices } from './test-utils.js';

const setup = setupLanguageServices();
const { lsp } = setup.services.TypeC;

async function complete(source: string) {
    const doc = await setup.parseAndValidate(source.replace('|', ''));
    const result = await lsp.CompletionProvider!.getCompletion(doc, {
        position: doc.textDocument.positionAt(source.indexOf('|')),
        textDocument: { uri: doc.uri.toString() }
    });
    return (name: string) => result?.items.find(i => i.label === name);
}

test.each(['|', '|recv()'])('channel candidates resolve the receiver at %s', async suffix => {
    const item = await complete('fn read(ch: channel<int>) { ch.' + suffix + ' }');
    expect(item('recv')).toMatchObject({
        kind: Kind.Method,
        textEdit: { newText: 'recv' },
        labelDetails: { detail: '()', description: '(int, ChannelStatus)' },
        documentation: { kind: 'markdown', value: expect.stringContaining('Waits for a value') }
    });
    expect(item('send')?.detail).toBe('fn send(*value: int) -> ChannelStatus');
    expect(item('getReceiver')?.labelDetails?.description).toBe('receiver<int>');
});

test('generic class completions use the instance and retain method docs', async () => {
    const item = await complete(`type Box<T> = class {
        let value: T
        /** Reads the stored value. */
        fn get() -> T = this.value
    }
    fn read(b: Box<int>) { b.|get() }`);
    expect(item('value')).toMatchObject({ kind: Kind.Field, detail: 'value: int' });
    expect(item('get')).toMatchObject({
        kind: Kind.Method, detail: 'fn get() -> int',
        documentation: { value: expect.stringContaining('Reads the stored value.') }
    });
});

test('free functions, parameters, variables, enum cases and constructors', async () => {
    const item = await complete('fn twice(n: int) -> int { let x = n return |x }');
    expect(item('twice')).toMatchObject({ kind: Kind.Function, detail: 'fn twice(n: int) -> int' });
    expect(item('x')).toMatchObject({ kind: Kind.Variable, detail: 'x: int' });
    expect(item('n')?.detail).toBe('n: int');
    const cases = await complete('type E = enum { A, B } fn f() { E.|A }');
    expect(cases('A')).toMatchObject({ kind: Kind.EnumMember, detail: 'A: E' });
    const variants = await complete('type V = variant { Some(v: int), None } fn f() { V.|Some(1) }');
    expect(variants('Some')).toMatchObject({ kind: Kind.Constructor, labelDetails: { detail: '(v: int)' } });
});

test('semantic tokens distinguish declarations and resolved uses across lines', async () => {
    const source = 'type Box<T> = class { let value: T fn get() -> T = this.value }\n'
        + 'fn read(b: Box<int>, ch: channel<int>) { let x = b.get() ch.send(x) }';
    const doc = await setup.parseAndValidate(source);
    const provider = lsp.SemanticTokenProvider!;
    const { data } = await provider.semanticHighlight(doc, { textDocument: { uri: doc.uri.toString() } });
    const legend = provider.semanticTokensOptions.legend;
    const tokens: string[] = [];
    let line = 0, col = 0, end = 0;
    for (let i = 0; i < data.length; i += 5) {
        const [delta, offset, length, kind, flags] = data.slice(i, i + 5);
        line += delta;
        col = (delta ? 0 : col) + offset;
        const start = doc.textDocument.offsetAt({ line, character: col });
        expect(start).toBeGreaterThanOrEqual(end);
        end = start + length;
        const decl = flags & (1 << legend.tokenModifiers.indexOf('declaration'));
        tokens.push(source.slice(start, end) + '/' + legend.tokenTypes[kind] + (decl ? '*' : ''));
    }
    expect(tokens).toEqual(expect.arrayContaining([
        'Box/class*', 'Box/class', 'T/typeParameter*', 'T/typeParameter',
        'value/property*', 'value/property', 'get/method*', 'get/method',
        'read/function*', 'b/parameter*', 'b/parameter', 'send/method', 'x/variable*', 'x/variable'
    ]));
});

test('every registered builtin declaration has readable documentation, including overloads', async () => {
    await setup.initialized;
    const { shared, TypeC } = setup.services;
    for (const uri of Object.keys(builtins)) {
        const document = shared.workspace.LangiumDocuments.getDocument(URI.parse(uri))!;
        const declarations = AstUtils.streamAllContents(document.parseResult.value)
            .filter(node => isBuiltinSymbol(node) || isTypeDeclaration(node) || isMethodHeader(node)).toArray();
        expect(declarations.length, uri).toBeGreaterThan(0);
        for (const node of declarations) {
            const docs = TypeC.documentation.DocumentationProvider.getCommentMarkdown(node);
            expect(docs, uri + ' ' + node.$cstNode?.text).toMatch(/\w/);
            expect(docs).not.toMatch(/@(brief|example|return|param)\b/);
        }
    }
});

test('process completion and hover both explain when the result can be used', async () => {
    const source = 'fn poll(p: process<int>) { p.tryAwait() }';
    const offset = source.indexOf('tryAwait');
    const doc = await setup.parseAndValidate(source);
    const hover = await lsp.HoverProvider!.getHoverContent(doc, {
        textDocument: { uri: doc.uri.toString() }, position: doc.textDocument.positionAt(offset + 1)
    });
    const item = await complete(source.slice(0, offset) + '|' + source.slice(offset));
    for (const content of [hover?.contents, item('tryAwait')?.documentation]) {
        expect(content).toMatchObject({ value: expect.stringContaining('ProcessStatus.Ok') });
    }
});
