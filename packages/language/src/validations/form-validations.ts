import { AstNode, AstUtils, GrammarUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { isErrorType } from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/** Operators that are built in and are never declared (2.9.13). */
const NOT_OVERLOADABLE = new Set(['&&', '||', '==', '!=', '??', '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
/** Built-in operators a constraint may not name (2.9.13). */
const NOT_CONSTRAINABLE = new Set(['&&', '||', '??']);

/** The braces hold nothing: a body with a token that starts no member is not judged empty. */
function closesItsBraces(node: AstNode): boolean {
    const open = GrammarUtils.findNodeForKeyword(node.$cstNode, '{');
    const close = GrammarUtils.findNodeForKeyword(node.$cstNode, '}');
    if (!open || !close) return false;
    return !AstUtils.getDocument(node).parseResult.parserErrors.some(error =>
        error.token.startOffset > open.offset && error.token.startOffset <= close.offset);
}

/**
 * Forms the grammar accepts so that their named rule, not syntax.invalid-source, reports them:
 * empty declarations and literals, built-in operators as methods, payload defaults, rest and
 * alternative patterns, and join overrides.
 */
export class TypeCFormValidator extends TypeCTypedValidation {
    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            StructType: this.checkStructType,
            ImplementationType: this.checkImplementationMembers,
            EnumType: this.checkEnumType,
            VariantType: this.checkVariantType,
            AnonymousStructConstructionExpression: this.checkEmptyStructLiteral,
            MethodHeader: this.checkOperatorName,
            OperatorConstraint: this.checkConstraintOperator,
            FunctionParameter: this.checkLambdaDefault,
            ArrayPattern: this.checkRest,
            StructPattern: this.checkRest,
            MatchCaseExpression: this.checkAlternatives,
            MatchCaseStatement: this.checkAlternatives,
            StructField: this.checkOverride,
        };
    }

    /** An implementation holds methods only; its attributes are declared in its header (3.1.18, B.5). */
    checkImplementationMembers = (node: ast.ImplementationType, accept: ValidationAcceptor): void => {
        const reported = new Set<number>();
        for (const attribute of node.strayAttributes ?? []) {
            const keyword = attribute.$cstNode && GrammarUtils.findNodesForKeyword(node.$cstNode, 'let')
                .filter(leaf => leaf.offset < attribute.$cstNode!.offset).pop();
            if (keyword && reported.has(keyword.offset)) continue;
            if (keyword) reported.add(keyword.offset);
            accept('error',
                `An implementation holds methods only: declare a required attribute in its header - 'impl (${attribute.name}: T) { ... }'.`,
                { node, range: keyword?.range ?? attribute.$cstNode?.range, code: ErrorCode.TC_INVALID_SOURCE });
        }
    };

    checkStructType = (node: ast.StructType, accept: ValidationAcceptor): void => {
        if (node.fields.length === 0 && closesItsBraces(node)) accept('error', 'A struct has at least one field.', { node, code: ErrorCode.TC_STRUCT_EMPTY });
    };

    checkEnumType = (node: ast.EnumType, accept: ValidationAcceptor): void => {
        if (node.cases.length === 0 && closesItsBraces(node)) accept('error', 'An enum has at least one case.', { node, code: ErrorCode.TC_ENUM_EMPTY });
    };

    checkVariantType = (node: ast.VariantType, accept: ValidationAcceptor): void => {
        if (node.constructors.length === 0 && closesItsBraces(node)) {
            accept('error', 'A variant has at least one constructor.', { node, code: ErrorCode.TC_VARIANT_EMPTY });
        }
        for (const constructor of node.constructors) {
            const seen = new Set<string>();
            for (const field of constructor.params) {
                if (seen.has(field.name)) {
                    accept('error', `Constructor '${constructor.name}' already has a payload named '${field.name}'.`,
                        { node: field, property: 'name', code: ErrorCode.TC_VARIANT_DUPLICATE_FIELD });
                }
                seen.add(field.name);
                if (field.defaultValue) {
                    accept('error', 'A constructor payload has no default value.', { node: field.defaultValue, code: ErrorCode.TC_VARIANT_DUPLICATE_FIELD });
                }
            }
        }
    };

    checkEmptyStructLiteral = (node: ast.AnonymousStructConstructionExpression, accept: ValidationAcceptor): void => {
        {
            accept('error', 'A struct literal has at least one field: `{}` is not a value.', { node, code: ErrorCode.TC_LITERAL_EMPTY_STRUCT });
        }
    };

    checkOperatorName = (node: ast.MethodHeader, accept: ValidationAcceptor): void => {
        if (ast.isInterfaceType(node.$container) && (node.genericParameters ?? []).length > 0) {
            accept('error', 'An interface method cannot have type parameters.',
                { node: node.genericParameters![0], code: ErrorCode.TC_GENERIC_INTERFACE_METHOD_CANNOT_OVERLOAD });
        }
        for (const name of node.names ?? []) {
            if (NOT_OVERLOADABLE.has(name)) {
                accept('error', `'${name}' is built in and cannot be declared as a method; use a named method instead.`,
                    { node, code: ErrorCode.TC_OPERATOR_NOT_OVERLOADABLE });
            }
        }
    };

    checkConstraintOperator = (node: ast.OperatorConstraint, accept: ValidationAcceptor): void => {
        if (NOT_CONSTRAINABLE.has(node.op)) {
            accept('error', `'${node.op}' is built in and cannot be named in an operator constraint.`,
                { node, code: ErrorCode.TC_OPERATOR_NOT_OVERLOADABLE });
        }
    };

    checkLambdaDefault = (node: ast.FunctionParameter, accept: ValidationAcceptor): void => {
        if (node.defaultValue && ast.isLambdaExpression(node.$container?.$container)) {
            accept('error', 'A lambda parameter has no default value.', { node: node.defaultValue, code: ErrorCode.TC_INTERFACE_DEFAULT_PARAM });
        }
    };

    checkRest = (node: ast.ArrayPattern | ast.StructPattern, accept: ValidationAcceptor): void => {
        const stray: AstNode[] = [...node.badRests, ...(ast.isArrayPattern(node) ? node.strayItems : node.strayFields)];
        if (stray.length === 0) return;
        const first = stray.reduce((a, b) => (a.$cstNode?.offset ?? 0) <= (b.$cstNode?.offset ?? 0) ? a : b);
        accept('error', 'A rest is one final `...name` or `..._`, after at least one field in a struct pattern.',
            { node: first, code: ErrorCode.TC_PATTERN_BAD_REST });
    };

    /** Alternatives `p1, p2 => …` bind the same names with the same types (2.9.24). */
    checkAlternatives = (node: ast.MatchCaseExpression | ast.MatchCaseStatement, accept: ValidationAcceptor): void => {
        if (node.morePatterns.length === 0) return;
        const alternatives = [node.pattern, ...node.morePatterns].map(p => this.bindingsOf(p));
        const [first, ...rest] = alternatives;
        for (const [index, other] of rest.entries()) {
            const names = [...first.keys()].sort().join(',');
            if (names !== [...other.keys()].sort().join(',')) {
                accept('error', 'Pattern alternatives bind the same names.', { node: node.morePatterns[index], code: ErrorCode.TC_PATTERN_ALTERNATIVE_BINDINGS });
                return;
            }
            for (const [name, binding] of first) {
                const a = this.typeProvider.getType(binding);
                const b = this.typeProvider.getType(other.get(name)!);
                if (isErrorType(a) || isErrorType(b)) continue;
                if (!this.typeUtils.areTypesEqual(a, b).success) {
                    accept('error', `Pattern alternatives give '${name}' different types: '${a.toString()}' and '${b.toString()}'.`,
                        { node: node.morePatterns[index], code: ErrorCode.TC_PATTERN_ALTERNATIVE_BINDINGS });
                    return;
                }
            }
        }
    };

    private bindingsOf(pattern: ast.MatchCasePattern): Map<string, AstNode> {
        const bindings = new Map<string, AstNode>();
        for (const n of [pattern, ...AstUtils.streamAllContents(pattern)]) {
            if (ast.isVariablePattern(n) && !this.typeProvider.isTypePattern(n)) bindings.set(n.name, n);
            else if (ast.isStructPatternField(n) && !n.pattern) bindings.set(n.name, n);
        }
        return bindings;
    }

    /** `@f: T` in the right struct of a join replaces the field `f` of the left side by a subtype (3.1.11). */
    checkOverride = (node: ast.StructField, accept: ValidationAcceptor): void => {
        if (!node.isOverride) return;
        let struct: AstNode = node.$container;
        while (ast.isNullableType(struct.$container) || ast.isConstType(struct.$container)) struct = struct.$container;
        const join = struct.$container;
        if (!ast.isJoinType(join) || join.right !== struct) {
            accept('error', `'@${node.name}' overrides a field of the left side of a join; there is none here.`,
                { node, property: 'name', code: ErrorCode.TC_STRUCT_OVERRIDE_UNKNOWN_FIELD });
            return;
        }
        const left = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(join.left)));
        if (!left) return;
        const field = left.fields.find(f => f.name === node.name);
        if (!field) {
            accept('error', `'@${node.name}' overrides no field: the left side has no field '${node.name}'.`,
                { node, property: 'name', code: ErrorCode.TC_STRUCT_OVERRIDE_UNKNOWN_FIELD });
            return;
        }
        const type = this.typeProvider.getType(node.type);
        if (isErrorType(type) || isErrorType(field.type)) return;
        if (!this.typeUtils.isAssignable(type, field.type).success) {
            accept('error', `'@${node.name}: ${type.toString()}' is not a subtype of the field's type '${field.type.toString()}'.`,
                { node, property: 'name', code: ErrorCode.TC_STRUCT_OVERRIDE_NOT_SUBTYPE });
        }
    };
}
