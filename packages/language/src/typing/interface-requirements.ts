/**
 * Normalized interface requirements (spec 3.1.16, 3.2).
 *
 * An interface's contract is the union of its own method requirements and every
 * requirement it inherits, directly or through a join. Two requirements with a common
 * name and identical parameter types are the same requirement: when their mut flags,
 * purity and result agree they merge into one, and their alias groups merge with them,
 * transitively (`a|b` and `b|c` require one `a|b|c` method). When they disagree, the
 * combination is a conflict. Requirements whose parameter lists differ are overloads and
 * are all retained.
 *
 * The normalized set is what conformance, interface-to-interface fits and type identity
 * compare; declaration order and where a requirement was declared do not matter.
 */

import type { AstNode } from 'langium';
import {
    InterfaceTypeDescription, flowScalar, methodExports, methodFlows, methodFresh,
    isInterfaceType,
    isJoinType,
    isReferenceType,
    MethodType,
    TypeDescription,
} from './type-c-types.js';

/** A method requirement together with where it entered the interface. */
export interface RequirementSource {
    readonly method: MethodType;
    /**
     * -1 for a requirement declared in the interface's own body; otherwise the index
     * of the direct parent (supertype or join operand) it was inherited through.
     */
    readonly origin: number;
}

export interface InterfaceRequirement {
    /** The merged alias group, in order of first appearance. */
    readonly names: readonly string[];
    /** The requirement's contract: the first declaration, carrying the merged names. */
    readonly method: MethodType;
    /** Every declaration that merged into this requirement. */
    readonly members: readonly RequirementSource[];
}

export type RequirementConflictKind = 'result' | 'mut' | 'pure' | 'flow' | 'freshness' | 'receiverFlow';

export interface RequirementConflict {
    readonly name: string;
    readonly kinds: readonly RequirementConflictKind[];
    readonly first: RequirementSource;
    readonly second: RequirementSource;
}

export interface NormalizedInterface {
    readonly requirements: readonly InterfaceRequirement[];
    readonly conflicts: readonly RequirementConflict[];
}

export interface RequirementOps {
    /** One step of reference resolution (alias expansion with generic substitution). */
    resolve(type: TypeDescription): TypeDescription;
    /** Type identity. */
    equal(a: TypeDescription, b: TypeDescription): boolean;
}

/** Follow a reference through its alias chain; a chain that leads back to itself stops. */
function resolveChain(type: TypeDescription, ops: RequirementOps): TypeDescription {
    let current = type;
    const seen = new Set<object>();
    while (isReferenceType(current) && !seen.has(current.declaration)) {
        seen.add(current.declaration);
        const next = ops.resolve(current);
        if (next === current) break;
        current = next;
    }
    return current;
}

/**
 * The parents an interface-like type contributes: the interface itself, or each operand
 * of a join. Anything else contributes nothing (a non-interface parent is reported by
 * the declaration validator).
 */
function interfaceParts(type: TypeDescription, ops: RequirementOps): InterfaceTypeDescription[] {
    const resolved = resolveChain(type, ops);
    if (isInterfaceType(resolved)) return [resolved];
    if (isJoinType(resolved)) return resolved.types.flatMap(t => interfaceParts(t, ops));
    return [];
}

function collectInto(
    iface: InterfaceTypeDescription,
    origin: number,
    ops: RequirementOps,
    visiting: Set<object>,
    out: RequirementSource[],
    selfOwners: readonly AstNode[] = [],
): void {
    // A cyclic inheritance graph is reported on the declaration; collection stops there.
    const identity = iface.node ?? iface;
    if (visiting.has(identity)) return;
    visiting.add(identity);
    try {
        const owners = iface.node ? [...selfOwners, iface.node] : selfOwners;
        for (const method of iface.methods) out.push({ method: {
            ...method, selfOwners: [...new Set([...owners, ...(method.selfOwners ?? [])])]
        }, origin });
        iface.superTypes.forEach((superType, index) => {
            for (const part of interfaceParts(superType, ops)) {
                collectInto(part, origin === -1 ? index : origin, ops, visiting, out, owners);
            }
        });
    } finally {
        visiting.delete(identity);
    }
}

/**
 * Every requirement declaration of an interface, own ones first, then the inherited
 * ones, each tagged with the direct parent it came through.
 */
export function collectRequirementSources(iface: InterfaceTypeDescription, ops: RequirementOps): RequirementSource[] {
    const out: RequirementSource[] = [];
    collectInto(iface, -1, ops, new Set(), out);
    return out;
}

/**
 * Requirement declarations of a join's operands (or any list of interface-like types),
 * each tagged with the operand it came from.
 */
export function collectOperandSources(operands: readonly TypeDescription[], ops: RequirementOps): RequirementSource[] {
    const out: RequirementSource[] = [];
    operands.forEach((operand, index) => {
        for (const part of interfaceParts(operand, ops)) collectInto(part, index, ops, new Set(), out);
    });
    return out;
}

/** Same name (any alias in common), same parameter count and identical parameter types. */
function sameSignature(a: MethodType, b: MethodType, ops: RequirementOps): boolean {
    if (a.parameters.length !== b.parameters.length) return false;
    if (!a.names.some(name => b.names.includes(name))) return false;
    return a.parameters.every((p, i) => ops.equal(p.type, b.parameters[i].type));
}

function conflictKinds(a: MethodType, b: MethodType, ops: RequirementOps): RequirementConflictKind[] {
    const kinds: RequirementConflictKind[] = [];
    if (a.parameters.some((p, i) => p.isMut !== b.parameters[i].isMut)) kinds.push('mut');
    if (a.parameters.some((p, i) => methodFlows(a, i) !== methodFlows(b, i) &&
        !flowScalar(p.type, ops.resolve))) kinds.push('flow');
    if (methodFresh(a) !== methodFresh(b)) kinds.push('freshness');
    if (methodExports(a) !== methodExports(b)) kinds.push('receiverFlow');
    if (a.isPure !== b.isPure) kinds.push('pure');
    if (!ops.equal(a.returnType, b.returnType)) kinds.push('result');
    return kinds;
}

/**
 * Merge requirement declarations into the normalized set. Declarations with the same
 * signature join one requirement (union-find, so alias groups merge transitively); each
 * member of a requirement is checked against its first declaration for mut flags,
 * purity and result.
 */
export function normalizeRequirements(sources: readonly RequirementSource[], ops: RequirementOps): NormalizedInterface {
    const parent = sources.map((_, i) => i);
    const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));

    for (let i = 0; i < sources.length; i++) {
        for (let j = i + 1; j < sources.length; j++) {
            if (find(i) === find(j)) continue;
            if (sameSignature(sources[i].method, sources[j].method, ops)) {
                parent[find(j)] = find(i);
            }
        }
    }

    const groups = new Map<number, number[]>();
    for (let i = 0; i < sources.length; i++) {
        const root = find(i);
        const group = groups.get(root);
        if (group) group.push(i);
        else groups.set(root, [i]);
    }

    const requirements: InterfaceRequirement[] = [];
    const conflicts: RequirementConflict[] = [];
    for (const indices of groups.values()) {
        const members = indices.map(i => sources[i]);
        const names: string[] = [];
        for (const member of members) {
            for (const name of member.method.names) {
                if (!names.includes(name)) names.push(name);
            }
        }
        const first = members[0];
        for (const member of members.slice(1)) {
            const kinds = conflictKinds(first.method, member.method, ops);
            if (kinds.length > 0) {
                const name = first.method.names.find(n => member.method.names.includes(n)) ?? names[0];
                conflicts.push({ name, kinds, first, second: member });
            }
        }
        requirements.push({ names, method: { ...first.method, names }, members });
    }
    return { requirements, conflicts };
}

export function normalizeInterface(iface: InterfaceTypeDescription, ops: RequirementOps): NormalizedInterface {
    return normalizeRequirements(collectRequirementSources(iface, ops), ops);
}

/** Whether `provided` declares every name of `required` (one method under all of them). */
export function coversAliasGroup(provided: readonly string[], required: readonly string[]): boolean {
    return required.every(name => provided.includes(name));
}

export function describeConflictKinds(kinds: readonly RequirementConflictKind[]): string {
    const names: Record<RequirementConflictKind, string> = {
        result: 'result type', mut: 'parameter mutability', pure: 'purity',
        flow: 'parameter permissions', freshness: 'result freshness', receiverFlow: 'receiver flow permissions'
    };
    return kinds.map(k => names[k]).join(', ');
}
