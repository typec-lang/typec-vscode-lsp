import { AstNode, AstUtils } from 'langium';
import * as ast from "../generated/ast.js";
import {
    isClassType,
    isEnumType,
    isFloatType,
    isIntegerType,
    isNumericType,
    isStringEnumType,
    isStringLiteralType,
    isStringType,
    TypeDescription,
    TypeKind
} from './type-c-types.js';
import type { TypeCTypeFactory } from './type-factory.js';
import type { TypeCTypeUtils } from './type-utils.js';

export function isAssignmentOperator(op: ast.BinaryExpression['op']): boolean {
    return ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='].includes(op);
}

/**
 * Whether no assignment, `++` or `--` in the binding's function targets it (a binding outside
 * every function: in its outermost block).
 */
export function isNeverReassigned(decl: ast.VariableDeclSingle): boolean {
    let root: AstNode | undefined = AstUtils.getContainerOfType(decl, n =>
        ast.isFunctionDeclaration(n) || ast.isLambdaExpression(n) || ast.isClassMethod(n) ||
        ast.isImplementationMethodDecl(n));
    if (!root) {
        for (let n: AstNode | undefined = decl.$container; n; n = n.$container) {
            if (ast.isBlockStatement(n)) root = n;
        }
    }
    if (!root) return false;
    const assigns = (target: ast.Expression): boolean =>
        (ast.isQualifiedReference(target) && target.reference?.ref === decl) ||
        (ast.isTupleExpression(target) && target.expressions.some(assigns));
    for (const n of AstUtils.streamAst(root)) {
        if (ast.isBinaryExpression(n) && isAssignmentOperator(n.op) && assigns(n.left)) return false;
        if ((ast.isPostfixOp(n) || (ast.isUnaryExpression(n) && (n.op === '++' || n.op === '--'))) &&
            assigns(n.expr)) return false;
    }
    return true;
}

/**
 * Checks if a type is a string-like type that supports concatenation via `+`.
 */
export function isStringConcatenationType(type: TypeDescription): boolean {
    return isStringType(type) || isStringLiteralType(type) || isStringEnumType(type);
}

// --- Numeric promotion for binary operations ---

/**
 * Computes the promoted result type for a binary operation between two numeric types.
 * This is NOT the same as getCommonType — it defines what the operation *produces*,
 * with the compiler injecting safe casts as needed.
 *
 * Promotion rules:
 * - Same types: identity (int op int → int, uint op uint → uint, etc.)
 * - Signed wins: int op uint → int (safe cast: uint reinterpreted as int)
 * - Wider wins for byte: byte op int → int, byte op uint → uint
 * - Float wins over integer: int/uint/byte op f32 → f32, int/uint/byte op f64 → f64
 * - Wider float wins: f32 op f64 → f64
 */
export function promoteNumericTypes(
    left: TypeDescription,
    right: TypeDescription,
    typeFactory: TypeCTypeFactory,
    node: AstNode
): TypeDescription | undefined {
    if (!isNumericType(left) || !isNumericType(right)) {
        return undefined;
    }

    // Same kind → identity
    if (left.kind === right.kind) {
        return left;
    }

    // Float vs float → wider wins
    if (isFloatType(left) && isFloatType(right)) {
        return left.bits >= right.bits ? left : right;
    }

    // Float vs integer → float wins
    if (isFloatType(left) && isIntegerType(right)) {
        return left;
    }
    if (isIntegerType(left) && isFloatType(right)) {
        return right;
    }

    // Both integer, different kinds: int, uint, byte
    // byte op int → int, byte op uint → uint (wider wins)
    if (left.kind === TypeKind.Byte) {
        return right;
    }
    if (right.kind === TypeKind.Byte) {
        return left;
    }

    // int op uint / uint op int → int (signed wins)
    return typeFactory.createIntType(node);
}

// --- Primitive result type computation (used by type inference) ---

/**
 * Computes the result type of a binary operation on primitive types.
 * Does NOT handle operator overloads or generic constraints — those are
 * resolved by the caller before falling through to this function.
 *
 * Returns undefined if the primitive rules don't apply (e.g. unknown operator combo).
 */
/**
 * Arithmetic and bitwise operators read an int-enum as its BACKING integer: the result of
 * `Priority.High + 1` is an `int` (a `uint`/`byte` for `enum as uint`/`enum as byte`), never
 * the enum itself — storing it back into the enum needs an explicit cast.
 */
function enumAsBacking(type: TypeDescription, typeFactory: TypeCTypeFactory, node: AstNode): TypeDescription {
    return isEnumType(type) ? (type.encoding ?? typeFactory.createIntType(node)) : type;
}

export function computeBinaryResultType(
    op: string,
    left: TypeDescription,
    right: TypeDescription,
    typeUtils: TypeCTypeUtils,
    typeFactory: TypeCTypeFactory,
    node: AstNode
): TypeDescription | undefined {
    // Comparison operators → bool
    if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
        return typeFactory.createBoolType(node);
    }

    // Logical operators → bool
    if (['&&', '||'].includes(op)) {
        return typeFactory.createBoolType(node);
    }

    // String concatenation: string + X or X + string → string
    if (op === '+') {
        if (isStringConcatenationType(left) || isStringConcatenationType(right)) {
            return typeFactory.createStringType(node);
        }
    }

    // Arithmetic operators → promoted numeric type
    if (['+', '-', '*', '/', '%'].includes(op)) {
        const resolvedLeft = enumAsBacking(typeUtils.resolveIfReference(left), typeFactory, node);
        const resolvedRight = enumAsBacking(typeUtils.resolveIfReference(right), typeFactory, node);
        const promoted = promoteNumericTypes(resolvedLeft, resolvedRight, typeFactory, node);
        if (promoted) return promoted;
    }

    // Bitwise operators → promoted integer type; a floating-point operand has none
    if (['&', '|', '^', '<<', '>>'].includes(op)) {
        const resolvedLeft = enumAsBacking(typeUtils.resolveIfReference(left), typeFactory, node);
        const resolvedRight = enumAsBacking(typeUtils.resolveIfReference(right), typeFactory, node);
        if (isFloatType(resolvedLeft) || isFloatType(resolvedRight)) return undefined;
        const promoted = promoteNumericTypes(resolvedLeft, resolvedRight, typeFactory, node);
        if (promoted) return promoted;
    }

    return undefined;
}

/**
 * Computes the result type of a unary operation on primitive types.
 * Does NOT handle operator overloads or generic constraints.
 *
 * Returns undefined if the primitive rules don't apply. Unsigned negation keeps the operand
 * type; the validator reports it.
 */
export function computeUnaryResultType(
    op: string,
    operand: TypeDescription,
    typeUtils: TypeCTypeUtils,
    typeFactory: TypeCTypeFactory,
    node: AstNode
): TypeDescription | undefined {
    // ! → bool
    if (op === '!') {
        return typeFactory.createBoolType(node);
    }

    // `#` gives a string
    if (op === '#') {
        const resolved = typeUtils.resolveIfReference(operand);
        if (isNumericType(resolved) || resolved.kind === TypeKind.Bool || resolved.kind === TypeKind.String ||
            resolved.kind === TypeKind.StringLiteral || resolved.kind === TypeKind.Null) return typeFactory.createStringType(node);
    }

    // +, - and ~ preserve the operand type (numeric passthrough); `~` takes integers only. An
    // enum works in its backing type, as in a binary operation (2.9.3)
    if (op === '+' || op === '-' || op === '~') {
        const resolved = typeUtils.resolveIfReference(operand);
        if (isEnumType(resolved)) return enumAsBacking(resolved, typeFactory, node);
        if (isNumericType(resolved) && !(op === '~' && isFloatType(resolved))) {
            return operand;
        }
    }

    return undefined;
}

// --- Primitive result type for constraint resolution (used by resolveOperatorResultType) ---

/**
 * Computes the primitive result type for constraint resolution contexts.
 * Stricter than computeBinaryResultType: logical operators require bool operands,
 * `!` requires bool, `-`/`~` require numeric.
 *
 * Returns undefined if no primitive rule matches.
 */
export function computeBinaryResultTypeStrict(
    op: string,
    leftType: TypeDescription,
    rightType: TypeDescription,
    typeUtils: TypeCTypeUtils,
    typeFactory: TypeCTypeFactory,
    node: AstNode
): TypeDescription | undefined {
    // Comparison operators → bool
    if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
        return typeFactory.createBoolType(node);
    }

    // String concatenation
    if (op === '+') {
        if (isStringConcatenationType(leftType) || isStringConcatenationType(rightType)) {
            return typeFactory.createStringType(node);
        }
    }

    // Numeric arithmetic
    if (['+', '-', '*', '/', '%'].includes(op)) {
        const resolvedLeft = enumAsBacking(typeUtils.resolveIfReference(leftType), typeFactory, node);
        const resolvedRight = enumAsBacking(typeUtils.resolveIfReference(rightType), typeFactory, node);
        const promoted = promoteNumericTypes(resolvedLeft, resolvedRight, typeFactory, node);
        if (promoted) return promoted;
    }

    // Bitwise operators
    if (['&', '|', '^', '<<', '>>'].includes(op)) {
        const resolvedLeft = enumAsBacking(typeUtils.resolveIfReference(leftType), typeFactory, node);
        const resolvedRight = enumAsBacking(typeUtils.resolveIfReference(rightType), typeFactory, node);
        const promoted = promoteNumericTypes(resolvedLeft, resolvedRight, typeFactory, node);
        if (promoted) return promoted;
    }

    // Logical → bool (only valid on bool operands)
    if (['&&', '||'].includes(op)) {
        const resolvedLeft = typeUtils.resolveIfReference(leftType);
        const resolvedRight = typeUtils.resolveIfReference(rightType);
        if (resolvedLeft.kind === TypeKind.Bool && resolvedRight.kind === TypeKind.Bool) {
            return typeFactory.createBoolType(node);
        }
    }

    return undefined;
}

/**
 * Computes the primitive result type for unary operations in constraint resolution.
 * Stricter: `!` requires bool, `-`/`~` require numeric.
 */
export function computeUnaryResultTypeStrict(
    op: string,
    operandType: TypeDescription,
    typeUtils: TypeCTypeUtils,
    typeFactory: TypeCTypeFactory,
    node: AstNode
): TypeDescription | undefined {
    if (op === '!') {
        const resolved = typeUtils.resolveIfReference(operandType);
        if (resolved.kind === TypeKind.Bool) {
            return typeFactory.createBoolType(node);
        }
    }
    if (op === '-' || op === '~') {
        if (isNumericType(operandType)) return operandType;
    }
    return undefined;
}

// --- Validity checks (used by the validator) ---

/**
 * Checks if a binary operator is valid for the given concrete types.
 * Handles numeric ops, string concatenation, bool logic, equality,
 * class operator overloads, and interface operator overloads.
 *
 * @param isNumericCheck - numeric type predicate (may include enums)
 */
export function isBinaryOpValid(
    op: string,
    leftType: TypeDescription,
    rightType: TypeDescription,
    typeUtils: TypeCTypeUtils,
    isNumericCheck: (type: TypeDescription) => boolean
): boolean {
    const resolvedLeft = typeUtils.resolveIfReference(leftType);
    const resolvedRight = typeUtils.resolveIfReference(rightType);

    // Numeric types support arithmetic, comparison, and bitwise operators
    const numericOps = ['+', '-', '*', '/', '%', '<', '>', '<=', '>=', '==', '!=', '&', '|', '^', '<<', '>>'];
    if (isNumericCheck(resolvedLeft) && isNumericCheck(resolvedRight) && numericOps.includes(op)) {
        return true;
    }

    // String concatenation: string, string-literal, or string-enum + anything string-like
    if (op === '+' && (isStringConcatenationType(resolvedLeft) || isStringConcatenationType(resolvedRight))) {
        return true;
    }

    // Bool supports && and ||
    if (['&&', '||'].includes(op) && resolvedLeft.kind === TypeKind.Bool && resolvedRight.kind === TypeKind.Bool) {
        return true;
    }

    // Comparison operators (==, !=) generally work for compatible types
    if (['==', '!='].includes(op)) {
        return true;
    }

    // Check for class operator overloads
    if (isClassType(resolvedLeft)) {
        const operatorMethods = resolvedLeft.methods.filter(m => m.names.includes(op));
        if (operatorMethods.some(method => {
            if (method.parameters.length !== 1) return false;
            return typeUtils.isAssignable(resolvedRight, method.parameters[0].type).success;
        })) {
            return true;
        }
    }

    // Check interface operator overloads
    const interfaceType = typeUtils.asInterfaceType(resolvedLeft);
    if (interfaceType) {
        const allMethods = typeUtils.collectAllInterfaceMethods(interfaceType);
        if (allMethods.some(method => {
            if (!method.names.includes(op)) return false;
            if (method.parameters.length !== 1) return false;
            return typeUtils.isAssignable(resolvedRight, method.parameters[0].type).success;
        })) {
            return true;
        }
    }

    return false;
}
