import { AstNode, ValidationAcceptor } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import type { TypeCTypeProvider } from "../typing/type-c-type-provider.js";
import {
    containsGenericType,
    isArrayType, isConstType, isEnumType, isErrorType, isFloatType, isIntegerType, isMetaEnumType, isNullableType, isStringEnumType,
    isStructType, isVariantConstructorType, isVariantType, TypeDescription, TypeKind
} from "../typing/type-c-types.js";
import type { TypeCTypeUtils } from "../typing/type-utils.js";

const RANGES: Partial<Record<TypeKind, [bigint, bigint]>> = {
    [TypeKind.Byte]: [0n, 255n],
    [TypeKind.Uint]: [0n, (1n << 64n) - 1n],
    [TypeKind.Int]: [-(1n << 63n), (1n << 63n) - 1n],
};

/**
 * Patterns against the type at their position (spec 2.11): a literal or constructor pattern
 * fits that type [`pattern.type-mismatch`; array and struct shapes are checked where their
 * types are inferred], a constructor with parentheses takes one pattern per parameter
 * [`pattern.constructor-arity`], a pattern binds each name once [`pattern.duplicate-binding`]
 * and names each struct field once [`pattern.duplicate-field`].
 */
export class PatternChecks {
    constructor(private readonly typeProvider: TypeCTypeProvider, private readonly typeUtils: TypeCTypeUtils,
        private readonly accept: ValidationAcceptor) {}

    arm(patterns: readonly ast.MatchCasePattern[], subject: TypeDescription): void {
        for (const pattern of patterns) {
            this.check(pattern, subject);
            this.bindings(pattern);
        }
    }

    /** `foreach (a, b) in …` binds each name once. */
    iteratorNames(vars: readonly ast.IteratorVar[]): void {
        const seen = new Set<string>();
        for (const v of vars) {
            if (!v.name) continue;
            if (seen.has(v.name)) this.duplicateBinding(v, v.name);
            seen.add(v.name);
        }
    }

    private mismatch(node: AstNode, what: string, type: TypeDescription): void {
        this.accept('error', `${what} cannot match a value of type '${type.toString()}'`, { node, code: ErrorCode.TC_PATTERN_TYPE_MISMATCH });
    }

    private duplicateBinding(node: AstNode, name: string): void {
        this.accept('error', `'${name}' is bound twice in one pattern`, { node, code: ErrorCode.TC_PATTERN_DUPLICATE_BINDING });
    }

    private resolve(type: TypeDescription): TypeDescription {
        let resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.patternSubject(type));
        while (isConstType(resolved)) resolved = this.typeUtils.resolveDeepIfReference(this.typeUtils.patternSubject(resolved.baseType));
        return resolved;
    }

    private check(pattern: ast.MatchCasePattern, type: TypeDescription): void {
        const resolved = this.resolve(type);
        if (isErrorType(resolved) || resolved.kind === TypeKind.Any || resolved.kind === TypeKind.Unset || resolved.kind === TypeKind.Generic) return;
        const nullable = isNullableType(resolved);
        const inner = nullable ? this.resolve(resolved.baseType) : resolved;
        const base = isVariantConstructorType(inner) ? inner.baseVariant : inner;
        if (ast.isWildcardPattern(pattern)) return;
        if (ast.isVariablePattern(pattern)) {
            if (this.typeProvider.isTypePattern(pattern) && !isErrorType(this.typeProvider.getType(pattern))) {
                this.constructorPattern(pattern, pattern.name, this.typeProvider.getType(pattern), [], false, resolved, base);
            }
            return;
        }
        if (ast.isNullLiteralExpression(pattern)) {
            if (!nullable && resolved.kind !== TypeKind.Null) this.mismatch(pattern, "'null'", type);
            return;
        }
        if (ast.isTrueBooleanLiteral(pattern) || ast.isFalseBooleanLiteral(pattern)) {
            if (base.kind !== TypeKind.Bool) this.mismatch(pattern, 'A bool literal', type);
            return;
        }
        if (ast.isStringLiteralExpression(pattern)) {
            const value = unquote(pattern.value);
            if (isStringEnumType(base)) {
                if (!base.values.includes(value)) this.mismatch(pattern, `"${value}"`, type);
            } else if (base.kind !== TypeKind.String && base.kind !== TypeKind.StringLiteral) {
                this.mismatch(pattern, 'A string literal', type);
            }
            return;
        }
        if (ast.isUnaryExpression(pattern) || isNumberLiteral(pattern)) {
            this.number(pattern, base, type);
            return;
        }
        if (ast.isArrayPattern(pattern)) {
            if (nullable || !isArrayType(base)) return;
            pattern.pattners.forEach(p => this.check(p, base.elementType));
            return;
        }
        if (ast.isStructPattern(pattern)) {
            if (nullable || !isStructType(base)) return;
            const seen = new Set<string>();
            for (const field of pattern.fields) {
                if (seen.has(field.name)) {
                    this.accept('error', `Field '${field.name}' is named twice in one pattern`, { node: field, property: 'name', code: ErrorCode.TC_PATTERN_DUPLICATE_FIELD });
                }
                seen.add(field.name);
                const declared = base.fields.find(f => f.name === field.name);
                if (declared && field.pattern) this.check(field.pattern, declared.type);
            }
            return;
        }
        if (ast.isTypeInstancePattern(pattern)) {
            const leaf = ast.isReferenceType(pattern.type) ? pattern.type.field?.$refText : undefined;
            const hasParens = (pattern.$cstNode?.text ?? '').trimEnd().endsWith(')');
            this.constructorPattern(pattern, leaf, this.typeProvider.getType(pattern.type), pattern.params, hasParens, resolved, base);
        }
    }

    private number(pattern: ast.UnaryExpression | ast.Expression, base: TypeDescription, type: TypeDescription): void {
        const literal = ast.isUnaryExpression(pattern) ? pattern.expr : pattern;
        const negative = ast.isUnaryExpression(pattern) && pattern.op === '-';
        const isFloat = ast.isFloatLiteral(literal) || ast.isDoubleLiteral(literal);
        if (isFloatType(base)) return;
        if (!isIntegerType(base) || isFloat) {
            this.mismatch(pattern, isFloat ? 'A floating-point literal' : 'An integer literal', type);
            return;
        }
        const range = RANGES[base.kind];
        const value = integerValue(literal);
        if (!range || value === undefined) return;
        const signed = negative ? -value : value;
        if (signed < range[0] || signed > range[1]) this.mismatch(pattern, `${negative ? '-' : ''}${literal.$cstNode?.text ?? ''}`, type);
    }

    /** `C`, `T.C` or `T.C(p, …)` against the matched type. */
    private constructorPattern(node: ast.TypeInstancePattern | ast.VariablePattern, leaf: string | undefined, patternType: TypeDescription,
        params: readonly ast.MatchCasePattern[], hasParens: boolean, subject: TypeDescription, base: TypeDescription): void {
        const found = this.resolve(patternType);
        if (isErrorType(found)) {
            this.mismatch(node, `'${leaf ?? node.$cstNode?.text ?? ''}'`, subject);
            return;
        }
        if (isVariantConstructorType(found)) {
            const ctor = isVariantType(base) ? base.constructors.find(c => c.name === found.constructorName) : undefined;
            const own = found.baseVariant.constructors.find(c => c.name === found.constructorName);
            if (!ctor || !own || !this.samePayload(ctor.parameters, own.parameters)) {
                this.mismatch(node, `Constructor '${found.constructorName}'`, subject);
                return;
            }
            if (hasParens && params.length !== ctor.parameters.length) {
                this.accept('error', `Constructor '${ctor.name}' takes ${ctor.parameters.length} pattern(s) in parentheses, got ${params.length}`,
                    { node, code: ErrorCode.TC_PATTERN_CONSTRUCTOR_ARITY });
            }
            params.forEach((p, i) => { if (i < ctor.parameters.length) this.check(p, ctor.parameters[i].type); });
            return;
        }
        const enumType = isMetaEnumType(found) ? found.baseEnum : isEnumType(found) ? found : undefined;
        if (enumType) {
            if (!isEnumType(base) || base.toString() !== enumType.toString()) this.mismatch(node, `'${node.$cstNode?.text ?? leaf}'`, subject);
        }
    }

    /** 3.3.3: a constructor of another variant matches when its payload has the same names and types. */
    private samePayload(a: readonly { name: string; type: TypeDescription }[], b: readonly { name: string; type: TypeDescription }[]): boolean {
        return a.length === b.length && a.every((p, i) => p.name === b[i].name &&
            (isGenericLike(p.type) || isGenericLike(b[i].type) || this.resolve(p.type).toString() === this.resolve(b[i].type).toString()));
    }

    /** Each name is bound once in one pattern (an alternative is its own pattern). */
    private bindings(pattern: ast.MatchCasePattern): void {
        const seen = new Set<string>();
        const visit = (p: AstNode | undefined): void => {
            if (!p) return;
            if (ast.isVariablePattern(p)) {
                if (this.typeProvider.isTypePattern(p)) return;
                if (seen.has(p.name)) this.duplicateBinding(p, p.name);
                seen.add(p.name);
                return;
            }
            if (ast.isStructPatternField(p) && !p.pattern) {
                if (seen.has(p.name)) this.duplicateBinding(p, p.name);
                seen.add(p.name);
                return;
            }
            if (ast.isTypeInstancePattern(p)) { p.params.forEach(visit); return; }
            if (ast.isArrayPattern(p)) { p.pattners.forEach(visit); visit(p.trailVariable); return; }
            if (ast.isStructPattern(p)) { p.fields.forEach(visit); visit(p.trailVariable); return; }
            if (ast.isStructPatternField(p)) visit(p.pattern);
        };
        visit(pattern);
    }
}

/** A type parameter, or a type built from one (`Tree<T>`): the payload of a generic variant before its arguments. */
function isGenericLike(type: TypeDescription): boolean {
    return type.kind === TypeKind.Generic || containsGenericType(type);
}

function isNumberLiteral(node: AstNode): node is ast.Expression {
    return ast.isDecimalIntegerLiteral(node) || ast.isHexadecimalIntegerLiteral(node) || ast.isBinaryIntegerLiteral(node) ||
        ast.isOctalIntegerLiteral(node) || ast.isFloatLiteral(node) || ast.isDoubleLiteral(node);
}

function integerValue(node: AstNode): bigint | undefined {
    const text = (node.$cstNode?.text ?? '').replace(/_/g, '').replace(/[uib]$/i, '');
    try {
        if (/^0[xX][0-9a-fA-F]+$/.test(text) || /^0[bB][01]+$/.test(text) || /^0[oO][0-7]+$/.test(text) || /^\d+$/.test(text)) return BigInt(text);
    } catch {
        return undefined;
    }
    return undefined;
}

function unquote(raw: string): string {
    return raw.length >= 2 && (raw.startsWith('"') || raw.startsWith("'")) ? raw.slice(1, -1) : raw;
}
