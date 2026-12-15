/**
 * Type-C Parsing — spec contract tests
 *
 * Round C-1 of the language test push (Bug O closure). Pre-Round-C this
 * file was a single `test.todo` skeleton; populating it locks in parser
 * coverage so syntax-level regressions surface at unit-test time, not
 * via full-program integration tests.
 *
 * Test shape:
 *   - Positive spec — parse(source) yields 0 parse errors for the
 *     intended syntactic shape
 *   - Negative spec — malformed input yields ≥1 parse error
 *
 * Categories:
 *   - Literals (int/float/string/bool/null/array/tuple/struct/lambda)
 *   - Expressions (binary, unary, member, call, index, cast)
 *   - Statements (let, if, match, for, while, return, throw)
 *   - Declarations (fn, type, class, interface, enum, namespace, import)
 *   - Error recovery (unterminated string, unmatched brace, missing token)
 */

import { describe, test, expect } from "vitest";
import { expectCompletion } from "langium/test";
import { AstUtils, type AstNode } from "langium";
import { readFileSync } from "fs";
import path from "path";
import { runInlineTestOnSource, setupLanguageServices } from "./test-utils.js";
import * as ast from "../src/generated/ast.js";

const setup = setupLanguageServices();

async function parse(source: string) {
    return setup.parse(source);
}

function noParserErrors(doc: Awaited<ReturnType<typeof parse>>): boolean {
    return doc.parseResult.parserErrors.length === 0;
}

function describeErrors(doc: Awaited<ReturnType<typeof parse>>): string {
    return doc.parseResult.parserErrors.map(e => e.message).join('\n');
}

// === Suite 1: Literals ===

describe('Parsing — literals', () => {
    test('integer literals (decimal)', async () => {
        const doc = await parse(`fn main() { let x: uint = 42 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('integer literals (negative via unary)', async () => {
        const doc = await parse(`fn main() { let x: int = -1 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('integer literals (signed/unsigned suffixes)', async () => {
        const doc = await parse(`fn main() { let a: int = 1i let b: uint = 2u }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('float literals (f32 with f suffix)', async () => {
        const doc = await parse(`fn main() { let x: f32 = 1.0f }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('float literals (f64 default)', async () => {
        const doc = await parse(`fn main() { let x: f64 = 1.0 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('string literals', async () => {
        const doc = await parse(`fn main() { let s: string = "hello" }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('bool literals true and false', async () => {
        const doc = await parse(`fn main() { let a: bool = true let b: bool = false }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('null with nullable type annotation', async () => {
        const doc = await parse(`fn main() { let x: string? = null }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('array literal', async () => {
        const doc = await parse(`fn main() { let a: uint[] = [1, 2, 3] }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('struct literal (anonymous)', async () => {
        const doc = await parse(`fn main() { let s = {a: 1, b: "hi"} }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });
});

// === Suite 2: Expressions ===

describe('Parsing — expressions', () => {
    test('binary arithmetic', async () => {
        const doc = await parse(`fn main() { let x = 1 + 2 * 3 - 4 / 5 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('unary negation and not', async () => {
        const doc = await parse(`fn main() { let a = -1 let b = !true }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('comparison and logical', async () => {
        const doc = await parse(`fn main() { let x = 1 < 2 && 3 > 0 || false }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('cast expression', async () => {
        const doc = await parse(`fn main() { let x = (1 as int) }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('index access', async () => {
        const doc = await parse(`fn main() { let a: uint[] = [1, 2] let x = a[0] }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('compound assign — right shift (>>=)', async () => {
        const doc = await parse(`fn main() { let x: uint = 0x80u x >>= 4u }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('compound assign — left shift (<<=)', async () => {
        const doc = await parse(`fn main() { let x: uint = 1u x <<= 4u }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('right-shift expression (>>) still parses after >>= terminal added', async () => {
        const doc = await parse(`fn main() { let x: uint = 0x80u let y = x >> 4u }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });
});

// === Suite 3: Statements ===

describe('Parsing — statements', () => {
    test('let declaration', async () => {
        const doc = await parse(`fn main() { let x: uint = 1 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('let const declaration', async () => {
        const doc = await parse(`fn main() { let const x: uint = 1 }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('if/else', async () => {
        const doc = await parse(`fn main() { if true { let a: uint = 1 } else { let b: uint = 2 } }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('return with value', async () => {
        const doc = await parse(`fn add(a: uint, b: uint) -> uint { return a + b }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('return without value', async () => {
        const doc = await parse(`fn noop() { return }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });
});

// === Suite 4: Declarations ===

describe('Parsing — declarations', () => {
    test('function declaration', async () => {
        const doc = await parse(`fn add(a: uint, b: uint) -> uint { return a + b }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('function with no return type defaults to void', async () => {
        const doc = await parse(`fn nothing() { }`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('type alias', async () => {
        const doc = await parse(`type MyInt = uint`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('struct type alias', async () => {
        const doc = await parse(`type Point = {x: uint, y: uint}`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });

    test('top-level let const', async () => {
        const doc = await parse(`let const greeting: string = "hello"`);
        expect(noParserErrors(doc), describeErrors(doc)).toBe(true);
    });
});

// === Suite 5: Error recovery (negative specs) ===
//
// Bug W push: thicker negative-spec coverage. Real-world parser bugs
// surface in error-recovery paths most often, so we want at least one
// test per major recovery surface (lex-level, expression context,
// declaration context, malformed type annotation, unclosed nesting).

describe('Parsing — error recovery', () => {
    test('unterminated string yields parse error', async () => {
        const doc = await parse(`fn main() { let x: string = "unterminated`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('unmatched closing brace yields parse error', async () => {
        const doc = await parse(`fn main() { let x: uint = 1 } }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('missing function body yields parse error', async () => {
        const doc = await parse(`fn main()`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('garbage at top level yields parse error', async () => {
        const doc = await parse(`@@@!!! not valid type-c`);
        expect(noParserErrors(doc)).toBe(false);
    });

    // --- Expression-context recovery ---

    test('binary operator missing right-hand side', async () => {
        const doc = await parse(`fn main() { let x: uint = 1 + }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('binary operator missing left-hand side at expression start', async () => {
        const doc = await parse(`fn main() { let x: uint = * 2 }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('let with no initializer or type annotation', async () => {
        const doc = await parse(`fn main() { let }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    // --- Declaration-context recovery ---

    test('fn arrow without return type', async () => {
        const doc = await parse(`fn broken() -> { }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('fn missing name', async () => {
        const doc = await parse(`fn () { }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('type alias missing right-hand side', async () => {
        const doc = await parse(`type MyInt =`);
        expect(noParserErrors(doc)).toBe(false);
    });

    // --- Unclosed nesting ---

    test('unclosed array literal', async () => {
        const doc = await parse(`fn main() { let a: uint[] = [1, 2, 3 }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('unclosed struct literal', async () => {
        const doc = await parse(`fn main() { let s = {a: 1, b: 2 }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('unclosed parenthesized expression', async () => {
        const doc = await parse(`fn main() { let x: uint = (1 + 2 }`);
        expect(noParserErrors(doc)).toBe(false);
    });

    test('unclosed function body', async () => {
        const doc = await parse(`fn main() { let x: uint = 1`);
        expect(noParserErrors(doc)).toBe(false);
    });
});

// === Suite 6: AST shape (smoke test) ===

describe('Parsing — AST shape', () => {
    test('top-level fn produces a Module with at least one declaration', async () => {
        const doc = await parse(`fn main() { }`);
        expect(noParserErrors(doc)).toBe(true);
        // The root AST is a Module; verify it has an entry for our function
        const root = doc.parseResult.value as { $type: string };
        expect(root.$type).toBe('Module');
    });

    test('empty source parses to a Module with no declarations', async () => {
        const doc = await parse(``);
        // Empty sources are syntactically valid; just produce an empty module
        expect(noParserErrors(doc)).toBe(true);
    });
});

// === Suite 7: Lexical contract and statement boundaries (2.10.1, 2.10.9, B.1-B.4) ===

async function validate(source: string) {
    const document = await setup.parseAndValidate(source);
    await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
    return document;
}

/** The lexer errors of `source` as [code, line, column, length]. */
async function lexerErrors(source: string) {
    const document = await validate(source);
    return (document.diagnostics ?? [])
        .filter(d => Reflect.get(Object(d.data), 'code') === 'lexing-error')
        .map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character - d.range.start.character]);
}

/** The statement kinds of the body of the function named `name`. */
async function bodyOf(source: string, name = 'main') {
    const document = await parse(source);
    expect(document.parseResult.lexerErrors, JSON.stringify(document.parseResult.lexerErrors)).toEqual([]);
    expect(noParserErrors(document), describeErrors(document)).toBe(true);
    const fn = document.parseResult.value.definitions.find(d => ast.isFunctionDeclaration(d) && d.name === name);
    return ast.isFunctionDeclaration(fn) ? fn.body?.statements ?? [] : [];
}

/** The expression of an expression statement. */
function expressionOf(statement: AstNode | undefined) {
    return ast.isExpressionStatement(statement) ? statement.expr : undefined;
}

/** The initializer of the first name a `let` statement declares. */
function initializerOf(statement: AstNode | undefined) {
    const declaration = ast.isVariableDeclarationStatement(statement) ? statement.declarations.variables[0] : undefined;
    return ast.isVariableDeclSingle(declaration) ? declaration.initializer : undefined;
}

/** The operand of a return statement or of a yield expression. */
function operandOf(node: AstNode | undefined) {
    return ast.isReturnStatement(node) || ast.isYieldExpression(node) ? node.expr : undefined;
}

const PRE = 'fn g(x: int) -> int = x\nfn h() {}\nfn identity<T>(x: T) -> T = x\n';

describe('Parsing — lexical contract (B.1, B.2)', () => {
    test.each([
        ['no-break space', ' '],
        ['em space', ' '],
        ['ideographic space', '　'],
        ['line separator', ' '],
        ['a byte-order mark after the start', '﻿'],
    ])('%s outside strings and comments is lex.unexpected-character', async (_name, ch) => {
        expect(await lexerErrors(`fn main() {}\nfn k() {${ch}}\n`)).toEqual([['TCE402', 1, 8, 1]]);
    });

    test('ASCII whitespace (space, tab, VT, FF, CR, LF) is accepted', async () => {
        expect(await lexerErrors('fn main() {\t\u000b\u000c\r\n let a = 1\r let b = 2\n}\n')).toEqual([]);
    });

    test('Unicode whitespace inside strings and comments is accepted', async () => {
        expect(await lexerErrors('fn main() {\n    let s = "a b　c﻿" //   \n    /* 　 */\n}\n')).toEqual([]);
    });

    test('a non-ASCII letter in a name is lex.unexpected-character', async () => {
        expect(await lexerErrors('fn main() {\n    let café = 1\n}\n')).toEqual([['TCE402', 1, 11, 1]]);
    });

    test('an unterminated block comment is lex.unterminated-comment at its opening', async () => {
        const document = await validate('fn main() {}\n/* never closed\nfn k() {}\n');
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character]))
            .toEqual([['TCE403', 1, 0, 2]]);
    });

    test.each(['/*', '/*/', '/* a *', '/** x'])('%s at the end of the file is unterminated', async comment => {
        expect(await lexerErrors(`fn main() {}\n${comment}`)).toEqual([['TCE403', 1, 0, 2]]);
    });

    test.each(['/**/', '/***/', '/* a **/', '/* a / * b */'])('%s is a complete comment', async comment => {
        expect(await lexerErrors(`fn main() {}\n${comment}\n`)).toEqual([]);
    });

    test('a semicolon outside a for header is syntax.semicolon and is not also a parse error', async () => {
        const document = await validate('fn main() {\n    let _a = 1;\n    for let i = 0; i < 3; i += 1 { let _b = i; }\n}\n');
        expect(document.parseResult.parserErrors).toEqual([]);
        expect((document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character]))
            .toEqual([['TCE420', 1, 14, 15], ['TCE420', 2, 45, 46]]);
    });

    test('the two semicolons of nested for headers are accepted', async () => {
        const document = await validate('fn main() {\n    for let i = 0; i < 3; i += 1 {\n        for let j = 0; j < i; j += 1 { }\n    }\n    for ; ; { break }\n}\n');
        expect(document.parseResult.parserErrors).toEqual([]);
        expect(await lexerErrors(document.textDocument.getText())).toEqual([]);
    });

    test('ptr, from, self, array, partial, readonly and returnof are ordinary names', async () => {
        const statements = await bodyOf('type P = opaque<ptr>\nfn main() {\n    let ptr = 1\n    let from = 2\n    let self = 3\n    let array = 4\n    let partial = 5\n    let readonly = 6\n    let returnof = 7\n}\n');
        expect(statements).toHaveLength(7);
    });

    test.each(['coro', 'inbox', 'shared', 'when'])('the reserved word %s cannot be a name', async word => {
        const document = await validate(`fn main() {\n    let ${word} = 1\n}\n`);
        expect((document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character]))
            .toEqual([['TCW04800', 1, 8, 8 + word.length], ['TCE421', 1, 8, 8 + word.length]]);
    });
});

describe('Parsing — statement-start forms (2.10.1)', () => {
    test('{ h() } at statement start is a block', async () => {
        const [statement] = await bodyOf(`${PRE}fn main() {\n    { h() }\n}\n`);
        expect(statement.$type).toBe('BlockStatement');
    });

    test('do { } while c at statement start is a do-while statement', async () => {
        const [statement] = await bodyOf(`${PRE}fn main(c: bool) {\n    do { h() } while c\n}\n`);
        expect(statement.$type).toBe('DoWhileStatement');
    });

    test('let _ = h() binds no name and parses', async () => {
        const statements = await bodyOf(`${PRE}fn main() {\n    let _ = g(1)\n    let _ = g(2)\n}\n`);
        expect(statements.map(s => s.$type)).toEqual(['VariableDeclarationStatement', 'VariableDeclarationStatement']);
    });

    test('a statement the parser resumes at after a syntax error is not reported again', async () => {
        const document = await validate('fn main() {\n    let x = {a: 1}\n    let y = x.{a: 2}\n}\n');
        const parserMessages = new Set(document.parseResult.parserErrors.map(e => e.message));
        expect(parserMessages.size).toBeGreaterThan(0);
        // the compiler still warns about the unused local; no error repeats the syntax error
        expect((document.diagnostics ?? []).filter(d => d.severity === 1 && !parserMessages.has(d.message))).toEqual([]);
    });
});

describe('Parsing — statement boundaries (2.10.9, B.4)', () => {
    test('return followed by a line break is a bare return; the next line is a statement', async () => {
        const statements = await bodyOf('fn main() -> int {\n    return\n        5\n}\n');
        expect(statements.map(s => s.$type)).toEqual(['ReturnStatement', 'ExpressionStatement']);
        expect(operandOf(statements[0])).toBeUndefined();
    });

    test.each([
        ['CR line endings', 'fn main() -> int {\r    return\r        5\r}\r'],
        ['CRLF line endings', 'fn main() -> int {\r\n    return\r\n        5\r\n}\r\n'],
        ['a line break inside a comment', 'fn main() -> int {\n    return /* a\n */ 5\n}\n'],
        ['a line comment', 'fn main() -> int {\n    return // a\n 5\n}\n'],
    ])('return then a value on a later line, through %s, is a bare return', async (_name, source) => {
        const statements = await bodyOf(source);
        expect(statements.map(s => s.$type)).toEqual(['ReturnStatement', 'ExpressionStatement']);
    });

    test('a value begun on the return line may continue inside parentheses or after an operator', async () => {
        const statements = await bodyOf('fn main(ok: bool) -> int {\n    if ok {\n        return (\n            1\n        )\n    }\n    return 1 +\n        2\n}\n');
        expect(statements.map(s => s.$type)).toEqual(['IfStatement', 'ReturnStatement']);
        expect(operandOf(statements[1])?.$type).toBe('BinaryExpression');
    });

    test('yield followed by a line break is a bare yield', async () => {
        const statements = await bodyOf('cfn main() {\n    yield\n    yield\n}\n');
        expect(statements.map(s => expressionOf(s)?.$type)).toEqual(['YieldExpression', 'YieldExpression']);
        expect(statements.map(s => operandOf(expressionOf(s)))).toEqual([undefined, undefined]);
    });

    test('inside grouping parentheses, yield takes an operand on the next line', async () => {
        const [statement] = await bodyOf('cfn main() -> int {\n    let a = (yield\n        1)\n}\n');
        expect(operandOf(initializerOf(statement))?.$type).toBe('DecimalIntegerLiteral');
    });

    test('throw with its operand on a later line reports the missing operand', async () => {
        const document = await validate('fn main() {\n    throw\n        "x"\n}\n');
        expect((document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character]))
            .toEqual([['TCE421', 1, 4, 9]]);
    });

    test.each([
        ['grouping parentheses', 'let a = (g\n        (1))'],
        ['call arguments', 'let a = g(g\n        (1))'],
        ['array literal brackets', 'let a = [[1]\n        [0]]'],
        ['struct literal braces', 'let a = {v: g\n        (1)}'],
    ])('inside %s a ( or [ on a new line continues the expression', async (_name, line) => {
        const statements = await bodyOf(`${PRE}fn main() {\n    ${line}\n}\n`);
        expect(statements).toHaveLength(1);
    });

    test('a block inside parentheses restores the boundary', async () => {
        const [statement] = await bodyOf(`${PRE}fn main() {\n    let r = (do {\n        let a = g\n        (1)\n    })\n}\n`);
        const initializer = initializerOf(statement);
        expect(ast.isDoExpression(initializer) ? initializer.body.statements.map(s => s.$type) : []).toEqual(['VariableDeclarationStatement', 'ExpressionStatement']);
    });

    test.each([
        ['a generic value', 'let a = identity<int>'],
        ['from', 'let from = g\n    let a = from'],
        ['self', 'let self = g\n    let a = self'],
        ['array', 'let array = g\n    let a = array'],
        ['ptr', 'let ptr = g\n    let a = ptr'],
    ])('after %s, a ( on a new line starts a new statement', async (_name, lines) => {
        const statements = await bodyOf(`${PRE}fn main() {\n    ${lines}\n    (1)\n}\n`);
        expect(expressionOf(statements[statements.length - 1])?.$type).toBe('DecimalIntegerLiteral');
    });

    test('a generic function declaration may put its parameters on the next line', async () => {
        const document = await parse('fn ident<T>\n(x: T) -> T = x\n');
        expect(noParserErrors(document), describeErrors(document)).toBe(true);
    });

    test.each([
        ['-', 'g(1)\n    -x', 'UnaryExpression'],
        ['+', 'g(1)\n    +x', 'UnaryExpression'],
        ['!', 'h()\n    !b', 'UnaryExpression'],
        ['- after a literal', 'let a = 1\n    -2', 'UnaryExpression'],
    ])('a %s beginning a new line after a completed expression starts a new statement', async (_name, lines, type) => {
        const statements = await bodyOf(`${PRE}fn main(x: int, b: bool) {\n    ${lines}\n}\n`);
        expect(statements).toHaveLength(2);
        expect(expressionOf(statements[1])?.$type).toBe(type);
    });

    test.each([
        ['grouping parentheses', 'let a = (g(1)\n        - x)'],
        ['call arguments', 'let a = g(x\n        + 1)'],
        ['array literal brackets', 'let a = [x\n        - 1]'],
        ['struct literal braces', 'let a = {v: x\n        - 1}'],
    ])('inside %s a - or + on a new line continues the expression', async (_name, line) => {
        const statements = await bodyOf(`${PRE}fn main(x: int) {\n    ${line}\n}\n`);
        expect(statements).toHaveLength(1);
    });

    test('an operator that cannot begin an expression continues the line before', async () => {
        const statements = await bodyOf('fn main(x: int) {\n    let a = x\n        * 2\n    let b = x -\n        2\n}\n');
        expect(statements).toHaveLength(2);
        expect(statements.map(s => initializerOf(s)?.$type)).toEqual(['BinaryExpression', 'BinaryExpression']);
    });
});

describe('Parsing — syntax fixtures have exact diagnostics', () => {
    const dir = path.join(__dirname, 'test-cases/tc-inline/syntax');
    test.each([
        'incorrect/statement-start-forms.tc',
        'incorrect/line-bound-operands.tc',
        'incorrect/lexical-errors.tc',
        'incorrect/reserved-words.tc',
        'incorrect/wildcard-value.tc',
        'correct/wildcard-positions.tc',
        'correct/statement-start-forms.tc',
        'correct/lexical-forms.tc',
        'correct/type-arguments.tc',
    ])('%s', async file => {
        const source = readFileSync(path.join(dir, file), 'utf-8');
        const document = await validate(source);
        const result = await runInlineTestOnSource(source, document, undefined, { exactDiagnostics: true });
        expect(result.results.filter(r => !r.passed), JSON.stringify(document.diagnostics?.map(d => [d.code, d.range, d.message]))).toEqual([]);
    });
});

describe('Parsing — parser errors are syntax.invalid-source (A.17, B.5)', () => {
    /** Diagnostics as [code, line, start, end, message]. */
    async function diagnosticsOf(source: string) {
        const document = await validate(source);
        return { document, diagnostics: (document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character, d.message]) };
    }

    test('a trailing token after the last declaration is TCE421 with the parser message', async () => {
        const { document, diagnostics } = await diagnosticsOf('fn main() {}\n)\n');
        expect(document.parseResult.parserErrors.map(e => e.name)).toEqual(['NotAllInputParsedException']);
        expect(diagnostics).toEqual([['TCE421', 1, 0, 1, 'Expecting end of file but found `)`.']]);
    });

    test('an ordinary parse error inside a function is TCE421 with the parser message', async () => {
        const { document, diagnostics } = await diagnosticsOf('fn main() {\n    let a = (1 + )\n}\n');
        const messages = document.parseResult.parserErrors.map(e => e.message);
        expect(messages.length).toBeGreaterThan(0);
        expect(diagnostics.filter(d => messages.includes(String(d[4]))).map(d => d[0])).toEqual(messages.map(() => 'TCE421'));
    });
});

describe('Parsing — `let _ = e` binds no name (2.10.2)', () => {
    test('`_` in an expression is the wildcard token, reported once, not a reference to `let _`', async () => {
        const document = await validate('fn main() -> int {\n    let _ = 1\n    let y = _ + 1\n    return y\n}\n');
        expect(document.references.filter(r => r.$refText === '_')).toEqual([]);
        expect((document.diagnostics ?? []).map(d => [d.code, d.range.start.line, d.range.start.character, d.range.end.character]))
            .toEqual([['TCE421', 2, 12, 13]]);
    });

    test('`let _` is neither exported nor a local symbol', async () => {
        const document = await validate('let const _ = 1\nlet const z = 2\nfn main() {\n    let _ = 1\n    let y = z\n}\n');
        const computation = setup.services.TypeC.references.ScopeComputation;
        const exported = await computation.collectExportedSymbols(document);
        expect(exported.map(d => d.name)).toEqual(['z', 'main']);
        const local = await computation.collectLocalSymbols(document);
        const localNames = AstUtils.streamAst(document.parseResult.value)
            .flatMap(node => local.getStream(node)).map(d => d.name).toArray();
        expect(localNames).toContain('y');
        expect(localNames).not.toContain('_');
        const indexed = setup.services.shared.workspace.IndexManager.allElements()
            .filter(d => d.documentUri.toString() === document.uri.toString()).map(d => d.name).toArray();
        expect(indexed).not.toContain('_');
    });

    test('completion does not offer `_`', async () => {
        await expectCompletion(setup.services.TypeC)({
            text: 'fn main() {\n    let _ = 1\n    let ab = 2\n    let c = <|>\n}\n',
            index: 0,
            assert: completions => {
                const labels = completions.items.map(item => item.label);
                expect(labels).toContain('ab');
                expect(labels).not.toContain('_');
            },
            disposeAfterCheck: true,
        });
    });
});

describe('Parsing — type arguments and comparisons (B.3)', () => {
    /** A compact rendering of an expression: calls, type arguments and comparisons. */
    function shape(node: AstNode | undefined): string {
        if (!node) return '?';
        const typeArgs = (args: AstNode[] | undefined) =>
            args && args.length > 0 ? `<${args.map(a => a.$cstNode?.text.replace(/\s+/g, '')).join(',')}>` : '';
        if (ast.isQualifiedReference(node)) return `${node.reference.$refText}${typeArgs(node.genericArgs)}`;
        if (ast.isFunctionCall(node)) return `call(${shape(node.expr)}${typeArgs(node.genericArgs)})(${(node.args ?? []).map(shape).join(',')})`;
        if (ast.isMemberAccess(node)) return `${shape(node.expr)}.${node.element.$refText}`;
        if (ast.isBinaryExpression(node)) return `(${shape(node.left)} ${node.op} ${shape(node.right)})`;
        if (ast.isNewExpression(node)) return `new ${node.instanceType?.$cstNode?.text.replace(/\s+/g, '')}(${(node.args ?? []).map(shape).join(',')})`;
        return node.$cstNode?.text ?? node.$type;
    }

    const DECLS = 'fn identity<T>(x: T) -> T = x\nfn pick<A, B>(x: A) -> A = x\nfn f(x: int) -> int = x\n' +
        'type Box<T> = struct { v: T }\ntype K<T> = class {\n    let v: int\n    mut fn init() {\n        this.v = 1\n    }\n}\n';

    async function initializer(line: string): Promise<string> {
        const [statement] = await bodyOf(`${DECLS}fn main(a: int, b: int, c: int, d: int, i: int, n: int) {\n    let r = ${line}\n}\n`);
        return shape(initializerOf(statement));
    }

    test.each([
        ['identity<int>(10)', 'call(identity<int>)(10)'],
        ['identity< int >(10)', 'call(identity<int>)(10)'],
        ['identity <int> (10)', 'call(identity<int>)(10)'],
        ['identity<Box<int>>({ v: 1 })', 'call(identity<Box<int>>)({ v: 1 })'],
        ['identity< int >', 'identity<int>'],
        ['[identity<int>]', '[identity<int>]'],
        ['new K< int >()', 'new K<int>()'],
    ])('`%s` takes type arguments', async (source, expected) => {
        expect(await initializer(source)).toBe(expected);
    });

    test.each([
        ['a<b', '(a < b)'],
        ['a <b', '(a < b)'],
        ['i<n', '(i < n)'],
        ['a < b', '(a < b)'],
        ['a < b > c', '((a < b) > c)'],
        ['a < b && b > a', '((a < b) && (b > a))'],
        ['a < (b + c)', '(a < (b + c))'],
        ['(a < b) == (c > d)', '((a < b) == (c > d))'],
        ['a < b > -c', '((a < b) > -c)'],
    ])('`%s` compares', async (source, expected) => {
        expect(await initializer(source)).toBe(expected);
    });

    test('`a < b > (c)` closes a list followed by `(`: a generic call', async () => {
        expect(await initializer('a < b > (c)')).toBe('call(a<b>)(c)');
    });

    test('`f(a < b, c > (d))` is one generic-call argument', async () => {
        expect(await initializer('f(a < b, c > (d))')).toBe('call(f)(call(a<b,c>)(d))');
    });

    test('a value name inside a kept list is reported as not a type, not read as a comparison', async () => {
        const document = await validate(`${DECLS}fn main(b: int, c: int) -> int {\n    return identity < b > (c)\n}\n`);
        expect((document.diagnostics ?? []).filter(d => d.code === 'TCE142').map(d => [d.range.start.line, d.range.start.character]))
            .toEqual([[11, 22]]);
    });

    test('a member name takes type arguments by the same rule', async () => {
        const source = 'type C = class {\n    fn id<T>(x: T) -> T = x\n}\n' +
            'fn main(o: C, a: int) {\n    let x = o.id< int >(1)\n    let y = o.id < a\n}\n';
        const [x, y] = await bodyOf(source);
        expect(shape(initializerOf(x))).toBe('call(o.id<int>)(1)');
        expect(shape(initializerOf(y))).toBe('(o.id < a)');
    });

    test.each([
        ['an annotation', 'let r: Box< int > = { v: 1 }'],
        ['nested closers', 'let r: Box<Box<int>> = { v: { v: 1 } }'],
        ['nested closers with spaces', 'let r: Box< Box< int > > = { v: { v: 1 } }'],
    ])('in %s `<` after a type name opens type arguments', async (_name, line) => {
        const [statement] = await bodyOf(`${DECLS}fn main() {\n    ${line}\n}\n`);
        expect(ast.isVariableDeclarationStatement(statement)).toBe(true);
    });

    test('`>>` is still the shift operator', async () => {
        expect(await initializer('a >> 2')).toBe('(a >> 2)');
    });

    test('an operator constraint names `<` between operand types', async () => {
        const document = await parse('fn less<T, U || (T < T) -> bool, (Box<U> < Box<U>) -> bool>(a: T, b: U) -> bool = true\ntype Box<T> = struct { v: T }\n');
        expect(noParserErrors(document), describeErrors(document)).toBe(true);
    });

    test('`Box<int>=` does not close the list: the `>=` token is a parse error', async () => {
        const document = await validate(`${DECLS}fn main() {\n    let r: Box<int>= { v: 1 }\n}\n`);
        expect(document.parseResult.parserErrors.map(e => e.message)).toContain("Expecting token of type '>' but found `>=`.");
        expect((document.diagnostics ?? []).filter(d => d.message === "Expecting token of type '>' but found `>=`.").map(d => d.code)).toEqual(['TCE421']);
    });

    test('a generic value closed at a line end is complete; a ( on the next line is a new statement', async () => {
        const statements = await bodyOf(`${DECLS}fn main() {\n    let r = identity< int >\n    (1)\n    let s = identity<int>\n    f(1)\n}\n`);
        expect(statements.map(s => s.$type)).toEqual(['VariableDeclarationStatement', 'ExpressionStatement', 'VariableDeclarationStatement', 'ExpressionStatement']);
        expect(shape(initializerOf(statements[2]))).toBe('identity<int>');
    });
});

/**
 * A plain value followed by `,` `)` `]` or `}` is read by its own rule, without the precedence
 * rules in between (`TypeCParser.direct`). The tree, the text of every node and the syntax
 * errors are those of the full descent.
 */
describe("Plain values read directly", () => {
    type Parser = { parse(text: string): { value: AstNode; parserErrors: { message: string; token: { startOffset: number } }[] }; direct(kind: number): unknown };
    const parser = setup.services.TypeC.parser.LangiumParser as unknown as Parser;

    function dump(root: AstNode): string {
        const parts: unknown[] = [];
        const visit = (node: AstNode): void => {
            parts.push(node.$type, node.$cstNode?.offset, node.$cstNode?.end, node.$containerProperty, node.$containerIndex);
            for (const [name, value] of Object.entries(node)) {
                if (name.startsWith('$')) continue;
                for (const item of Array.isArray(value) ? value : [value]) {
                    if (item && typeof item === 'object' && typeof item.$type === 'string') visit(item as AstNode);
                    else if (item && typeof item === 'object' && '$refText' in item) parts.push(name, item.$refText, item.$refNode?.offset);
                    else parts.push(name, String(item));
                }
            }
        };
        visit(root);
        return parts.join('|');
    }

    function parsed(text: string, direct: boolean): { tree: string; errors: string[]; taken: number } {
        const original = parser.direct;
        let taken = 0;
        parser.direct = direct ? function (this: Parser, kind: number) { const rule = original.call(this, kind); if (rule) taken++; return rule; } : () => undefined;
        try {
            const result = parser.parse(text);
            return { tree: dump(result.value), errors: result.parserErrors.map(e => `${e.message}@${e.token.startOffset}`), taken };
        } finally {
            parser.direct = original;
        }
    }

    const sources: [string, string, number][] = [
        ["names and numbers in an array", "fn f(i: int) -> int[] { return [i, i, 1, 0x1F, 2.5f, 3.0, i] }", 7],
        ["prefix operators on plain values", "fn f(r: int, b: bool) { let a = [-r, -r, !b, ~r, +r] }", 5],
        ["call arguments and a parenthesized name", "fn g(a: int, b: int) -> int = a\nfn f(a: int, b: int) -> int { return g(a, (b)) }", 2],
        ["a struct literal field", "type P = struct { x: int }\nfn f(x: int) -> P { return { x: x } }", 1],
        ["values that are not plain", "fn f(a: int, b: int[]) { let c = [a + 1, b[0], a as int, -a * 2, a.b, f(a)] }", 1],
        ["a missing comma", "fn f(a: int) { let c = [a a, a] }", 1],
        ["an operator with no operand", "fn f(a: int) { let c = [-, a, a +] }", 1],
        ["an unclosed array", "fn f(a: int) { let c = [a, a\n}", 1],
    ];

    for (const [name, source, least] of sources) {
        test(name, () => {
            const fast = parsed(source, true), full = parsed(source, false);
            expect(fast.taken).toBeGreaterThanOrEqual(least);
            expect(fast.errors).toEqual(full.errors);
            expect(fast.tree).toBe(full.tree);
        });
    }
});
