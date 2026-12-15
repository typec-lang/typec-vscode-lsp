import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AstUtils } from 'langium';
import { expect, test } from 'vitest';
import { builtins } from '../src/builtins/index.js';
import { isBuiltinDefinition, isBuiltinSymbolID, type BuiltinSymbol } from '../src/generated/ast.js';
import { setupLanguageServices } from './test-utils.js';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const root = process.env.TYPEC_ROOT ?? path.resolve(workspace, '../typec');
const folder = path.join(root, 'project/builtins');

// Compare primary names. The LSP also exposes string indexing and addition as operator
// aliases, where the compiler bridges these operators in code generation.
function signature(symbol: BuiltinSymbol): string {
    if (isBuiltinSymbolID(symbol)) return symbol.name + ':' + symbol.type.$cstNode!.text;
    const generics = symbol.genericParameters.map(g => g.$cstNode!.text).join(',');
    const parameters = symbol.args.map(p =>
        (p.isMut ? 'mut ' : '') + (p.flows ? '*' : '') + p.name + ':' + p.type!.$cstNode!.text);
    return (symbol.isMut ? 'mut ' : '') + 'fn ' + (symbol.flowsSelf ? '*' : '') + symbol.names[0] +
        (generics ? '<' + generics + '>' : '') + '(' + parameters.join(',') + ') -> ' +
        (symbol.returnsNew ? 'new ' : '') + symbol.returnType.$cstNode!.text;
}

test.skipIf(!existsSync(folder))('builtin members have the compiler signatures and reference permissions', async () => {
    const { parse } = setupLanguageServices();
    async function prototypes(text: string) {
        const { parseResult } = await parse(text);
        expect(parseResult.lexerErrors).toEqual([]);
        expect(parseResult.parserErrors.map(e => e.message)).toEqual([]);
        return AstUtils.streamAllContents(parseResult.value).filter(isBuiltinDefinition).toArray();
    }

    const actual = new Map<string, string[]>();
    for (const text of Object.values(builtins)) {
        for (const proto of await prototypes(text)) {
            expect(actual.has(proto.name)).toBe(false);
            actual.set(proto.name, proto.symbols.map(signature).sort());
        }
    }

    // Shared handles and copy() on strings and byte arrays are compiler intrinsics,
    // declared in the LSP for completion but absent from project/builtins (tc_chk_call.c).
    const expected = new Map<string, string[]>([['shared', ['fn close() -> void', 'p:process<void>']]]);
    for (const file of readdirSync(folder).filter(name => name.endsWith('.tc'))) {
        const source = readFileSync(path.join(folder, file), 'utf8');
        // The inbox receive end resolves through the receiver prototype in the LSP.
        // Compare both compiler declarations independently against that same surface.
        const names = [...source.matchAll(/^prototype for (\w+)\s*\{/gm)].map(m => m[1]);
        const definitions = await prototypes(source.replace(/^prototype for inbox\b/gm, 'prototype for receiver'));
        expect(definitions.length, file).toBe(names.length);
        for (const [i, proto] of definitions.entries()) {
            const members = proto.symbols.map(signature);
            if (proto.name === 'array') members.push('fn copy<T>() -> T[]');
            if (proto.name === 'string') members.push('fn copy() -> string');
            expect(expected.has(names[i])).toBe(false);
            expected.set(names[i], members.sort());
        }
    }
    actual.set('inbox', actual.get('receiver')!);
    expect(actual).toEqual(expected);
});

test('string concatenation infers the argument type at each call', async () => {
    const doc = await setupLanguageServices().parseAndValidate(`
        fn label(n: int) -> string = "n=".cat(n)
        fn parts(s: string, b: byte, f: f32) -> string =
            s.cat(" prefix").cat(2u).cat(b).cat(f).cat(3.0).cat(true)
    `);
    expect(doc.diagnostics?.filter(d => d.severity === 1)).toEqual([]);
});
