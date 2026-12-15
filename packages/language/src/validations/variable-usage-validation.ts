import { AstNode, AstUtils, ValidationAcceptor, ValidationChecks } from "langium";
import * as ast from "../generated/ast.js";
import { ErrorCode } from "../codes/errors.js";
import { WarningCode } from "../codes/warnings.js";
import { TypeCBaseValidation } from "./base-validation.js";
import { enclosing, isFunctionOrMethod } from "../enclosing.js";
import { globalUnitOf } from "../flow/global-reads.js";

/**
 * decl.used-before-declaration (2.5.9, 2.9, 3.8).
 *
 * A local variable is reserved throughout its block but cannot be read before its
 * declaration, including in its own initializer. A nested function is visible from its
 * declaration to the end of its block, and may call itself.
 *
 * "Before" is textual: a read from a nested block, a lambda or a nested function written
 * before the declaration is an error too, as is a lambda reading the variable it
 * initializes.
 *
 * Module and namespace declarations are visible in their whole scope; only a global's own
 * initializer is checked. let-in ordering is enforced by the scope provider.
 */
export class TypeCVariableUsageValidator extends TypeCBaseValidation {
    /** Per function or method: the names its references read. */
    private readonly reads = new WeakMap<AstNode, Set<string>>();

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            QualifiedReference: this.checkVariableUsage,
            VariableDeclSingle: this.checkUnusedLocal,
            DestructuringElement: this.checkUnusedLocal,
        };
    }

    /**
     * variable.unused (2.10.2): a local variable, a destructured name or a let-in binding
     * that no reference reads. `_` and names starting with `_` are exempt; a global and a
     * class field are not locals. Assigning a variable does not read it.
     *
     * Reads are counted by name over the whole function or method the local is in, nested
     * functions and lambdas included, as the compiler counts them (`check_unused_locals`): a
     * read of another local of the same name keeps this one quiet. A local of a lambda that is
     * in no function (a global's or an attribute's initializer) is not checked.
     */
    private checkUnusedLocal = (node: ast.VariableDeclSingle | ast.DestructuringElement, accept: ValidationAcceptor): void => {
        const name = node.name;
        if (!name || name.startsWith('_')) return;
        const owner = enclosing(node, isLocalOwner);
        if (!owner || !isFunctionOrMethod(owner)) return;
        if (this.readNames(owner).has(name)) return;
        accept('warning', `'${name}' is never read`, { node, property: 'name', code: WarningCode.TC_VARIABLE_UNUSED });
    };

    private readNames(owner: AstNode): Set<string> {
        let reads = this.reads.get(owner);
        if (reads) return reads;
        reads = new Set();
        for (const n of AstUtils.streamAllContents(owner)) {
            if (ast.isQualifiedReference(n) && !this.isAssignedOnly(n)) reads.add(n.reference.$refText);
            // a name a pattern is qualified by (`X.Ok`) is read too, as in the compiler
            else if (insidePattern(n, owner)) for (const r of AstUtils.streamReferences(n)) reads.add(r.reference.$refText);
        }
        this.reads.set(owner, reads);
        return reads;
    }

    /** The direct target of `=` is written, not read; a target in a tuple counts as read, as in the compiler. */
    private isAssignedOnly(ref: ast.QualifiedReference): boolean {
        const parent = ref.$container;
        return ast.isBinaryExpression(parent) && parent.op === '=' && parent.left === ref;
    }

    private checkVariableUsage = (node: ast.QualifiedReference, accept: ValidationAcceptor): void => {
        const ref = node.reference?.ref;
        if (!ref) {
            // Unresolved: the linker reports it.
            return;
        }

        if (ast.isFunctionDeclaration(ref)) {
            this.checkNestedFunctionUsage(node, ref, accept);
            return;
        }

        if (!ast.isVariableDeclaration(ref) && !ast.isDestructuringElement(ref)) {
            return;
        }

        const declarationContainer = this.findDeclarationContainer(ref);
        if (!declarationContainer) {
            return;
        }

        if (ast.isBlockStatement(declarationContainer)) {
            if (this.isUsedBeforeDeclaredInBlock(node, ref, declarationContainer)) {
                accept('error',
                    `Variable '${this.getVariableName(ref)}' is used before its declaration.`,
                    { node, code: ErrorCode.TC_USED_BEFORE_DECLARATION }
                );
            } else if (this.isUsedInOwnInitializer(node, ref)) {
                this.reportOwnInitializer(node, ref, accept);
            }
            return;
        }

        // a global that reads itself is global.initializer-cycle (2.4.2), reported by the order check
        if (this.isUsedInOwnInitializer(node, ref) && !globalUnitOf(ref)) {
            this.reportOwnInitializer(node, ref, accept);
        }
    }

    private reportOwnInitializer(node: ast.QualifiedReference, ref: ast.VariableDeclaration | ast.DestructuringElement, accept: ValidationAcceptor): void {
        accept('error',
            `Variable '${this.getVariableName(ref)}' is used before its declaration: a variable cannot be read in its own initializer.`,
            { node, code: ErrorCode.TC_USED_BEFORE_DECLARATION }
        );
    }

    /**
     * A nested function (declared by a statement in a block) is visible from its
     * declaration on; a call inside its own body is allowed.
     */
    private checkNestedFunctionUsage(node: ast.QualifiedReference, ref: ast.FunctionDeclaration, accept: ValidationAcceptor): void {
        const statement = ref.$container;
        if (!ast.isFunctionDeclarationStatement(statement)) return;
        const block = statement.$container;
        if (!ast.isBlockStatement(block)) return;
        const usageStatement = this.findContainingStatement(node, block);
        if (!usageStatement) return;
        if (block.statements.indexOf(usageStatement) < block.statements.indexOf(statement)) {
            accept('error',
                `Function '${ref.name}' is used before its declaration.`,
                { node, code: ErrorCode.TC_USED_BEFORE_DECLARATION }
            );
        }
    }

    /**
     * Get the variable name from a declaration or destructuring element.
     */
    private getVariableName(decl: ast.VariableDeclaration | ast.DestructuringElement): string {
        if (ast.isVariableDeclaration(decl)) {
            return decl.name;
        }
        return decl.name || '_';
    }

    /**
     * Find the container where the variable is declared.
     * This could be a BlockStatement, Module, LetInExpression, etc.
     */
    private findDeclarationContainer(decl: ast.VariableDeclaration | ast.DestructuringElement): AstNode | undefined {
        let current: AstNode | undefined = decl;
        
        while (current) {
            // For simple variable declarations
            if (ast.isVariableDeclaration(current)) {
                current = current.$container;
                continue;
            }
            
            // For destructuring elements
            if (ast.isDestructuringElement(current)) {
                current = current.$container;
                continue;
            }

            // For variables declarations statement
            if (ast.isVariablesDeclarations(current)) {
                current = current.$container;
                continue;
            }

            // For variable declaration statements
            if (ast.isVariableDeclarationStatement(current)) {
                current = current.$container;
                continue;
            }

            // Found a scope container
            if (ast.isBlockStatement(current) || 
                ast.isModule(current) || 
                ast.isLetInExpression(current) ||
                ast.isForStatement(current)) {
                return current;
            }

            current = current.$container;
        }

        return undefined;
    }

    /**
     * Check if a variable is used before it's declared in a block statement.
     */
    private isUsedBeforeDeclaredInBlock(
        usage: ast.QualifiedReference, 
        decl: ast.VariableDeclaration | ast.DestructuringElement, 
        block: ast.BlockStatement
    ): boolean {
        // Find the statement containing the declaration
        const declStatement = this.findContainingStatement(decl, block);
        if (!declStatement) {
            return false;
        }

        // Find the statement containing the usage
        const usageStatement = this.findContainingStatement(usage, block);
        if (!usageStatement) {
            return false;
        }

        // Get the indices of both statements in the block
        const declIndex = block.statements.indexOf(declStatement);
        const usageIndex = block.statements.indexOf(usageStatement);

        // The usage may sit in a nested block, lambda or nested function: the statement
        // of the declaring block that holds it decides.
        return declIndex >= 0 && usageIndex >= 0 && usageIndex < declIndex;
    }

    /**
     * Find the statement in a block that contains the given node.
     */
    private findContainingStatement(node: AstNode, block: ast.BlockStatement): ast.Statement | undefined {
        let current: AstNode | undefined = node;

        while (current && current !== block) {
            if (ast.isStatement(current) && block.statements.includes(current)) {
                return current;
            }
            current = current.$container;
        }

        return undefined;
    }

    /**
     * Check if a variable is used in its own initializer.
     * Example: let x = x + 1; // Error: x used in its own initializer
     */
    private isUsedInOwnInitializer(usage: ast.QualifiedReference, decl: ast.VariableDeclaration | ast.DestructuringElement): boolean {
        // Find the variable declaration that contains this declaration
        let varDecl: ast.VariableDeclaration | undefined;
        
        if (ast.isVariableDeclaration(decl)) {
            varDecl = decl;
        } else if (ast.isDestructuringElement(decl)) {
            // For destructuring, find the parent variable declaration
            let current: AstNode | undefined = decl.$container;
            while (current) {
                if (ast.isVariableDeclaration(current)) {
                    varDecl = current;
                    break;
                }
                current = current.$container;
            }
        }

        if (!varDecl || !varDecl.initializer) {
            return false;
        }

        // Check if the usage is within the initializer
        return AstUtils.hasContainerOfType(usage, (n): n is ast.Expression => n === varDecl.initializer);
    }
}

/** What owns a local for variable.unused: a function or a method; a lambda's locals are its function's. */
function isLocalOwner(node: AstNode): node is AstNode {
    return ast.isFunctionDeclaration(node) || ast.isClassMethod(node) || ast.isImplementationMethodDecl(node) ||
        ast.isModule(node) || ast.isNamespaceDecl(node) || ast.isClassType(node) || ast.isImplementationType(node) ||
        ast.isStructPrototypeDeclaration(node);
}

/** A node in a match pattern: its names are read when the arm is tried. */
function insidePattern(node: AstNode, owner: AstNode): boolean {
    for (let n: AstNode | undefined = node; n && n !== owner; n = n.$container) if (n.$type.includes('Pattern')) return true;
    return false;
}
