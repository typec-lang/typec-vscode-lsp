import { AstNode } from "langium";
import * as ast from "../generated/ast.js";

/**
 * Type declarations in error (2.3.3): a definition that comes back to its own name
 * (type.alias-cycle) and a type that holds itself flat (type.infinite). Read on the syntax
 * only, so the type provider may ask while it types: a declaration in error is an error type
 * wherever it is used.
 */

/** Whether a declaration is on an alias cycle or holds itself flat. */
export function declaredInError(decl: ast.TypeDeclaration): boolean {
    return isOnAliasCycle(decl) || flatHolds(decl).get(decl)?.has(decl) === true;
}

/**
 * The type declaration a definition names directly, through a plain or
 * namespace-qualified reference (generic arguments are not followed).
 */
export function aliasTarget(definition: ast.DataType | undefined, depth = 0): ast.TypeDeclaration | undefined {
    if (ast.isConstType(definition)) return aliasTarget(definition.baseType, depth);
    if (!ast.isReferenceType(definition)) return undefined;
    const target = definition.field?.ref;
    if (!ast.isTypeDeclaration(target)) return undefined;
    // `Id<X>` with `type Id<T> = T` stands for X itself
    const inner = ast.isConstType(target.definition) ? target.definition.baseType : target.definition;
    if (depth < 16 && ast.isReferenceType(inner) && ast.isGenericType(inner.field?.ref) && inner.field.ref.$container === target) {
        const arg = definition.genericArgs[target.genericParameters.indexOf(inner.field.ref)];
        if (arg) return aliasTarget(arg, depth + 1) ?? (ast.isReferenceType(arg) && ast.isTypeDeclaration(arg.field?.ref) ? arg.field.ref : undefined);
    }
    return target;
}

/** Whether following a declaration's plain references comes back to it. */
export function isOnAliasCycle(node: ast.TypeDeclaration): boolean {
    const visited = new Set<ast.TypeDeclaration>();
    let target = aliasTarget(node.definition);
    while (target && !visited.has(target)) {
        if (target === node) return true;
        visited.add(target);
        target = aliasTarget(target.definition);
    }
    return false;
}

/**
 * For each declaration reachable from `start`, the declarations and own type
 * parameters it holds flat, transitively. Computed as a least fixpoint over a
 * finite set of declarations and parameters, so it terminates on every input,
 * polymorphic recursion included: an instance contributes what its declaration
 * holds, with the held parameters replaced by what the arguments hold.
 */
export function flatHolds(start: ast.TypeDeclaration): Map<ast.TypeDeclaration, Set<AstNode>> {
    const holds = new Map<ast.TypeDeclaration, Set<AstNode>>();
    const collect = (type: ast.DataType | undefined): void => {
        if (ast.isConstType(type)) { collect(type.baseType); return; }
        if (ast.isReferenceType(type)) {
            const target = type.field?.ref;
            if (ast.isTypeDeclaration(target) && !holds.has(target)) {
                holds.set(target, new Set());
                collect(target.definition);
            }
            type.genericArgs.forEach(collect);
        } else if (ast.isStructType(type)) {
            type.fields.forEach(field => collect(field.type));
        } else if (ast.isVariantType(type)) {
            type.constructors.forEach(c => c.params.forEach(param => collect(param.type)));
        }
    };
    holds.set(start, new Set());
    collect(start.definition);

    const aliasCycles = new Set([...holds.keys()].filter(decl => isOnAliasCycle(decl)));
    const held = (type: ast.DataType | undefined): Set<AstNode> => {
        if (ast.isConstType(type)) return held(type.baseType);
        if (ast.isReferenceType(type)) {
            const target = type.field?.ref;
            if (ast.isGenericType(target)) return new Set([target]);
            if (!ast.isTypeDeclaration(target)) return new Set();
            const result = new Set<AstNode>([target]);
            if (aliasCycles.has(target)) return result;
            for (const item of holds.get(target) ?? []) {
                if (ast.isTypeDeclaration(item)) {
                    result.add(item);
                } else if (ast.isGenericType(item) && item.$container === target) {
                    const arg = type.genericArgs[target.genericParameters.indexOf(item)];
                    held(arg).forEach(x => result.add(x));
                }
            }
            return result;
        }
        if (ast.isStructType(type)) {
            const result = new Set<AstNode>();
            type.fields.forEach(field => held(field.type).forEach(x => result.add(x)));
            return result;
        }
        if (ast.isVariantType(type)) {
            let result: Set<AstNode> | undefined;
            for (const constructor of type.constructors) {
                const own = new Set<AstNode>();
                constructor.params.forEach(param => held(param.type).forEach(x => own.add(x)));
                result = result ? new Set([...result].filter(x => own.has(x))) : own;
            }
            return result ?? new Set();
        }
        return new Set();
    };

    let changed = true;
    while (changed) {
        changed = false;
        for (const [decl, current] of holds) {
            if (aliasCycles.has(decl)) continue;
            for (const item of held(decl.definition)) {
                if (!current.has(item)) {
                    current.add(item);
                    changed = true;
                }
            }
        }
    }
    return holds;
}
