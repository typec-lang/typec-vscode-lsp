import { AstNode, AstNodeDescription, AstUtils, DefaultScopeComputation, interruptAndCheck, LangiumDocument, MultiMap } from "langium";
import { CancellationToken } from "vscode-languageserver";
import * as ast from "../generated/ast.js";
import * as scopeUtils from "./tc-scope-utils.js";
/**
 * In langium, scope computation is equivalent to static (default) lexical scope.
 */
export class TypeCScopeComputation extends DefaultScopeComputation {
    override collectExportedSymbols(document: LangiumDocument, cancelToken?: CancellationToken): Promise<AstNodeDescription[]> {
        const parseResult = document.parseResult.value;
        if (!ast.isModule(parseResult)) {
            return Promise.resolve([]);
        }
        nameShorthandFields(parseResult);
        return this.collectExportedSymbolsForNode(parseResult, document, this.exportFilter, cancelToken);
    }

    exportFilter(node: AstNode): Iterable<AstNode>{
        function isExportable(node: AstNode): boolean {
            if(ast.isNamespaceDecl(node)) {
                return !node.isLocal;
            }
        
            if(ast.isExternFFIDecl(node)) {
                return !node.isLocal;
            }
        
            if(ast.isTypeDeclaration(node)) {
                return !node.isLocal;
            }
        
            // each name of the statement is exported unless it is local (below)
            if(ast.isVariableDeclarationStatement(node)) {
                return true;
            }
        
            if(ast.isFunctionDeclaration(node)) {
                return !node.isLocal;
            }

            if(ast.isBuiltinDefinition(node)) {
                return true;
            }
    
            return false;
        }

        const items: AstNode[] = [];
        AstUtils.streamContents(node).forEach(item => {
            if(isExportable(item)) {
                if (ast.isVariableDeclarationStatement(item)) {
                    // Push individual variable declarations, not the statement
                    for (const v of item.declarations.variables) {
                        // `let _ = e` binds no name (2.10.2): nothing to export.
                        if (!v.isLocal && !isWildcardBinding(v)) {
                            items.push(...scopeUtils.declaredNames(v));
                        }
                    }
                } else {
                    items.push(item);
                }
            }
        });

        return items;
    }

    override async collectLocalSymbols(document: LangiumDocument, cancelToken = CancellationToken.None): Promise<MultiMap<AstNode, AstNodeDescription>> {
        const root = document.parseResult.value;
        const symbols = new MultiMap<AstNode, AstNodeDescription>();
        this.addLocalSymbol(root, document, symbols);
        for (const node of AstUtils.streamAllContents(root)) {
            await interruptAndCheck(cancelToken);
            this.addLocalSymbol(node, document, symbols);
        }
        return symbols;
    }

    override addLocalSymbol(container: AstNode, document: LangiumDocument, symbols: MultiMap<AstNode, AstNodeDescription>): void {
        const declarations = scopeUtils.getDeclarationsFromContainer(container);
        for (const declaration of declarations) {
            try {
                const name = this.nameProvider.getName(declaration);
                // `let _ = e` binds no name (2.10.2): it is never in scope.
                if (name && !isWildcardBinding(declaration)) {
                    symbols.add(container, this.descriptions.createDescription(declaration, name, document));
                }
                // Handle ClassMethod with multiple names (operator overloading)
                // The name provider returns the first name, but we need to add all names to the scope
                if (ast.isClassMethod(declaration) && declaration.method) {
                    for(const name of declaration.method.names) {
                        symbols.add(container, this.descriptions.createDescription(declaration, name, document));
                    }
                }
                // Handle MethodHeader with multiple names (operator overloading) - for interfaces
                else if (ast.isMethodHeader(declaration)) {
                    for(const name of declaration.names) {
                        symbols.add(container, this.descriptions.createDescription(declaration, name, document));
                    }
                }
            } catch  {
                // DO nothing
            }
        }
    }
}

/** A struct literal item `x` is short for `x: x` (2.9.11): it takes the name it refers to. */
function nameShorthandFields(root: AstNode): void {
    for (const node of AstUtils.streamAllContents(root)) {
        if (ast.isStructFieldKeyValuePair(node) && !node.name && ast.isQualifiedReference(node.expr)) {
            node.name = node.expr.reference.$refText;
        }
    }
}

/** `let _ = e`: a single-name declaration of the wildcard, which binds no name (2.10.2). */
function isWildcardBinding(node: AstNode): boolean {
    return ast.isVariableDeclSingle(node) && node.name === '_';
}
