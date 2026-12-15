import * as t from './type-c-types.js';
import type { TypeCTypeUtils, TypeCheckResult } from './type-utils.js';

/** Only a decided result may eliminate a control-flow edge. */
export type TypeTestDecision =
    | { kind: 'decided'; value: boolean }
    | { kind: 'runtime' | 'generic' | 'unresolved' };

const decided = (value: boolean): TypeTestDecision => ({ kind: 'decided', value });
const unresolved: TypeTestDecision = { kind: 'unresolved' };
const runtime: TypeTestDecision = { kind: 'runtime' };
const comparison = (result: TypeCheckResult): TypeTestDecision =>
    result.incomplete ? unresolved : decided(result.success);

/**
 * Runtime shape membership, not conversion or permission to mutate. Outer const
 * does not change membership; nested qualifications still participate in identity.
 * Alias resolution stops at repeated declarations and returns unknown, never false.
 * No numeric conversions are used: `int is uint` is statically false.
 */
export function decideTypeTest(source: t.TypeDescription, target: t.TypeDescription,
    utils: TypeCTypeUtils): TypeTestDecision {
    target = utils.contextualizeConstructorType(source, target);
    const normalize = (type: t.TypeDescription): { type: t.TypeDescription; nullable: boolean } | undefined => {
        const declarations = new Set<unknown>();
        const wrappers = new Set<t.TypeDescription>();
        let nullable = false;
        while (t.isReferenceType(type) || t.isConstType(type) || t.isNullableType(type) || t.isSelfType(type)) {
            if (wrappers.has(type)) return undefined;
            wrappers.add(type);
            if (t.isConstType(type) || t.isNullableType(type)) {
                nullable ||= t.isNullableType(type);
                type = type.baseType;
            }
            else if (t.isSelfType(type)) {
                const context = utils.typeTestContext(type);
                if (!context) return undefined;
                type = context;
            } else {
                if (declarations.has(type.declaration)) return undefined;
                declarations.add(type.declaration);
                type = utils.resolveIfReference(type);
            }
        }
        return { type: utils.typeTestContext(type) ?? type, nullable };
    };
    // Generic instances answer these tests after substitution, without template warnings.
    if (t.containsGenericType(source) || t.containsGenericType(target)) return { kind: 'generic' };
    const sourceShape = normalize(source), targetShape = normalize(target);
    if (!sourceShape || !targetShape) return unresolved;
    const from = sourceShape.type, to = targetShape.type;
    if (hasRecoveryType(from, utils) || hasRecoveryType(to, utils)) return unresolved;
    if ([from, to].some(x => t.isErrorType(x) || t.isAnyType(x) || t.isUnsetType(x) || t.isNeverType(x))) return unresolved;
    if (t.containsGenericType(from) || t.containsGenericType(to)) return { kind: 'generic' };

    const nullMatches = targetShape.nullable || to.kind === t.TypeKind.Null;
    if (from.kind === t.TypeKind.Null) return decided(nullMatches);
    const present = decidePresentTypeTest(from, to, utils);
    if (sourceShape.nullable) {
        return present.kind === 'decided' ? (present.value === nullMatches ? present : runtime) : present;
    }
    return present;
}

function decidePresentTypeTest(from: t.TypeDescription, to: t.TypeDescription,
    utils: TypeCTypeUtils): TypeTestDecision {
    if (to.kind === t.TypeKind.Null) return decided(false);

    if (t.isInterfaceType(from)) {
        // Distinct interfaces can be implemented by the same class, even when
        // one interface fits the other. The specification keeps this dynamic.
        if (t.isInterfaceType(to)) return runtime;
        if (!t.isClassType(to)) return decided(false);
        const fits = utils.isAssignable(to, from);
        return fits.incomplete ? unresolved : fits.success ? runtime : decided(false);
    }
    if (t.isClassType(from)) {
        return comparison(t.isInterfaceType(to) ? utils.isAssignable(from, to) : utils.areTypesEqual(from, to));
    }

    if (t.isStringEnumType(to)) {
        // A string literal is a `string` here: its membership is tested when the program runs.
        if (t.isStringEnumType(from)) {
            const matches = from.values.map(value => to.values.includes(value));
            return matches.every(Boolean) ? decided(true) : matches.some(Boolean) ? runtime : decided(false);
        }
        if (from.kind === t.TypeKind.String || t.isStringLiteralType(from)) return runtime;
    }
    if (to.kind === t.TypeKind.String && (t.isStringEnumType(from) || t.isStringLiteralType(from))) return decided(true);

    if (t.isVariantType(from) || t.isVariantConstructorType(from)) {
        if (!t.isVariantType(to) && !t.isVariantConstructorType(to)) return decided(false);
        const sourceCases = t.isVariantType(from) ? from.constructors :
            from.baseVariant.constructors.filter(c => c.name === from.constructorName);
        const targetCases = t.isVariantType(to) ? to.constructors :
            to.baseVariant.constructors.filter(c => c.name === to.constructorName);
        if (!sourceCases.length || !targetCases.length) return unresolved;
        const results = sourceCases.map(sourceCase => {
            const targetCase = targetCases.find(c => c.name === sourceCase.name);
            if (!targetCase || sourceCase.parameters.length !== targetCase.parameters.length) return decided(false);
            for (let i = 0; i < sourceCase.parameters.length; i++) {
                const a = sourceCase.parameters[i], b = targetCase.parameters[i];
                if (a.name !== b.name) return decided(false);
                const sourceParam = t.isVariantConstructorType(from) ? utils.resolveConstructorParamType(a.type, from) : a.type;
                const targetParam = t.isVariantConstructorType(to) ? utils.resolveConstructorParamType(b.type, to) : b.type;
                // An omitted constructor argument still needs contextual inference.
                // Until supplied, it cannot prove the two payloads disjoint.
                if (t.containsGenericType(sourceParam) || t.containsGenericType(targetParam)) return unresolved;
                const equal = comparison(utils.areTypesEqual(sourceParam, targetParam));
                if (equal.kind !== 'decided' || !equal.value) return equal;
            }
            return decided(true);
        });
        if (results.some(r => r.kind !== 'decided')) return unresolved;
        const values = results.map(r => r.kind === 'decided' && r.value);
        // A variant value's constructor is known only when the program runs, even when it has one (2.9.17).
        if (t.isVariantType(from) && t.isVariantConstructorType(to) && values.some(Boolean)) return runtime;
        return values.every(Boolean) ? decided(true) : values.some(Boolean) ? runtime : decided(false);
    }
    // Non-dynamic shapes use the language's fits relation, except that numeric
    // widening is a conversion, not membership. Nested slots retain invariance.
    return comparison(t.isNumericType(from) || t.isNumericType(to)
        ? utils.areTypesEqual(from, to) : utils.isAssignable(from, to));
}


/** Recovery compatibility prevents cascades; it is never membership evidence. */
function hasRecoveryType(root: t.TypeDescription, utils: TypeCTypeUtils): boolean {
    const pending = [root], visited = new Set<t.TypeDescription>(), declarations = new Set<unknown>();
    while (pending.length) {
        const type = pending.pop()!;
        if (visited.has(type)) continue;
        visited.add(type);
        if (t.isErrorType(type) || t.isUnsetType(type) || t.isAnyType(type)) return true;
        if (t.isReferenceType(type)) {
            pending.push(...type.genericArgs);
            // Inspect each declaration body once; recursive instances still have
            // their arguments checked, without unfolding an expanding type forever.
            if (!declarations.has(type.declaration)) {
                declarations.add(type.declaration);
                const resolved = utils.resolveIfReference(type);
                if (resolved === type) return true;
                pending.push(resolved);
            }
        } else if (t.isSelfType(type)) {
            const context = utils.typeTestContext(type);
            pending.push(...type.targetTypes);
            if (context) pending.push(context);
        } else if (t.isConstType(type) || t.isNullableType(type)) pending.push(type.baseType);
        else if (t.isArrayType(type) || t.isChannelType(type) || t.isSenderType(type) || t.isReceiverType(type)) pending.push(type.elementType);
        else if (t.isProcessType(type)) pending.push(type.valueType);
        else if (t.isTupleType(type)) pending.push(...type.elementTypes);
        else if (t.isUnionType(type) || t.isJoinType(type)) pending.push(...type.types);
        else if (t.isStructType(type)) pending.push(...type.fields.map(f => f.type));
        else if (t.isFunctionType(type)) pending.push(type.returnType, ...type.parameters.map(p => p.type));
        else if (t.isCoroutineType(type)) pending.push(type.yieldType, ...type.parameters.map(p => p.type));
        else if (t.isVariantType(type)) pending.push(...type.constructors.flatMap(c => c.parameters.map(p => p.type)));
        else if (t.isVariantConstructorType(type)) pending.push(type.baseVariant, ...type.genericArgs);
        else if (t.isClassType(type) || t.isInterfaceType(type)) {
            pending.push(...type.superTypes, ...type.methods.flatMap(m => [m.returnType, ...m.parameters.map(p => p.type)]));
            if (t.isClassType(type)) pending.push(...type.genericArgs, ...type.attributes.map(a => a.type));
        }
    }
    return false;
}
