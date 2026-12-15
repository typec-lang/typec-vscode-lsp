import { AstUtils, GrammarUtils, type AstNode, type CstNode, type LangiumDocument } from 'langium';
import * as ast from '../src/generated/ast.js';
import { Sems } from '../src/operations/sem.js';
import type { TypeCServices } from '../src/type-c-module.js';
import { isFunctionType, isTypeGuardType, type TypeDescription } from '../src/typing/type-c-types.js';

/**
 * The `@Type` probes of the compiler's checker corpus, checked the way the compiler's
 * harness checks them (`tc_conform.c`): `@Type(name): T` on line L states the type of the
 * binding `name` on line L + 1, `@Type(T)` that some binding or declaration on line L + 1 has
 * type T. The compiler records a type for each declaration (a `let`, a destructured name, a
 * pattern or iteration binding, an attribute, a function: its signature with the parameter
 * names, then its result) and for each read of a binding (the narrowed type; the last read on a
 * line wins and replaces a record of that name there). A named probe takes the first record of
 * its name. The types are written as the compiler writes them (`tc_sem_to_string`).
 */

export interface Probe {
    /** 1-based line of the annotation. */
    line: number;
    /** The binding named, or undefined for a probe by line. */
    name?: string;
    expected: string;
}

export interface ProbeResult {
    probe: Probe;
    /** The type the server gives, or undefined when nothing on the line is recorded. */
    got?: string;
    same: boolean;
}

/** The probes of a source, as `parse_annos` reads them: one annotation per line; a probe without a name is not counted. */
export function parseProbes(source: string): Probe[] {
    const probes: Probe[] = [];
    source.split('\n').forEach((text, index) => {
        for (let k = 0; k + 1 < text.length; k++) {
            if (text[k] !== '@') continue;
            const rest = text.slice(k + 1);
            if (rest.startsWith('NoError') || rest.startsWith('NoWarn') || rest.startsWith('Error') || rest.startsWith('Warn') || rest.startsWith('Info')) return;
            if (!rest.startsWith('Type')) continue;
            let c = 4;
            let name = '';
            if (rest[c] === '(') {
                const close = rest.indexOf(')', c);
                name = rest.slice(c + 1, close < 0 ? undefined : close).slice(0, 63);
                c = close < 0 ? rest.length : close + 1;
            }
            const expected = rest.slice(c).replace(/^[: ]*/, '').trimEnd().slice(0, 159);
            if (!name) return;
            probes.push(expected ? { line: index + 1, name, expected } : { line: index + 1, expected: name });
            return;
        }
    });
    return probes;
}

interface TypeRecord { name: string; text: string }

/** The records of one line (1-based), in the order the compiler makes them. */
export function lineRecords(services: TypeCServices, document: LangiumDocument, line: number): TypeRecord[] {
    const provider = services.typing.TypeProvider;
    const sems = new Sems(services, true);
    const text = (t: TypeDescription) => sems.text(t);
    const typeOf = (n: AstNode) => {
        try { return provider.getType(n); } catch { return undefined; }
    };
    const onLine = (n: CstNode | undefined) => !!n && n.range.start.line + 1 === line;
    const nameNode = (n: AstNode) => GrammarUtils.findNodeForProperty(n.$cstNode, 'name');
    // events: [offset, kind, record]; a declaration is recorded after what its initializer reads
    const events: { at: number; use: boolean; record: TypeRecord }[] = [];
    for (const n of AstUtils.streamAst(document.parseResult.value)) {
        if (ast.isQualifiedReference(n)) {
            const target = n.reference?.ref;
            const binding = ast.isVariableDeclaration(target) || ast.isFunctionParameter(target) || ast.isIteratorVar(target) ||
                ast.isDestructuringElement(target) || ast.isVariablePattern(target) || ast.isSelectRecvVar(target) || ast.isWhenBinder(target);
            const cst = n.reference?.$refNode;
            if (!binding || !onLine(cst)) continue;
            const t = typeOf(n);
            if (t) events.push({ at: cst!.offset, use: true, record: { name: n.reference.$refText, text: text(t) } });
            continue;
        }
        const named = ast.isVariableDeclSingle(n) || ast.isDestructuringElement(n) || ast.isIteratorVar(n) ||
            (ast.isVariablePattern(n) && !provider.isTypePattern(n)) || ast.isClassAttributeDecl(n) || ast.isFunctionDeclaration(n);
        if (!named) continue;
        const cst = nameNode(n);
        const name = (n as { name?: string }).name;
        if (!name || !onLine(cst)) continue;
        const t = typeOf(n);
        if (!t) continue;
        if (ast.isFunctionDeclaration(n)) {
            events.push({ at: cst!.offset, use: false, record: { name, text: signature(n, t, text) } });
            if (isFunctionType(t)) events.push({ at: cst!.offset, use: false, record: { name, text: text(t.returnType) } });
            continue;
        }
        const end = ast.isVariableDeclSingle(n) ? n.$cstNode!.end : cst!.offset;
        events.push({ at: end, use: false, record: { name, text: text(t) } });
    }
    events.sort((a, b) => a.at - b.at);
    const records: TypeRecord[] = [];
    for (const e of events) {
        const known = e.use ? records.find(r => r.name === e.record.name) : undefined;
        if (known) known.text = e.record.text;
        else records.push({ ...e.record });
    }
    return records;
}

/** `fn<T>(name: T, …) -> R` as the compiler writes a function's record (`format_fn_display`). */
function signature(fn: ast.FunctionDeclaration, type: TypeDescription, text: (t: TypeDescription) => string): string {
    if (!isFunctionType(type)) return text(type);
    const generics = fn.genericParameters?.length ? `<${fn.genericParameters.map(g => g.name).join(', ')}>` : '';
    const params = type.parameters.map(p => `${p.name}: ${text(p.type)}`).join(', ');
    const result = isTypeGuardType(type.returnType) ? `${type.returnType.parameterName} is ${text(type.returnType.guardedType)}` : text(type.returnType);
    return `${fn.fnType === 'cfn' ? 'cfn' : 'fn'}${generics}(${params}) -> ${result}`;
}

/** Each probe of a document against the records of its line, as the compiler's harness matches them. */
export function checkProbes(services: TypeCServices, document: LangiumDocument, source: string): ProbeResult[] {
    return parseProbes(source).map(probe => {
        const records = lineRecords(services, document, probe.line + 1);
        if (probe.name !== undefined) {
            const record = records.find(r => r.name === probe.name);
            return { probe, got: record?.text, same: record?.text === probe.expected };
        }
        const record = records.find(r => r.text === probe.expected) ?? records[0];
        return { probe, got: record?.text, same: record?.text === probe.expected };
    });
}
