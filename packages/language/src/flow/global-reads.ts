/**
 * What a global's initializer reads (spec 2.4.2): the globals it names, and every global read
 * by a function, method or `init` it mentions, through the functions those mention. A call
 * through an interface method is not followed.
 */

import { AstNode, AstUtils } from 'langium';
import * as ast from '../generated/ast.js';

/** A `let` written at module or namespace level. */
export function isGlobalDeclaration(node: AstNode | undefined): node is ast.VariableDeclSingle {
    if (!ast.isVariableDeclSingle(node)) return false;
    const statement = node.$container?.$container;
    return ast.isVariableDeclarationStatement(statement) &&
        (ast.isModule(statement.$container) || ast.isNamespaceDecl(statement.$container));
}

/** A module-level `let`: of one name, or a destructuring whose names share one initializer. */
export type GlobalUnit = ast.VariableDeclSingle | ast.VariableDeclArrayDestructuring | ast.VariableDeclStructDestructuring | ast.VariableDeclTupleDestructuring;

/** The module-level `let` that declares a name, a destructured name too; undefined for anything else. */
export function globalUnitOf(node: AstNode | undefined): GlobalUnit | undefined {
    if (isGlobalDeclaration(node)) return node;
    const decl = ast.isDestructuringElement(node) ? node.$container : node;
    if (!(ast.isVariableDeclArrayDestructuring(decl) || ast.isVariableDeclStructDestructuring(decl) || ast.isVariableDeclTupleDestructuring(decl))) return undefined;
    const statement = decl.$container?.$container;
    return ast.isVariableDeclarationStatement(statement) && (ast.isModule(statement.$container) || ast.isNamespaceDecl(statement.$container))
        ? decl : undefined;
}

/** The name a global unit is reported by: its own, or the first it destructures. */
export function globalUnitName(unit: GlobalUnit): string {
    return ast.isVariableDeclSingle(unit) ? unit.name : unit.elements[0]?.name ?? '';
}

type Body = ast.FunctionDeclaration | ast.ClassMethod | ast.ClassType;

export class GlobalReads {
    private readonly reads = new Map<GlobalUnit, Map<GlobalUnit, AstNode>>();
    private readonly bodyReads = new Map<Body, Set<GlobalUnit>>();

    /** The globals `global`'s initializer reads, each with the node of the initializer that leads to it. */
    of(global: GlobalUnit): ReadonlyMap<GlobalUnit, AstNode> {
        let found = this.reads.get(global);
        if (found) return found;
        found = new Map();
        this.reads.set(global, found);
        const result = found;
        const visit = (node: AstNode, mention: AstNode | undefined): void => {
            for (const [target, at] of this.mentions(node)) {
                const root = mention ?? at;
                if (!isBody(target)) {
                    if (!result.has(target)) result.set(target, root);
                } else {
                    for (const read of this.ofBody(target)) if (!result.has(read)) result.set(read, root);
                }
            }
        };
        if (global.initializer) visit(global.initializer, undefined);
        return result;
    }

    /** Whether `from`'s initializer reads `to`, directly or through other globals. */
    reaches(from: GlobalUnit, to: GlobalUnit): boolean {
        const seen = new Set<GlobalUnit>();
        const stack: GlobalUnit[] = [from];
        while (stack.length > 0) {
            const current = stack.pop()!;
            for (const next of this.of(current).keys()) {
                if (next === to) return true;
                if (!seen.has(next)) { seen.add(next); stack.push(next); }
            }
        }
        return false;
    }

    private ofBody(start: Body): Set<GlobalUnit> {
        const cached = this.bodyReads.get(start);
        if (cached) return cached;
        const result = new Set<GlobalUnit>();
        const seen = new Set<Body>([start]);
        const stack: Body[] = [start];
        while (stack.length > 0) {
            const body = stack.pop()!;
            for (const [target] of this.mentions(body)) {
                if (!isBody(target)) result.add(target);
                else if (!seen.has(target)) { seen.add(target); stack.push(target); }
            }
        }
        this.bodyReads.set(start, result);
        return result;
    }

    /** Globals and bodies named under `root`, with the node that names them; a class means its `init`s. */
    private mentions(root: AstNode): [GlobalUnit | Body, AstNode][] {
        const found: [GlobalUnit | Body, AstNode][] = [];
        const collect = (top: AstNode) => {
            for (const node of AstUtils.streamAst(top)) {
                const target = this.target(node);
                if (target) found.push([target, node]);
            }
        };
        if (ast.isClassType(root)) {
            for (const method of root.methods) if (method.method?.names.includes('init')) found.push([method, method]);
            for (const attr of root.attributes) if (attr.initializer && !attr.isStatic) collect(attr.initializer);
        } else {
            collect(root);
        }
        return found;
    }

    private target(node: AstNode): GlobalUnit | Body | undefined {
        let ref: AstNode | undefined;
        if (ast.isQualifiedReference(node)) ref = node.reference?.ref;
        else if (ast.isMemberAccess(node)) ref = node.element?.ref;
        else if (ast.isNewExpression(node)) {
            const type = node.instanceType;
            const decl = ast.isReferenceType(type) ? type.field?.ref : undefined;
            const definition = ast.isTypeDeclaration(decl) ? decl.definition : undefined;
            return ast.isClassType(definition) ? definition : undefined;
        }
        if (ast.isMethodHeader(ref)) ref = ref.$container;
        const unit = globalUnitOf(ref);
        if (unit) return unit;
        if (ast.isFunctionDeclaration(ref) || ast.isClassMethod(ref)) return ref;
        return undefined;
    }
}

function isBody(node: GlobalUnit | Body): node is Body {
    return ast.isFunctionDeclaration(node) || ast.isClassMethod(node) || ast.isClassType(node);
}
