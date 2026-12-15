import type {AstNode} from 'langium';
import * as ast from '../generated/ast.js';
import {isArrayType,isClassType,isConstType,isGenericType,isNullableType,isReferenceType,
    TypeKind,type TypeDescription} from '../typing/type-c-types.js';
import type {TypeCTypeUtils} from '../typing/type-utils.js';

export interface InstanceShape {
    readonly kind: TypeKind | 'unknown';
    readonly nullable: boolean;
    readonly identity?: AstNode;
}
export type InstanceShapes = ReadonlyMap<ast.GenericType,InstanceShape>;
export const UNKNOWN_SHAPE: InstanceShape = {kind:'unknown',nullable:true};
const basics = new Set([TypeKind.Int,TypeKind.Uint,TypeKind.Byte,TypeKind.F32,TypeKind.F64,TypeKind.Bool]);

/**
 * Finite outer categories for expansion contexts. Nested arguments remain in the
 * symbolic dependency graph, never in this key. Unsupported or unfinished shapes
 * become unknown; they cannot justify excluding a path.
 */
export function instanceShape(type: TypeDescription, environment: InstanceShapes,
    utils: TypeCTypeUtils): InstanceShape {
    const visited = new Set<TypeDescription>(), declarations = new Set<ast.TypeDeclaration>();
    let nullable = false;
    for (;;) {
        if (visited.has(type)) return UNKNOWN_SHAPE;
        visited.add(type);
        if (isConstType(type) || isNullableType(type)) {
            nullable ||= isNullableType(type);
            type = type.baseType;
        } else if (isGenericType(type)) {
            const shape = type.declaration && environment.get(type.declaration);
            return shape ? {...shape,nullable:nullable || shape.nullable} : UNKNOWN_SHAPE;
        } else if (isArrayType(type)) return {kind:TypeKind.Array,nullable};
        else if (isReferenceType(type)) {
            if (declarations.has(type.declaration)) return UNKNOWN_SHAPE;
            declarations.add(type.declaration);
            if (ast.isClassType(type.declaration.definition)) return {kind:TypeKind.Class,nullable,identity:type.declaration.definition};
            type = utils.resolveIfReference(type);
        } else if (isClassType(type)) return {kind:TypeKind.Class,nullable,identity:type.node};
        else if (basics.has(type.kind)) return {kind:type.kind,nullable};
        else if (type.kind === TypeKind.Null) return {kind:TypeKind.Null,nullable:true};
        else return UNKNOWN_SHAPE;
    }
}

/** Only a disjoint proof is exposed: matching categories do not prove value membership. */
export function disjointInstanceShapes(source: InstanceShape, target: InstanceShape): boolean {
    if (source.kind === 'unknown' || target.kind === 'unknown') return false;
    if (source.nullable && target.nullable) return false;
    if (source.kind !== target.kind) return true;
    return source.kind === TypeKind.Class && !!source.identity && !!target.identity && source.identity !== target.identity;
}
