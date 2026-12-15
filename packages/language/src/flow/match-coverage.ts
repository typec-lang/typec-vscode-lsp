/**
 * Coverage of match arms (spec 2.11.6): whether unguarded patterns cover every value of the
 * matched type, and which arms earlier unguarded arms already cover.
 *
 * Patterns are read as constructors of the matched type: `true`/`false`, enum cases, string
 * union members, variant constructors with their payloads, one constructor for a struct with
 * its fields, and `null` for a nullable. Numbers, strings, arrays and other types are open:
 * only a catch-all (or `[...rest]`) covers them. The check is the usual usefulness test over a
 * matrix of patterns.
 */

import { AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCTypeProvider } from '../typing/type-c-type-provider.js';
import {
    isArrayType, isConstType, isEnumType, isErrorType, isNullableType, isStringEnumType, isStructType, isVariantConstructorType, isVariantType,
    TypeDescription, TypeKind
} from '../typing/type-c-types.js';
import type { TypeCTypeUtils } from '../typing/type-utils.js';

/** A pattern read as a constructor with its arguments, or a catch-all. */
type Pat = { readonly any: true } | { readonly any: false; readonly name: string; readonly args: readonly Pat[] };

const ANY: Pat = { any: true };

/** A pattern no value of the matched type fits: a value pattern against a value known to be null. */
const NONE: Pat = { any: false, name: '?none', args: [] };

/**
 * The present value of a nullable whose own type has no list of constructors (a class, an
 * interface): a nullable has two, `null` and this one, which holds the value (the compiler's
 * `COV_SOME_CASE`).
 */
const SOME = '?some';

/** The constructors of a type, or undefined when it has too many to list. */
interface Space {
    readonly names?: readonly string[];
    /** The one constructor a value narrowed to a variant constructor can still hold (the compiler's `cov_domain`). */
    readonly only?: string;
    argTypes(name: string): readonly (TypeDescription | undefined)[];
}

const OPEN: Space = { argTypes: () => [] };

export interface MatchArm {
    readonly patterns: readonly ast.MatchCasePattern[];
    readonly guard?: ast.Expression;
    /** A pattern with its own error matches nothing: the arm neither covers nor is covered. */
    readonly invalid?: boolean;
}

export interface Coverage {
    /** Unguarded arms (and a default) cover every value. */
    readonly exhaustive: boolean;
    /** Indexes of arms whose every pattern earlier unguarded arms already cover. */
    readonly unreachable: readonly number[];
    /** A default arm that the arms before it already cover. */
    readonly defaultUnreachable: boolean;
}

export class MatchCoverage {
    constructor(private readonly typeProvider: TypeCTypeProvider, private readonly typeUtils: TypeCTypeUtils) {}

    check(target: ast.Expression, arms: readonly MatchArm[], hasDefault: boolean): Coverage | undefined {
        const subject = this.typeProvider.getType(target);
        if (isErrorType(subject)) return undefined;
        const rows: Pat[][] = [];
        const unreachable: number[] = [];
        arms.forEach((arm, index) => {
            if (arm.invalid) return;
            const pats = arm.patterns.map(p => this.read(p, subject));
            if (pats.every(p => !this.useful(rows, [p], [subject]))) unreachable.push(index);
            if (!arm.guard) pats.forEach(p => rows.push([p]));
        });
        const covered = !this.useful(rows, [ANY], [subject]);
        return { exhaustive: covered || hasDefault, unreachable, defaultUnreachable: hasDefault && covered };
    }

    /**
     * The type whose values the patterns divide: through a type parameter's bound, `const`
     * (it restricts writes, not values), and a constructor type, which is a value of its
     * variant as far as the arms are concerned.
     */
    private resolve(type: TypeDescription | undefined): TypeDescription | undefined {
        if (!type) return undefined;
        let t = this.typeUtils.resolveDeepIfReference(this.typeUtils.patternSubject(type));
        for (let i = 0; i < 8 && isConstType(t); i++) t = this.typeUtils.resolveDeepIfReference(t.baseType);
        return isVariantConstructorType(t) ? this.typeUtils.resolveDeepIfReference(t.baseVariant) : t;
    }

    /** The constructor a value of `type` is narrowed to, when it is a variant constructor type. */
    private narrowedConstructor(type: TypeDescription | undefined): string | undefined {
        if (!type) return undefined;
        let t = this.typeUtils.resolveDeepIfReference(this.typeUtils.patternSubject(type));
        for (let i = 0; i < 8 && isConstType(t); i++) t = this.typeUtils.resolveDeepIfReference(t.baseType);
        return isVariantConstructorType(t) ? t.constructorName : undefined;
    }

    private space(type: TypeDescription | undefined): Space {
        const t = this.resolve(type);
        if (!t) return OPEN;
        if (t.kind === TypeKind.Null) return { names: ['null'], argTypes: () => [] };
        if (isNullableType(t)) {
            const base = this.space(t.baseType);
            if (!base.names) return { names: ['null', SOME], argTypes: name => name === SOME ? [t.baseType] : [] };
            return {
                names: base.names ? [...base.names, 'null'] : undefined,
                argTypes: name => name === 'null' ? [] : base.argTypes(name),
            };
        }
        if (t.kind === TypeKind.Bool) return { names: ['true', 'false'], argTypes: () => [] };
        if (isEnumType(t)) return { names: t.cases.map(c => c.name), argTypes: () => [] };
        if (isStringEnumType(t)) return { names: t.values.map(v => `"${v}"`), argTypes: () => [] };
        if (isVariantType(t)) {
            return {
                names: t.constructors.map(c => c.name),
                only: this.narrowedConstructor(type),
                argTypes: name => t.constructors.find(c => c.name === name)?.parameters.map(p => p.type) ?? [],
            };
        }
        if (isStructType(t)) return { names: ['{}'], argTypes: () => t.fields.map(f => f.type) };
        return OPEN;
    }

    private arity(type: TypeDescription | undefined, name: string): number {
        const array = arrayShape(name);
        if (array) return array.length;
        return this.space(type).argTypes(name).length;
    }

    /** A pattern as a constructor of `type`. */
    private read(pattern: ast.MatchCasePattern | undefined, type: TypeDescription | undefined): Pat {
        if (!pattern || ast.isWildcardPattern(pattern)) return ANY;
        const resolved = this.resolve(type);
        const base = resolved && isNullableType(resolved) ? this.resolve(resolved.baseType) : resolved;
        const bindsAll = ast.isVariablePattern(pattern) && (!this.typeProvider.isTypePattern(pattern) || isErrorType(this.typeProvider.getType(pattern)));
        if (resolved && isNullableType(resolved) && !bindsAll && !ast.isNullLiteralExpression(pattern) && !this.space(resolved.baseType).names) {
            return { any: false, name: SOME, args: [this.read(pattern, resolved.baseType)] };
        }
        if (ast.isVariablePattern(pattern)) {
            if (bindsAll) return ANY;
            return this.constructorPat(pattern, pattern.name, [], false, type);
        }
        if (resolved?.kind === TypeKind.Null && !ast.isNullLiteralExpression(pattern)) return NONE;
        if (ast.isTrueBooleanLiteral(pattern)) return { any: false, name: 'true', args: [] };
        if (ast.isFalseBooleanLiteral(pattern)) return { any: false, name: 'false', args: [] };
        if (ast.isNullLiteralExpression(pattern)) return { any: false, name: 'null', args: [] };
        if (ast.isStringLiteralExpression(pattern)) return { any: false, name: `"${stringValue(pattern.value)}"`, args: [] };
        if (ast.isUnaryExpression(pattern)) return { any: false, name: `#-${numberText(pattern.expr)}`, args: [] };
        if (isNumberLiteral(pattern)) return { any: false, name: `#${numberText(pattern)}`, args: [] };
        if (ast.isArrayPattern(pattern)) {
            const open = pattern.trailVariable || pattern.trailWildcard;
            if (pattern.pattners.length === 0 && open) return ANY;
            const element = base && isArrayType(base) ? base.elementType : undefined;
            return { any: false, name: `[${pattern.pattners.length}${open ? '..' : ''}]`, args: pattern.pattners.map(p => this.read(p, element)) };
        }
        if (ast.isStructPattern(pattern)) {
            if (!base || !isStructType(base)) return { any: false, name: '{?}', args: [] };
            const args = base.fields.map(field => {
                const listed = pattern.fields.find(f => f.name === field.name);
                if (!listed) return ANY;
                return listed.pattern ? this.read(listed.pattern, field.type) : ANY;
            });
            return { any: false, name: '{}', args };
        }
        if (ast.isTypeInstancePattern(pattern) || ast.isTypePattern(pattern)) {
            const typeNode = ast.isTypeInstancePattern(pattern) ? pattern.type : undefined;
            const name = typeNode && ast.isReferenceType(typeNode) ? typeNode.field?.$refText : undefined;
            const hasParens = (pattern.$cstNode?.text ?? '').trimEnd().endsWith(')');
            return this.constructorPat(typeNode ?? pattern, name, pattern.params, hasParens, type);
        }
        return { any: false, name: `?${pattern.$type}`, args: [] };
    }

    /** `C`, `T.C` or `T.C(p, …)`: a variant constructor, an enum case, or a type. */
    private constructorPat(node: AstNode, leaf: string | undefined, params: readonly ast.MatchCasePattern[], hasParens: boolean,
        subject: TypeDescription | undefined): Pat {
        const space = this.space(subject);
        const patternType = this.resolve(this.typeProvider.getType(node));
        let name: string | undefined;
        if (patternType && isVariantConstructorType(patternType)) name = patternType.constructorName;
        else if (leaf && space.names?.includes(leaf)) name = leaf;
        if (name === undefined || !space.names?.includes(name)) {
            if (patternType && subject && !isErrorType(patternType) && this.sameType(patternType, subject) && params.length === 0) return ANY;
            // A type test is told apart by the type as written, its arguments and path included.
            return { any: false, name: `?type:${node.$cstNode?.text ?? leaf ?? ''}`, args: [] };
        }
        const argTypes = space.argTypes(name);
        if (!hasParens && params.length === 0) return { any: false, name, args: argTypes.map(() => ANY) };
        const args = argTypes.map((t, i) => this.read(params[i], t));
        return { any: false, name, args };
    }

    private sameType(a: TypeDescription, b: TypeDescription): boolean {
        const ra = this.resolve(a), rb = this.resolve(b);
        return !!ra && !!rb && this.typeUtils.areTypesEqual(ra, rb).success;
    }

    private useful(rows: readonly Pat[][], q: readonly Pat[], types: readonly (TypeDescription | undefined)[], depth = 0): boolean {
        if (q.length === 0) return rows.length === 0;
        if (depth > 64) return true;
        const head = q[0];
        const type = types[0];
        if (head === NONE) return false;
        if (!head.any) {
            const arity = Math.max(head.args.length, this.arity(type, head.name));
            return this.useful(this.specialize(rows, head.name, arity), [...pad(head.args, arity), ...q.slice(1)],
                [...this.argTypesFor(type, head.name, arity), ...types.slice(1)], depth + 1);
        }
        const used = new Set<string>();
        for (const row of rows) if (!row[0].any) used.add(row[0].name);
        const space = this.space(type);
        const names = space.only !== undefined ? [space.only] : space.names;
        if (names && names.length > 0 && names.every(n => used.has(n))) {
            return names.some(name => {
                const arity = this.arity(type, name);
                return this.useful(this.specialize(rows, name, arity), [...pad([], arity), ...q.slice(1)],
                    [...this.argTypesFor(type, name, arity), ...types.slice(1)], depth + 1);
            });
        }
        // dropping a column goes no deeper into a value: only nesting counts toward the limit
        return this.useful(rows.filter(r => r[0].any).map(r => r.slice(1)), q.slice(1), types.slice(1), depth);
    }

    private argTypesFor(type: TypeDescription | undefined, name: string, arity: number): (TypeDescription | undefined)[] {
        if (arrayShape(name)) {
            const resolved = this.resolve(type);
            const base = resolved && isNullableType(resolved) ? this.resolve(resolved.baseType) : resolved;
            const element = base && isArrayType(base) ? base.elementType : undefined;
            return Array.from({ length: arity }, () => element);
        }
        const known = this.space(type).argTypes(name);
        return Array.from({ length: arity }, (_, i) => known[i]);
    }

    private specialize(rows: readonly Pat[][], name: string, arity: number): Pat[][] {
        const result: Pat[][] = [];
        for (const row of rows) {
            const head = row[0];
            if (head.any) result.push([...pad([], arity), ...row.slice(1)]);
            else if (head.name === name || coversShape(head.name, name)) result.push([...pad(head.args, arity), ...row.slice(1)]);
        }
        return result;
    }
}

function pad(args: readonly Pat[], arity: number): Pat[] {
    return Array.from({ length: arity }, (_, i) => args[i] ?? ANY);
}

function isNumberLiteral(node: AstNode): boolean {
    return ast.isDecimalIntegerLiteral(node) || ast.isHexadecimalIntegerLiteral(node) || ast.isBinaryIntegerLiteral(node) ||
        ast.isOctalIntegerLiteral(node) || ast.isFloatLiteral(node) || ast.isDoubleLiteral(node);
}

/** A number literal's value, so `0x10` and `16` are one constructor. */
function numberText(node: AstNode | undefined): string {
    const text = (node?.$cstNode?.text ?? '').replace(/_/g, '');
    const integer = text.replace(/[uib]$/i, '');
    if (/^(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+)$/.test(integer)) return BigInt(integer).toString();
    const float = Number(text.replace(/[fd]$/i, ''));
    return Number.isNaN(float) ? text : String(float);
}

/** `[n]` (exactly n elements) or `[n..]` (at least n). */
function arrayShape(name: string): { length: number; open: boolean } | undefined {
    const match = /^\[(\d+)(\.\.)?\]$/.exec(name);
    return match ? { length: Number(match[1]), open: match[2] !== undefined } : undefined;
}

/** An array pattern of shape `row` matches every array of shape `query`: `[k..]` covers `[n]` and `[n..]` for n ≥ k. */
function coversShape(row: string, query: string): boolean {
    const r = arrayShape(row), q = arrayShape(query);
    return !!r && !!q && r.open && q.length >= r.length;
}

function stringValue(raw: string): string {
    return raw.length >= 2 && (raw.startsWith('"') || raw.startsWith("'")) ? raw.slice(1, -1) : raw;
}
