import { ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/** Fields in one struct type, join or literal (Appendix C). */
export const MAX_STRUCT_FIELDS = 255;
/** Type parameters of one declaration: the reference compiler's limit (Appendix C). */
export const MAX_TYPE_PARAMETERS = 16;

/**
 * System limits (Appendix C): a struct type, struct join or struct literal has at most 255
 * fields [struct.field-limit]; a declaration has at most 16 type parameters
 * [generic.parameter-limit].
 */
export class TypeCLimitValidator extends TypeCTypedValidation {
    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            StructType: this.checkStructType,
            JoinType: this.checkJoin,
            NamedStructConstructionExpression: this.checkStructLiteral,
            FunctionDeclaration: this.checkTypeParameters,
            TypeDeclaration: this.checkTypeParameters,
            MethodHeader: this.checkMethodTypeParameters,
        };
    }

    checkStructType = (node: ast.StructType, accept: ValidationAcceptor): void => {
        if (node.fields.length <= MAX_STRUCT_FIELDS) return;
        accept('error', `This struct type declares ${node.fields.length} fields: a struct holds at most ${MAX_STRUCT_FIELDS}.`,
            { node, code: ErrorCode.TC_STRUCT_FIELD_LIMIT });
    };

    checkJoin = (node: ast.JoinType, accept: ValidationAcceptor): void => {
        if (ast.isJoinType(node.$container)) return;
        const joined = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node)));
        if (!joined || joined.fields.length <= MAX_STRUCT_FIELDS) return;
        accept('error', `This join has ${joined.fields.length} fields: a struct holds at most ${MAX_STRUCT_FIELDS}.`,
            { node, code: ErrorCode.TC_STRUCT_FIELD_LIMIT });
    };

    checkStructLiteral = (node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void => {
        const literal = this.typeUtils.asStructType(this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node)));
        const count = Math.max(node.fields.length, literal?.fields.length ?? 0);
        if (count <= MAX_STRUCT_FIELDS) return;
        accept('error', `This struct literal has ${count} fields: a struct holds at most ${MAX_STRUCT_FIELDS}.`,
            { node, code: ErrorCode.TC_STRUCT_FIELD_LIMIT });
    };

    checkTypeParameters = (node: ast.FunctionDeclaration | ast.TypeDeclaration, accept: ValidationAcceptor): void => {
        const count = node.genericParameters?.length ?? 0;
        if (count <= MAX_TYPE_PARAMETERS) return;
        accept('error', `'${node.name}' declares ${count} type parameters: a declaration takes at most ${MAX_TYPE_PARAMETERS}.`,
            { node, property: 'name', code: ErrorCode.TC_GENERIC_PARAMETER_LIMIT });
    };

    checkMethodTypeParameters = (node: ast.MethodHeader, accept: ValidationAcceptor): void => {
        const count = node.genericParameters?.length ?? 0;
        if (count <= MAX_TYPE_PARAMETERS) return;
        accept('error', `'${node.names?.[0] ?? 'this method'}' declares ${count} type parameters: a declaration takes at most ${MAX_TYPE_PARAMETERS}.`,
            { node: node.genericParameters![MAX_TYPE_PARAMETERS], code: ErrorCode.TC_GENERIC_PARAMETER_LIMIT });
    };
}
