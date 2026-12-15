import { AstNode } from "langium";
import * as ast from "../generated/ast.js";
import { containingDoExpression } from "../enclosing.js";
import { isEnumType, TypeDescription, TypeKind } from "../typing/type-c-types.js";

/**
 * Helper method to check if a type is numeric
 */
export function isNumericType(type: TypeDescription): boolean {
    const numericKinds = [
        TypeKind.Uint, TypeKind.Int, TypeKind.Byte,
        TypeKind.F32, TypeKind.F64
    ];
    return numericKinds.includes(type.kind) || isEnumType(type);
}

/** See enclosing.ts: the `do` a return leaves, unless a function boundary comes first. */
export function getContainingDoExpression(node: AstNode): ast.DoExpression | undefined {
    return containingDoExpression(node);
}
