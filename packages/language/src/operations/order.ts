/**
 * The order in which the globals and static attributes of a program are initialized, as the
 * compiler's checker gives it (`assign_ranks` in `tc_chk_globals.c`): each after the globals its
 * initializer reads, through the functions, methods and `init`s it calls, and, while the
 * reads allow it, after the one written before it in its file.
 */

import { AstUtils, type AstNode, type LangiumDocument } from 'langium';
import * as ast from '../generated/ast.js';

interface Node { keys: AstNode[]; init: AstNode | undefined; reads: Set<number>; prev: number; done: boolean }

interface Owner { isGlobal(node: AstNode | undefined): boolean; documentOf(node: AstNode): LangiumDocument | undefined }

function collect(nodes: Node[], d: AstNode, top: boolean): void {
    if (ast.isNamespaceDecl(d)) { for (const s of d.definitions) collect(nodes, s, false); return; }
    if (ast.isVariableDeclarationStatement(d)) {
        for (const v of d.declarations.variables) {
            if (ast.isVariableDeclSingle(v)) { if (v.name) nodes.push({ keys: [v], init: v.initializer, reads: new Set(), prev: -1, done: false }); continue; }
            const elements = (ast.isVariableDeclArrayDestructuring(v) || ast.isVariableDeclStructDestructuring(v) || ast.isVariableDeclTupleDestructuring(v) ? v.elements : []).filter(e => e.name && e.name !== '_');
            if (elements.length) nodes.push({ keys: [v, ...elements], init: v.initializer, reads: new Set(), prev: -1, done: false });
        }
        return;
    }
    if (ast.isTypeDeclaration(d) && !d.genericParameters.length && ast.isClassType(d.definition))
        for (const a of d.definition.attributes) if (a.isStatic) nodes.push({ keys: [a], init: a.initializer, reads: new Set(), prev: -1, done: false });
    void top;
}

/** The code of a function or method, and the `init`s of the classes a `new` names. */
function bodies(node: AstNode): AstNode[] {
    const found: AstNode[] = [];
    for (const n of AstUtils.streamAst(node)) {
        let ref: AstNode | undefined;
        try {
            if (ast.isQualifiedReference(n)) ref = n.reference?.ref;
            else if (ast.isMemberAccess(n)) ref = n.element?.ref;
        } catch { ref = undefined; }
        if (ast.isMethodHeader(ref) && ast.isClassMethod(ref.$container)) ref = ref.$container;
        if (ast.isFunctionDeclaration(ref) || ast.isClassMethod(ref)) found.push(ref);
        if (ast.isNewExpression(n) && ast.isReferenceType(n.instanceType)) {
            const decl = n.instanceType.field?.ref;
            const cls = ast.isTypeDeclaration(decl) ? decl.definition : undefined;
            if (ast.isClassType(cls)) for (const m of cls.methods) {
                const required = m.method.header?.args.filter(p => !p.defaultValue).length ?? 0;
                const total = m.method.header?.args.length ?? 0;
                if (m.method.names.includes('init') && n.args.length >= required && n.args.length <= total) found.push(m);
            }
        }
    }
    return found;
}

function globalsNamed(node: AstNode, index: Map<AstNode, number>): number[] {
    const found: number[] = [];
    for (const n of AstUtils.streamAst(node)) {
        let ref: AstNode | undefined;
        try {
            if (ast.isQualifiedReference(n)) ref = n.reference?.ref;
            else if (ast.isMemberAccess(n)) ref = n.element?.ref;
        } catch { ref = undefined; }
        const g = ref ? index.get(ref) : undefined;
        if (g !== undefined) found.push(g);
    }
    return found;
}

/** The rank of each global and static attribute of the document. */
export function initOrder(_owner: Owner, document: LangiumDocument | undefined): Map<AstNode, number> {
    const ranks = new Map<AstNode, number>();
    const root = document?.parseResult.value;
    if (!ast.isModule(root)) return ranks;
    const nodes: Node[] = [];
    for (const d of root.definitions ?? []) collect(nodes, d, true);
    const index = new Map<AstNode, number>();
    nodes.forEach((n, i) => n.keys.forEach(k => index.set(k, i)));
    const fnReads = new Map<AstNode, number[]>();
    const readsOf = (fn: AstNode): number[] => {
        let r = fnReads.get(fn);
        if (!r) { r = globalsNamed(fn, index); fnReads.set(fn, r); }
        return r;
    };
    for (const n of nodes) {
        if (!n.init) continue;
        for (const g of globalsNamed(n.init, index)) n.reads.add(g);
        const seen = new Set<AstNode>(), todo = bodies(n.init);
        while (todo.length) {
            const f = todo.pop()!;
            if (seen.has(f)) continue;
            seen.add(f);
            for (const g of readsOf(f)) n.reads.add(g);
            todo.push(...bodies(f));
        }
    }
    let last = -1;
    nodes.forEach((n, i) => { n.prev = last; last = i; });
    const readsDone = (n: Node) => [...n.reads].every(r => nodes[r].done || nodes[r] === n);
    let first = 0;
    for (let rank = 0; rank < nodes.length; rank++) {
        while (nodes[first].done) first++;
        let pick = -1;
        for (let i = first; i < nodes.length && pick < 0; i++) {
            const g = nodes[i];
            if (!g.done && (g.prev < 0 || nodes[g.prev].done) && readsDone(g)) pick = i;
        }
        for (let i = first; i < nodes.length && pick < 0; i++) if (!nodes[i].done && readsDone(nodes[i])) pick = i;
        const chosen = nodes[pick < 0 ? first : pick];
        chosen.done = true;
        for (const k of chosen.keys) ranks.set(k, rank);
    }
    return ranks;
}
