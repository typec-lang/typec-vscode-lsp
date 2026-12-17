import { AstUtils, GrammarUtils, isReference, type AstNode, type AstNodeDescription, type ReferenceInfo } from 'langium';
import { AbstractSemanticTokenProvider, DefaultCompletionProvider, type CompletionValueItem, type SemanticTokenAcceptor } from 'langium/lsp';
import { CompletionItemKind as Kind, MarkupKind } from 'vscode-languageserver';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import { formatFunctionParameters } from '../typing/type-factory.js';
import { isErrorType, isFunctionType } from '../typing/type-c-types.js';

// Keep completion icons and declaration/reference colors in sync.
function symbol(node: AstNode): [Kind, string] | undefined {
    switch (node.$type) {
        case 'TypeDeclaration': {
            if (!ast.isTypeDeclaration(node)) return;
            switch (node.definition?.$type) {
                case 'ClassType': return [Kind.Class, 'class'];
                case 'InterfaceType': return [Kind.Interface, 'interface'];
                case 'StructType': return [Kind.Struct, 'struct'];
                case 'VariantType': case 'EnumType': case 'StringEnumType': return [Kind.Enum, 'enum'];
                default: return [Kind.Class, 'type'];
            }
        }
        case 'ClassMethod': case 'ImplementationMethodDecl':
            return (ast.isClassMethod(node) || ast.isImplementationMethodDecl(node)) && node.method?.names.includes('init')
                ? [Kind.Constructor, 'method'] : [Kind.Method, 'method'];
        case 'MethodHeader': case 'BuiltinSymbolFn': return [Kind.Method, 'method'];
        case 'FunctionDeclaration': case 'FFIMethodHeader': return [Kind.Function, 'function'];
        case 'FunctionParameter': case 'FunctionTypeParameter': return [Kind.Variable, 'parameter'];
        case 'GenericType': return [Kind.TypeParameter, 'typeParameter'];
        case 'NamespaceDecl': case 'ExternFFIDecl': return [Kind.Module, 'namespace'];
        case 'EnumCase': return [Kind.EnumMember, 'enumMember'];
        case 'VariantConstructor': return [Kind.Constructor, 'enumMember'];
        case 'ClassAttributeDecl': case 'ImplementationAttributeDecl': case 'StructField':
        case 'VariantConstructorField': case 'BuiltinSymbolID': case 'StructFieldKeyValuePair':
        case 'StructPatternField': return [Kind.Field, 'property'];
        case 'VariableDeclSingle': case 'VariableDefinition': case 'VariablePattern':
        case 'DestructuringElement': case 'IteratorVar': case 'SelectRecvVar': case 'WhenBinder':
            return [ast.isVariableDeclSingle(node) && node.isConst ? Kind.Constant : Kind.Variable, 'variable'];
        default: return undefined;
    }
}

export class TypeCCompletionProvider extends DefaultCompletionProvider {
    constructor(private readonly services: TypeCServices) {
        super(services);
    }

    protected override createReferenceCompletionItem(candidate: AstNodeDescription, info: ReferenceInfo): CompletionValueItem {
        const { node, name } = candidate;
        const [kind, category] = (node && symbol(node)) ?? [Kind.Reference, 'reference'];
        const item: CompletionValueItem = { label: name, kind, sortText: '0' };
        if (!node) return item;

        const provider = this.services.typing.TypeProvider;
        const access = info.container;
        // Bind just this candidate without changing the incomplete document or its links.
        const target = ast.isMemberAccess(access) && access.expr && ast.isIdentifiableReference(node)
            ? { ...access, element: { ref: node, $refText: name } } : node;
        let type = provider.getType(target);
        if (target !== node && isErrorType(type)) type = provider.getType(node);
        const docs = this.services.documentation.DocumentationProvider.getCommentMarkdown(node);
        let signature = '';
        if (!isErrorType(type)) {
            if (isFunctionType(type) && (category === 'method' || category === 'function' || kind === Kind.Constructor)) {
                const result = (type.returnsNew ? 'new ' : '') + type.returnType.toString();
                const args = formatFunctionParameters(type.parameters, type.genericParameters);
                item.labelDetails = { detail: args, description: result };
                signature = type.fnType + ' ' + name + args + ' -> ' + result;
            } else {
                const owner = ast.isEnumCase(node) ? node.$container?.$container : undefined;
                const text = ast.isTypeDeclaration(owner) ? owner.name : type.toString();
                item.labelDetails = { description: text };
                signature = name + ': ' + text;
            }
        }
        item.detail = signature || category;
        if (docs || signature) {
            item.documentation = { kind: MarkupKind.Markdown, value: [
                signature && '```tc\n' + signature + '\n```', docs
            ].filter(Boolean).join('\n\n') };
        }
        return item;
    }
}

export class TypeCSemanticTokenProvider extends AbstractSemanticTokenProvider {
    protected override highlightElement(node: AstNode, accept: SemanticTokenAcceptor): void {
        const category = symbol(node)?.[1];
        if (category) {
            // Method names belong to the header, including aliases separated by |.
            const property = 'names' in node ? 'names' : 'name';
            for (const cst of GrammarUtils.findNodesForProperty(node.$cstNode, property)) {
                accept({ cst, type: category, modifier: 'declaration' });
            }
        }
        for (const { reference } of AstUtils.streamReferences(node)) {
            if (!isReference(reference) || !reference.$refNode || !reference.ref) continue;
            const type = symbol(reference.ref)?.[1];
            if (type) accept({ cst: reference.$refNode, type });
        }
    }
}
