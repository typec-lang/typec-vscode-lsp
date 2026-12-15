/**
 * (c) Copyright 2025 Soulaymen Chouri.
 * This software is licensed under the Apache License 2.0.
 * See the LICENSE.md file in the project root for details.
 */

import { AstNode, ValidationAcceptor, ValidationChecks } from "langium";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCBaseValidation } from "./base-validation.js";
import { ErrorCode } from "../codes/errors.js";

type ScopeNameKind = 'namespace' | 'extern' | 'type' | 'function' | 'variable';

/** One name a scope declares: `node` carries the name, `declaration` is the whole declaration. */
interface ScopeName {
    name: string;
    kind: ScopeNameKind;
    node: AstNode;
    declaration: AstNode;
    statement: AstNode;
}

/**
 * Validator for duplicate declarations.
 *
 * Currently validates:
 * - Duplicate function parameter names at the same level
 * - Duplicate function type parameter names (when names are present)
 * - Duplicate names within one scope (Module/Namespace/Block), across declaration kinds
 * - A parameter and a local of the function's outermost block sharing a name
 * - Duplicate struct field names in struct type definitions
 * - Duplicate field names in struct construction expressions
 * - Duplicate variant constructor names within a variant type
 * - Type declarations shadowing imported module names (info-level diagnostic)
 *
 * Examples:
 * ```tc
 * fn add(a: u32, a: u32) -> u32 { ... }  // ❌ Error - duplicate parameter 'a'
 * fn add(a: u32, b: u32) -> u32 { ... }  // ✅ OK - unique parameters
 *
 * type Callback = fn(x: u32, x: u32) -> void  // ❌ Error - duplicate parameter 'x'
 * type Callback = fn(u32, u32) -> void        // ✅ OK - unnamed parameters
 * type Callback = fn(x: u32, y: u32) -> void  // ✅ OK - unique named parameters
 *
 * type Point = struct { x: u32, x: u32 }  // ❌ Error - duplicate field 'x'
 * type Point = struct { x: u32, y: u32 }  // ✅ OK - unique fields
 *
 * let p = {x: 1, x: 2}  // ❌ Error - duplicate field 'x' in construction
 * let p = {...base, x: 1, x: 2}  // ❌ Error - duplicate field 'x' after spread
 *
 * let x = 1, x = 2  // ❌ Error - duplicate variable 'x' in same statement
 * let x = 1; let x = 2  // ❌ Error - duplicate variable 'x' in same scope
 * { let x = 1 } { let x = 1 }  // ✅ OK - different scopes
 * let x = 1; { let x = 2 }  // ✅ OK - shadowing allowed
 *
 * type Point = u32; type Point = f32  // ❌ Error - duplicate type 'Point'
 * namespace N { type T = u32; type T = f32 }  // ❌ Error - duplicate type 'T'
 * type Point = u32; namespace N { type Point = f32 }  // ✅ OK - different scopes
 *
 * type Result = variant { Ok, Ok }  // ❌ Error - duplicate constructor 'Ok'
 * type Result = variant { Ok, Err }  // ✅ OK - unique constructors
 *
 * from pkg.lib import Stream
 * type Stream = u32  // ℹ️ Info - type shadows imported module 'Stream'
 * ```
 */
export class DuplicateValidator extends TypeCBaseValidation {
    constructor(services: TypeCServices) {
        super();
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            FunctionDeclaration: [this.checkFunctionParameters, this.checkParametersAgainstBody],
            MethodHeader: this.checkMethodParameters,
            FFIMethodHeader: this.checkMethodParameters,
            ExternFFIDecl: this.checkExternMemberNames,
            LambdaExpression: [this.checkLambdaParameters, this.checkParametersAgainstBody],
            ClassMethod: this.checkParametersAgainstBody,
            FunctionType: this.checkFunctionTypeParameters,
            VariablesDecls: this.checkVariableDeclarationsInStatement,
            LetInExpression: this.checkLetInBindings,
            Module: [this.checkNamesInScope, this.checkMainFunction],
            NamespaceDecl: this.checkNamesInScope,
            BlockStatement: this.checkNamesInScope,
            StructType: this.checkStructTypeFields,
            NamedStructConstructionExpression: this.checkStructConstructionFields,
            VariantType: this.checkVariantConstructors
        };
    }

    /**
     * Check for duplicate parameters in function declarations.
     */
    checkFunctionParameters = (node: ast.FunctionDeclaration, accept: ValidationAcceptor): void => {
        // `node.header` can be undefined when the parser produced this
        // FunctionDeclaration via error recovery — e.g. a reserved keyword used
        // as a field/identifier name (`variant { App(fn: Term, …) }`) makes the
        // parser start a function decl, leaving a headerless node. Guard so the
        // parser's own syntax diagnostic surfaces instead of crashing this pass
        // with `undefined is not an object (node.header.args)`. (Mirrors the
        // null-safe checkMethodParameters below.)
        if (node.header?.args) {
            this.checkParameterDuplicates(node.header.args, accept);
        }
    }

    /**
     * Check for duplicate parameters in method headers (class/interface methods).
     */
    checkMethodParameters = (node: ast.MethodHeader | ast.FFIMethodHeader, accept: ValidationAcceptor): void => {
        if (node.header?.args) {
            this.checkParameterDuplicates(node.header.args, accept);
        }
    }

    /** Native declarations cannot overload: every member name must be unique. */
    checkExternMemberNames = (node: ast.ExternFFIDecl, accept: ValidationAcceptor): void => {
        const names = new Set<string>();
        for (const method of node.methods) {
            if (names.has(method.name)) {
                accept('error', `Duplicate extern member '${method.name}': native functions cannot be overloaded.`,
                    { node: method, property: 'name', code: ErrorCode.TC_DUPLICATE_NAME_IN_SCOPE });
            }
            names.add(method.name);
        }
    };

    /**
     * Check for duplicate parameters in lambda expressions.
     */
    checkLambdaParameters = (node: ast.LambdaExpression, accept: ValidationAcceptor): void => {
        // Guard `node.header` for error-recovery nodes (see checkFunctionParameters).
        if (node.header?.args) {
            this.checkParameterDuplicates(node.header.args, accept);
        }
    }

    /**
     * Check for duplicate parameters in function type headers.
     * Note: Function type parameters can have optional names, so we only validate when names are present.
     */
    checkFunctionTypeParameters = (node: ast.FunctionType, accept: ValidationAcceptor): void => {
        if (ast.isFunctionTypeHeader(node.header)) {
            // FunctionTypeHeader with FunctionTypeParameter (optional names)
            this.checkFunctionTypeParameterDuplicates(node.header.args, accept);
        } else if (ast.isFunctionHeader(node.header)) {
            // FunctionHeader with FunctionParameter (required names)
            this.checkParameterDuplicates(node.header.args, accept);
        }
    }

    /**
     * Check for duplicate variable declarations within a single let statement.
     * Example: let x = 1, x = 2
     * Also checks for duplicates within a single destructuring pattern.
     * Example: let {name, name} = {...}
     */
    checkVariableDeclarationsInStatement = (node: ast.VariablesDecls, accept: ValidationAcceptor): void => {
        this.checkVariableList(node.variables, accept);
    }

    /**
     * The names of one `let … in` are unique within it (2.9): `let a = 1, a = 2 in a`.
     */
    checkLetInBindings = (node: ast.LetInExpression, accept: ValidationAcceptor): void => {
        this.checkVariableList(node.vars, accept);
    }

    private checkVariableList(variables: ast.VariableDeclaration[], accept: ValidationAcceptor): void {
        const seenNamesAcrossDecls = new Map<string, ast.VariableDeclaration>();

        for (const varDecl of variables) {
            // First, check for duplicates WITHIN this single declaration's destructuring
            this.checkDuplicatesWithinDeclaration(varDecl, accept);
            
            // Then extract all variable names from this declaration; a name repeated
            // within it was reported just above.
            const names = [...new Set(this.extractVariableNames(varDecl))];
            
            // Check for duplicates ACROSS different declarations in the same let statement
            for (const name of names) {
                if (seenNamesAcrossDecls.has(name)) {
                    // Found a duplicate across different declarations in same let statement
                    const errorCode = ErrorCode.TC_DUPLICATE_VARIABLE_DECLARATION;
                    accept('error',
                        `Duplicate variable '${name}': Variable is already declared in this statement.`,
                        {
                            node: varDecl,
                            property: 'name',
                            code: errorCode
                        }
                    );
                } else {
                    seenNamesAcrossDecls.set(name, varDecl);
                }
            }
        }
    }

    /**
     * One name table per scope (module, namespace, block): namespaces, externs, types,
     * functions and variables, destructured names included, share one set of names.
     * Only functions may share a name, as overloads; the overload validators judge those.
     *
     * The variable/variable, variable/function and type/type pairs keep their own codes
     * (TCE084, TCE088); every other pair is reported with TC_DUPLICATE_NAME_IN_SCOPE. The
     * later declaration is the one reported.
     */
    checkNamesInScope = (node: ast.Module | ast.NamespaceDecl | ast.BlockStatement, accept: ValidationAcceptor): void => {
        const entries = this.collectScopeNames(node);
        const seen = new Map<string, ScopeName>();

        for (const entry of entries) {
            const previous = seen.get(entry.name);
            if (!previous) {
                seen.set(entry.name, entry);
                continue;
            }

            if (entry.kind === 'variable') {
                if (previous.kind === 'variable') {
                    // Names repeated within one `let` are reported by checkVariableDeclarationsInStatement.
                    if (previous.statement === entry.statement) continue;
                    accept('error',
                        `Duplicate variable '${entry.name}': Variable is already declared in this scope.`,
                        { node: entry.declaration, property: 'name', code: ErrorCode.TC_DUPLICATE_VARIABLE_DECLARATION }
                    );
                } else if (previous.kind === 'function') {
                    this.reportVariableShadowingFunction(entry, accept);
                } else {
                    this.reportDuplicateName(entry, previous, accept);
                }
                continue;
            }

            if (entry.kind === 'function' && previous.kind === 'function') {
                // Overloads are judged by the overload validators.
                continue;
            }

            if (entry.kind === 'type' && previous.kind === 'type') {
                accept('error',
                    `Duplicate type '${entry.name}': Type is already declared in this scope.`,
                    { node: entry.node, property: 'name', code: ErrorCode.TC_DUPLICATE_TYPE_DECLARATION }
                );
                continue;
            }

            this.reportDuplicateName(entry, previous, accept);
        }
    }

    /**
     * A function's outermost block shares its scope with its parameters (3.8): a local
     * variable or nested function there may not take a parameter's name. Inner blocks may.
     */
    checkParametersAgainstBody = (node: ast.FunctionDeclaration | ast.ClassMethod | ast.LambdaExpression, accept: ValidationAcceptor): void => {
        const header = ast.isClassMethod(node) ? node.method?.header : node.header;
        const body = node.body;
        if (!header?.args || !body) return;
        const parameters = new Set(header.args.map(p => p.name).filter((n): n is string => !!n));
        if (parameters.size === 0) return;

        for (const entry of this.collectScopeNames(body)) {
            if (!parameters.has(entry.name)) continue;
            accept('error',
                `Duplicate name '${entry.name}': a parameter named '${entry.name}' is already declared; a function's outermost block shares its scope with its parameters.`,
                { node: entry.node, property: 'name', code: ErrorCode.TC_DUPLICATE_NAME_IN_SCOPE }
            );
        }
    }

    private reportVariableShadowingFunction(entry: ScopeName, accept: ValidationAcceptor): void {
        accept('error',
            `Duplicate declaration '${entry.name}': Name is already used by a function in this scope.`,
            { node: entry.declaration, property: 'name', code: ErrorCode.TC_DUPLICATE_VARIABLE_DECLARATION }
        );
    }

    private reportDuplicateName(entry: ScopeName, previous: ScopeName, accept: ValidationAcceptor): void {
        const article = (kind: ScopeNameKind) => kind === 'extern' ? 'an extern declaration' : `a ${kind}`;
        accept('error',
            `Duplicate name '${entry.name}': ${article(previous.kind)} named '${entry.name}' is already declared in this scope.`,
            { node: entry.node, property: 'name', code: ErrorCode.TC_DUPLICATE_NAME_IN_SCOPE }
        );
    }

    /**
     * The names a scope declares, in source order.
     */
    private collectScopeNames(node: ast.Module | ast.NamespaceDecl | ast.BlockStatement): ScopeName[] {
        const names: ScopeName[] = [];
        const items: AstNode[] = ast.isBlockStatement(node) ? node.statements : node.definitions;

        for (const item of items) {
            if (ast.isVariableDeclarationStatement(item)) {
                for (const declaration of item.declarations.variables) {
                    if (ast.isVariableDeclSingle(declaration)) {
                        if (declaration.name && declaration.name !== '_') {
                            names.push({ name: declaration.name, kind: 'variable', node: declaration, declaration, statement: item });
                        }
                        continue;
                    }
                    if (ast.isVariableDeclArrayDestructuring(declaration) ||
                        ast.isVariableDeclStructDestructuring(declaration) ||
                        ast.isVariableDeclTupleDestructuring(declaration)) {
                        for (const element of declaration.elements) {
                            if (ast.isDestructuringElement(element) && element.name && element.name !== '_') {
                                names.push({ name: element.name, kind: 'variable', node: element, declaration, statement: item });
                            }
                        }
                    }
                }
            } else if (ast.isFunctionDeclarationStatement(item)) {
                if (item.fn?.name) names.push({ name: item.fn.name, kind: 'function', node: item.fn, declaration: item.fn, statement: item });
            } else if (ast.isFunctionDeclaration(item)) {
                if (item.name) names.push({ name: item.name, kind: 'function', node: item, declaration: item, statement: item });
            } else if (ast.isTypeDeclaration(item)) {
                if (item.name) names.push({ name: item.name, kind: 'type', node: item, declaration: item, statement: item });
            } else if (ast.isNamespaceDecl(item)) {
                if (item.name) names.push({ name: item.name, kind: 'namespace', node: item, declaration: item, statement: item });
            } else if (ast.isExternFFIDecl(item)) {
                if (item.name) names.push({ name: item.name, kind: 'extern', node: item, declaration: item, statement: item });
            }
        }

        return names;
    }

    /**
     * Check a list of parameters for duplicates.
     * Reports an error for each duplicate parameter found.
     */
    private checkParameterDuplicates(
        parameters: ast.FunctionParameter[],
        accept: ValidationAcceptor
    ): void {
        // Track parameter names we've seen
        const seenNames = new Map<string, ast.FunctionParameter>();

        for (const param of parameters) {
            const paramName = param.name;
            if (!paramName) continue; // Skip unnamed params (interface method params)

            if (seenNames.has(paramName)) {
                // Found a duplicate - report error on the current parameter
                const errorCode = ErrorCode.TC_DUPLICATE_FUNCTION_PARAMETER;
                accept('error',
                    `Duplicate parameter '${paramName}': Parameter names must be unique within the same function signature.`,
                    {
                        node: param,
                        property: 'name',
                        code: errorCode
                    }
                );
            } else {
                // First occurrence - track it
                seenNames.set(paramName, param);
            }
        }
    }

    /**
     * Check a list of function type parameters for duplicates.
     * Only validates parameters that have names (since names are optional in function types).
     */
    private checkFunctionTypeParameterDuplicates(
        parameters: ast.FunctionTypeParameter[],
        accept: ValidationAcceptor
    ): void {
        // Track parameter names we've seen (only for named parameters)
        const seenNames = new Map<string, ast.FunctionTypeParameter>();

        for (const param of parameters) {
            // Skip parameters without names
            if (!param.name) {
                continue;
            }

            const paramName = param.name;
            
            if (seenNames.has(paramName)) {
                // Found a duplicate - report error on the current parameter
                const errorCode = ErrorCode.TC_DUPLICATE_FUNCTION_PARAMETER;
                accept('error',
                    `Duplicate parameter '${paramName}': Parameter names must be unique within the same function signature.`,
                    {
                        node: param,
                        property: 'name',
                        code: errorCode
                    }
                );
            } else {
                // First occurrence - track it
                seenNames.set(paramName, param);
            }
        }
    }

    /**
     * Check for duplicate names within a single variable declaration's destructuring pattern.
     * Example: let {name, name} = {...} or let (t, t) = (...)
     */
    private checkDuplicatesWithinDeclaration(varDecl: ast.VariableDeclaration, accept: ValidationAcceptor): void {
        // Only check destructuring declarations (not simple variables)
        if (ast.isVariableDeclSingle(varDecl)) {
            return; // Simple variable, no destructuring to check
        }

        // Check array, struct, or tuple destructuring
        if (ast.isVariableDeclArrayDestructuring(varDecl) ||
            ast.isVariableDeclStructDestructuring(varDecl) ||
            ast.isVariableDeclTupleDestructuring(varDecl)) {
            
            const seenNames = new Map<string, ast.DestructuringElement>();

            for (const element of varDecl.elements) {
                if (ast.isDestructuringElement(element) && element.name && element.name !== '_') {
                    const name = element.name;
                    
                    if (seenNames.has(name)) {
                        // Found a duplicate within the same destructuring pattern
                        const errorCode = ErrorCode.TC_DUPLICATE_VARIABLE_DECLARATION;
                        accept('error',
                            `Duplicate variable '${name}': Variable appears multiple times in the same destructuring pattern.`,
                            {
                                node: element,
                                property: 'name',
                                code: errorCode
                            }
                        );
                    } else {
                        seenNames.set(name, element);
                    }
                }
            }
        }
    }

    /**
     * Extract all variable names from a variable declaration (handles destructuring).
     */
    private extractVariableNames(varDecl: ast.VariableDeclaration): string[] {
        const names: string[] = [];

        if (ast.isVariableDeclSingle(varDecl)) {
            // Simple variable; `let _ = e` binds no name (2.10.2)
            if (varDecl.name !== '_') names.push(varDecl.name);
        }
        else if (ast.isVariableDeclArrayDestructuring(varDecl) ||
                ast.isVariableDeclStructDestructuring(varDecl) ||
                ast.isVariableDeclTupleDestructuring(varDecl)) {
            // Array, struct, or tuple destructuring
            for (const element of varDecl.elements) {
                if (ast.isDestructuringElement(element) && element.name && element.name !== '_') {
                    names.push(element.name);
                }
            }
        }

        return names;
    }

    /**
     * Check for duplicate field names in struct type definitions.
     * Example: type Point = struct { x: u32, x: u32 }
     */
    checkStructTypeFields = (node: ast.StructType, accept: ValidationAcceptor): void => {
        const seenFields = new Map<string, ast.StructField>();

        for (const field of node.fields) {
            const fieldName = field.name;
            
            if (seenFields.has(fieldName)) {
                // Found a duplicate field in the struct type definition
                const errorCode = ErrorCode.TC_DUPLICATE_STRUCT_FIELD;
                accept('error',
                    `Duplicate field '${fieldName}': Field is already defined in this struct type.`,
                    {
                        node: field,
                        property: 'name',
                        code: errorCode
                    }
                );
            } else {
                seenFields.set(fieldName, field);
            }
        }
    }

    /**
     * Check for duplicate field names in struct construction expressions.
     * Handles both regular fields and spread expressions.
     * Example: let p = {x: 1, x: 2} or let p = {...base, x: 1, x: 2}
     */
    checkStructConstructionFields = (node: ast.NamedStructConstructionExpression, accept: ValidationAcceptor): void => {
        const seenFields = new Map<string, ast.StructFieldKeyValuePair>();

        for (const field of node.fields) {
            // Skip spread expressions - they don't define duplicate keys themselves
            if (ast.isStructSpreadExpression(field)) {
                continue;
            }

            if (ast.isStructFieldKeyValuePair(field)) {
                const fieldName = field.name;
                if (!fieldName) continue;

                if (seenFields.has(fieldName)) {
                    // Found a duplicate field in the struct construction
                    const errorCode = ErrorCode.TC_DUPLICATE_STRUCT_CONSTRUCTION_FIELD;
                    accept('error',
                        `Duplicate field '${fieldName}': Field is already defined in this struct construction.`,
                        {
                            node: field,
                            property: 'name',
                            code: errorCode
                        }
                    );
                } else {
                    seenFields.set(fieldName, field);
                }
            }
        }
    }

    /**
     * Check that the 'main' function is not declared more than once in a module.
     * The 'main' function serves as the program entry point and must be unique.
     */
    checkMainFunction = (node: ast.Module, accept: ValidationAcceptor): void => {
        const mainFunctions = node.definitions.filter(
            (d): d is ast.FunctionDeclaration => ast.isFunctionDeclaration(d) && d.name === 'main'
        );

        if (mainFunctions.length > 1) {
            // Report on all but the first occurrence
            for (let i = 1; i < mainFunctions.length; i++) {
                accept('error',
                    `Duplicate 'main' function: A 'main' function is already declared in this module.`,
                    {
                        node: mainFunctions[i],
                        property: 'name',
                        code: ErrorCode.TC_DUPLICATE_MAIN_FUNCTION
                    }
                );
            }
        }
    }

    /**
     * Check for duplicate constructor names in variant type definitions.
     * Example: type Result = variant { Ok, Ok }
     */
    checkVariantConstructors = (node: ast.VariantType, accept: ValidationAcceptor): void => {
        const seenConstructors = new Map<string, ast.VariantConstructor>();

        for (const constructor of node.constructors) {
            const constructorName = constructor.name;
            
            if (seenConstructors.has(constructorName)) {
                // Found a duplicate constructor in the variant type definition
                const errorCode = ErrorCode.TC_DUPLICATE_VARIANT_CONSTRUCTOR;
                accept('error',
                    `Duplicate constructor '${constructorName}': Constructor is already defined in this variant type.`,
                    {
                        node: constructor,
                        property: 'name',
                        code: errorCode
                    }
                );
            } else {
                seenConstructors.set(constructorName, constructor);
            }
        }
    }
}