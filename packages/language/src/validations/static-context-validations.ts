import { AstNode, AstUtils, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { isErrorType, isNullableType, isProcessType } from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";

/**
 * Static context validator for Type-C.
 *
 * Validates that static methods, static blocks, and static attributes
 * do not incorrectly reference instance-level constructs:
 * - `this` cannot be used in static methods or static blocks
 * - Instance members cannot be accessed in static contexts
 * - Static attributes/methods cannot use class template parameters
 */
export class TypeCStaticContextValidator extends TypeCTypedValidation {
    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            ThisExpression: this.checkThisInStaticContext,
            ClassAttributeDecl: [this.checkStaticAttributeTemplateUsage, this.checkMutableStatic],
            ClassMethod: this.checkStaticMethodTemplateUsage,
            ClassType: [this.checkStaticBlockTemplateUsage, this.checkStaticInitializationOrder],
            QualifiedReference: this.checkInstanceMemberInStaticContext,
        };
    }

    /** A static field holds const data or a shared handle (3.1.17). */
    checkMutableStatic = (node: ast.ClassAttributeDecl, accept: ValidationAcceptor): void => {
        if (!node.isStatic || node.isConst) return;
        const type = this.typeUtils.resolveDeepIfReference(this.typeProvider.getType(node));
        if (isErrorType(type) || this.typeUtils.isConstQualified(type)) return;
        const handle = isNullableType(type) ? this.typeUtils.resolveDeepIfReference(type.baseType) : type;
        if (isProcessType(handle) && handle.isShared) return;
        accept('error',
            `Static attribute '${node.name}' is mutable state shared by the whole program: declare it 'static const', or keep the state behind a shared handle ('shared<T>').`,
            { node, property: 'name', code: ErrorCode.TC_MUTABLE_STATIC });
    }

    /**
     * Check that static attributes don't use class template parameters.
     *
     * Static members exist at the class level, not per instance, so they cannot
     * depend on instance-specific type parameters. For example:
     *
     * ```tc
     * class C<T> {
     *     static let instance: T  // ❌ Error: static cannot use template T
     *     let value: T            // ✅ OK: non-static can use template T
     * }
     * ```
     *
     * However, static methods can have their own generic parameters:
     * ```tc
     * class C<T> {
     *     static fn get<U>(x: U) -> U { ... }  // ✅ OK: U is method's own generic
     * }
     * ```
     */
    checkStaticAttributeTemplateUsage = (node: ast.ClassAttributeDecl, accept: ValidationAcceptor): void => {
        // Only check static attributes
        if (!node.isStatic) {
            return;
        }

        // Get the containing class to access its generic parameters
        const classNode = AstUtils.getContainerOfType(node, ast.isClassType);
        if (!classNode) {
            return;
        }

        // Get the class's generic parameters (from the parent type declaration)
        const typeDecl = classNode.$container;
        if (!ast.isTypeDeclaration(typeDecl) || !typeDecl.genericParameters || typeDecl.genericParameters.length === 0) {
            return; // No class templates to check
        }

        // Get the class template parameter names
        const classTemplateNames = new Set(typeDecl.genericParameters.map(p => p.name));

        // Check if the attribute type uses any class template parameter
        if (node.type) {
            const usedTemplates = this.findUsedTemplates(node.type, classTemplateNames);
            if (usedTemplates.size > 0) {
                const templateList = Array.from(usedTemplates).join(', ');
                accept('error',
                    `Static attribute '${node.name}' cannot use class template parameter(s): ${templateList}. ` +
                    `Static members exist at the class level and cannot depend on instance-specific type parameters.`,
                    {
                        node: node.type,
                        code: ErrorCode.TC_STATIC_ATTRIBUTE_USES_CLASS_TEMPLATE
                    }
                );
            }
        }

        // The initializer runs once for the class: it names no class type parameter either.
        if (node.initializer) {
            const parameters = new Set<AstNode>(typeDecl.genericParameters);
            const use = AstUtils.streamAst(node.initializer).find(n => ast.isReferenceType(n) && !!n.field?.ref && parameters.has(n.field.ref));
            if (use && ast.isReferenceType(use)) {
                accept('error',
                    `The initializer of static attribute '${node.name}' cannot use class template parameter '${use.field?.$refText}'. ` +
                    `Static members exist at the class level and cannot depend on instance-specific type parameters.`,
                    { node: use, code: ErrorCode.TC_STATIC_ATTRIBUTE_USES_CLASS_TEMPLATE });
            }
        }
    }

    /**
     * The static attributes and static blocks of a class run in written order (3.1.17). An
     * attribute is read only when it has its value on every path to the read, is given its
     * value once, and has it when the class's static initialization ends. As the compiler's
     * `check_static_init_order`.
     */
    checkStaticInitializationOrder = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        const typeDecl = node.$container;
        const statics = node.attributes.filter(a => a.isStatic);
        if (!ast.isTypeDeclaration(typeDecl) || statics.length === 0) return;
        const className = typeDecl.name;
        const byName = new Map(statics.map(a => [a.name, a] as const));
        let def = new Set<ast.ClassAttributeDecl>(), may = new Set<ast.ClassAttributeDecl>();
        let loops = 0, dead = false;
        const attributeOf = (e: AstNode | undefined): ast.ClassAttributeDecl | undefined =>
            ast.isMemberAccess(e) && ast.isQualifiedReference(e.expr) && e.expr.reference?.$refText === className
                ? byName.get(e.element?.$refText ?? '') : undefined;
        const offset = (n: AstNode) => n.$cstNode?.offset ?? 0;
        const both = (a: Set<ast.ClassAttributeDecl>, b: Set<ast.ClassAttributeDecl>) => new Set([...a].filter(x => b.has(x)));
        const either = (a: Set<ast.ClassAttributeDecl>, b: Set<ast.ClassAttributeDecl>) => new Set([...a, ...b]);
        const has = (a: ast.ClassAttributeDecl) => dead || def.has(a);
        const walk = (n: AstNode | undefined): void => {
            if (!n || ast.isLambdaExpression(n)) return;   // a function value's body runs when it is called
            if (ast.isBinaryExpression(n) && n.op === '=') {
                const target = attributeOf(n.left);
                if (target && !target.initializer) {
                    walk(n.right);
                    if (may.has(target) || loops > 0) {
                        accept('error', `Cannot assign to static attribute '${target.name}': it is given its one value once.`,
                            { node: n, code: ErrorCode.TC_STATIC_CONST_NOT_FIRST_BLOCK });
                    }
                    may.add(target);
                    if (loops === 0) def.add(target);
                    return;
                }
            }
            const read = attributeOf(n);
            if (read) {
                if (!has(read)) {
                    accept('error', `Static attribute '${read.name}' is read before it has its value.`,
                        { node: n, code: ErrorCode.TC_STATIC_USED_BEFORE_INITIALIZED });
                }
                return;
            }
            if (ast.isReturnStatement(n)) { walk(n.expr); dead = true; return; }   // nothing after it runs on this path
            if (ast.isIfStatement(n)) {
                const before = { def, may, dead };
                const ends: { def: Set<ast.ClassAttributeDecl>; dead: boolean }[] = [];
                let all = new Set(may);
                const arm = (condition: AstNode | undefined, body: AstNode | undefined) => {
                    def = new Set(before.def); may = new Set(before.may); dead = before.dead;
                    walk(condition); walk(body);
                    ends.push({ def, dead }); all = either(all, may);
                };
                arm(n.condition, n.body);
                for (const next of n.elseIf) arm(next.condition, next.body);
                if (n.elseBody) arm(undefined, n.elseBody); else ends.push({ def: before.def, dead: before.dead });
                const live = ends.filter(e => !e.dead);
                dead = live.length === 0;
                def = live.length ? live.map(e => e.def).reduce(both) : new Set(before.def);
                may = all;
                return;
            }
            if (ast.isWhileStatement(n) || ast.isDoWhileStatement(n) || ast.isForStatement(n) || ast.isForeachStatement(n)) {
                if (ast.isForStatement(n)) walk(n.init);
                if (ast.isForRangeIterator(n)) { walk(n.start); walk(n.end); walk(n.step); }
                if (ast.isForEachIterator(n) || ast.isForEachTupleIterator(n)) walk(n.collection);
                const before = new Set(def), wasDead = dead;
                loops++;
                if (ast.isWhileStatement(n) || ast.isDoWhileStatement(n) || ast.isForStatement(n)) walk(n.condition);
                walk(n.body);
                if (ast.isForStatement(n)) walk(n.update);
                loops--;
                def = before; dead = wasDead;                 // the body may not run
                return;
            }
            if (ast.isMatchStatement(n) || ast.isSelectStatement(n)) {
                if (ast.isMatchStatement(n)) walk(n.target);
                const before = { def, may, dead };
                let all = new Set(may);
                for (const c of n.cases) {
                    def = new Set(before.def); may = new Set(before.may); dead = before.dead;
                    walk(c);
                    all = either(all, may);
                }
                def = before.def; may = all; dead = before.dead;
                return;
            }
            [...AstUtils.streamContents(n)].sort((a, b) => offset(a) - offset(b)).forEach(walk);
        };
        const items: AstNode[] = [...statics, ...node.staticBlock].sort((a, b) => offset(a) - offset(b));
        for (const item of items) {
            dead = false;
            if (ast.isClassAttributeDecl(item)) {
                if (!item.initializer) continue;
                walk(item.initializer);
                def.add(item); may.add(item);
            } else walk(item);
        }
        for (const a of statics) {
            if (!a.initializer && !def.has(a)) {
                accept('error', `Static attribute '${a.name}' has no value when its class's static initialization ends: give it an initializer or assign it on every path of the first static block.`,
                    { node: a, property: 'name', code: ErrorCode.TC_UNINITIALIZED_STATIC });
            }
        }
    }

    /**
     * A static block runs once for the class: it names no class type parameter (3.1.17). Each
     * block that does is reported once, at the block, as the compiler reports it.
     */
    checkStaticBlockTemplateUsage = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        const typeDecl = node.$container;
        if (!ast.isTypeDeclaration(typeDecl) || !typeDecl.genericParameters?.length) return;
        const names = new Set(typeDecl.genericParameters.map(p => p.name));
        node.staticBlock.forEach((block, index) => {
            const uses = AstUtils.streamAst(block).some(n => ast.isReferenceType(n) && this.findUsedTemplates(n, names).size > 0);
            if (uses) {
                accept('error', `A static block cannot use a class type parameter: it runs once for the class, not per instance.`,
                    { node, property: 'staticBlock', index, code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE });
            }
        });
    }

    /**
     * Check that static methods don't use class template parameters.
     *
     * Static methods exist at the class level, not per instance, so their parameters,
     * return types, and method bodies cannot depend on instance-specific type parameters.
     *
     * ```tc
     * class C<T> {
     *     static fn bad(x: T) -> T { ... }     // ❌ Error: uses class template T
     *     static fn bad2() { let x: T }        // ❌ Error: body uses class template T
     *     static fn good<T>(x: T) -> T { ... } // ✅ OK: T is method's own generic
     *     fn instance(x: T) -> T { ... }       // ✅ OK: non-static can use class T
     * }
     * ```
     */
    checkStaticMethodTemplateUsage = (node: ast.ClassMethod, accept: ValidationAcceptor): void => {
        // Only check static methods
        if (!node.isStatic) {
            return;
        }

        // Get the containing class to access its generic parameters
        const classNode = AstUtils.getContainerOfType(node, ast.isClassType);
        if (!classNode) {
            return;
        }

        // Get the class's generic parameters (from the parent type declaration)
        const typeDecl = classNode.$container;
        if (!ast.isTypeDeclaration(typeDecl) || !typeDecl.genericParameters || typeDecl.genericParameters.length === 0) {
            return; // No class templates to check
        }

        // Get the class template parameter names
        const classTemplateNames = new Set(typeDecl.genericParameters.map(p => p.name));

        // Get the method's own generic parameters (which are allowed)
        const methodGenerics = node.method?.genericParameters || [];
        const methodTemplateNames = new Set(methodGenerics.map(p => p.name));

        // Check parameter types
        const header = node.method?.header;
        if (header && header.args) {
            for (const param of header.args) {
                if (param.type) {
                    const usedTemplates = this.findUsedTemplates(param.type, classTemplateNames, methodTemplateNames);
                    if (usedTemplates.size > 0) {
                        const templateList = Array.from(usedTemplates).join(', ');
                        accept('error',
                            `Static method parameter '${param.name}' cannot use class template parameter(s): ${templateList}. ` +
                            `Static methods exist at the class level and cannot depend on instance-specific type parameters. ` +
                            `If you need generics, add them to the method itself: fn static methodName<T>(...).`,
                            {
                                node: param.type,
                                code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                            }
                        );
                    }
                }
            }
        }

        // Check return type
        if (header && header.returnType) {
            const usedTemplates = this.findUsedTemplates(header.returnType, classTemplateNames, methodTemplateNames);
            if (usedTemplates.size > 0) {
                const templateList = Array.from(usedTemplates).join(', ');
                accept('error',
                    `Static method return type cannot use class template parameter(s): ${templateList}. ` +
                    `Static methods exist at the class level and cannot depend on instance-specific type parameters. ` +
                    `If you need generics, add them to the method itself: fn static methodName<T>(...) -> T.`,
                    {
                        node: header.returnType,
                        code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                    }
                );
            }
        }

        // Check method body for class template usage
        if (node.body) {
            this.checkStaticMethodBodyForTemplates(node.body, classTemplateNames, methodTemplateNames, accept);
        }
    }

    /**
     * Recursively check a static method body for class template parameter usage.
     *
     * This catches cases like:
     * ```tc
     * static fn wrap() {
     *     let x: T = ...  // ❌ Error: using class template T in body
     * }
     * ```
     */
    private checkStaticMethodBodyForTemplates(
        body: ast.BlockStatement,
        classTemplates: Set<string>,
        methodTemplates: Set<string>,
        accept: ValidationAcceptor
    ): void {
        // Helper to check all type annotations in the AST
        const checkNode = (node: AstNode): void => {
            // Check variable declarations and destructurings with type annotations
            if (ast.isVariableDeclaration(node) && node.annotation) {
                const usedTemplates = this.findUsedTemplates(node.annotation, classTemplates, methodTemplates);
                if (usedTemplates.size > 0) {
                    const templateList = Array.from(usedTemplates).join(', ');
                    const label = ast.isVariableDeclSingle(node) ? `Variable '${node.name}'` : 'A destructuring';
                    accept('error',
                        `${label} in static method cannot use class template parameter(s): ${templateList}. ` +
                        `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                        {
                            node: node.annotation,
                            code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                        }
                    );
                }
            }

            // Check type cast expressions
            if (ast.isTypeCastExpression(node)) {
                const usedTemplates = this.findUsedTemplates(node.destType, classTemplates, methodTemplates);
                if (usedTemplates.size > 0) {
                    const templateList = Array.from(usedTemplates).join(', ');
                    accept('error',
                        `Type cast in static method cannot use class template parameter(s): ${templateList}. ` +
                        `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                        {
                            node: node.destType,
                            code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                        }
                    );
                }
            }

            // Check instance check expressions (is operator)
            if (ast.isInstanceCheckExpression(node)) {
                const usedTemplates = this.findUsedTemplates(node.destType, classTemplates, methodTemplates);
                if (usedTemplates.size > 0) {
                    const templateList = Array.from(usedTemplates).join(', ');
                    accept('error',
                        `Instance check in static method cannot use class template parameter(s): ${templateList}. ` +
                        `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                        {
                            node: node.destType,
                            code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                        }
                    );
                }
            }

            // Check new expressions with explicit type
            if (ast.isNewExpression(node) && node.instanceType) {
                const usedTemplates = this.findUsedTemplates(node.instanceType, classTemplates, methodTemplates);
                if (usedTemplates.size > 0) {
                    const templateList = Array.from(usedTemplates).join(', ');
                    accept('error',
                        `New expression in static method cannot use class template parameter(s): ${templateList}. ` +
                        `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                        {
                            node: node.instanceType,
                            code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                        }
                    );
                }
            }

            // Check lambda expressions with explicit types
            if (ast.isLambdaExpression(node)) {
                const header = node.header;
                // Check lambda parameter types
                if (header && header.args) {
                    for (const param of header.args) {
                        if (param.type) {
                            const usedTemplates = this.findUsedTemplates(param.type, classTemplates, methodTemplates);
                            if (usedTemplates.size > 0) {
                                const templateList = Array.from(usedTemplates).join(', ');
                                accept('error',
                                    `Lambda parameter in static method cannot use class template parameter(s): ${templateList}. ` +
                                    `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                                    {
                                        node: param.type,
                                        code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                                    }
                                );
                            }
                        }
                    }
                }
                // Check lambda return type
                if (header && header.returnType) {
                    const usedTemplates = this.findUsedTemplates(header.returnType, classTemplates, methodTemplates);
                    if (usedTemplates.size > 0) {
                        const templateList = Array.from(usedTemplates).join(', ');
                        accept('error',
                            `Lambda return type in static method cannot use class template parameter(s): ${templateList}. ` +
                            `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                            {
                                node: header.returnType,
                                code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                            }
                        );
                    }
                }
            }

            // Check foreach iterators with explicit type
            if (ast.isForRangeIterator(node) && node.iterType) {
                const usedTemplates = this.findUsedTemplates(node.iterType, classTemplates, methodTemplates);
                if (usedTemplates.size > 0) {
                    const templateList = Array.from(usedTemplates).join(', ');
                    accept('error',
                        `Iterator type in static method cannot use class template parameter(s): ${templateList}. ` +
                        `Static methods exist at the class level and cannot depend on instance-specific type parameters.`,
                        {
                            node: node.iterType,
                            code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE
                        }
                    );
                }
            }

            // Recursively check all children
            for (const child of AstUtils.streamContents(node)) {
                checkNode(child);
            }
        };

        // Start checking from the body
        for (const stmt of body.statements || []) {
            checkNode(stmt);
        }
    }

    /**
     * Helper method to find which class template parameters are used in a type.
     * Recursively checks the type structure to find any references to class templates.
     *
     * @param typeNode The type AST node to check
     * @param classTemplates Set of class template parameter names
     * @param methodTemplates Optional set of method template parameter names (allowed in static methods)
     * @returns Set of class template names that are used
     */
    private findUsedTemplates(
        typeNode: ast.DataType,
        classTemplates: Set<string>,
        methodTemplates?: Set<string>
    ): Set<string> {
        const usedTemplates = new Set<string>();

        const checkType = (node: ast.DataType): void => {
            // Check reference types (could be a template reference)
            if (ast.isReferenceType(node)) {
                const refName = node.field?.$refText;
                if (refName && classTemplates.has(refName)) {
                    // If methodTemplates is provided and contains this name, it's allowed (method's own generic)
                    if (!methodTemplates || !methodTemplates.has(refName)) {
                        usedTemplates.add(refName);
                    }
                }

                // Check generic arguments recursively
                if (node.genericArgs) {
                    for (const arg of node.genericArgs) {
                        checkType(arg);
                    }
                }
            }
            // Check array types
            else if (ast.isArrayType(node)) {
                checkType(node.arrayOf);
            }
            // Check nullable types
            else if (ast.isNullableType(node) || ast.isConstType(node)) {
                if (node.baseType) checkType(node.baseType);
            }
            // Check union types
            else if (ast.isUnionType(node)) {
                checkType(node.left);
                checkType(node.right);
            }
            // Check join types (intersection)
            else if (ast.isJoinType(node)) {
                checkType(node.left);
                checkType(node.right);
            }
            // Check tuple types
            else if (ast.isTupleType(node)) {
                for (const elemType of node.types) {
                    checkType(elemType);
                }
            }
            // Check struct types
            else if (ast.isStructType(node)) {
                for (const field of node.fields) {
                    checkType(field.type);
                }
            }
            // Check function types
            else if (ast.isFunctionType(node)) {
                const header = node.header;
                if (ast.isFunctionHeader(header)) {
                    // Check parameter types
                    for (const param of header.args || []) {
                        if (param.type) {
                            checkType(param.type);
                        }
                    }
                    // Check return type
                    if (header.returnType) {
                        checkType(header.returnType);
                    }
                } else if (ast.isFunctionTypeHeader(header)) {
                    // Check parameter types
                    for (const param of header.args || []) {
                        checkType(param.type);
                    }
                    // Check return type
                    if (header.returnType) {
                        checkType(header.returnType);
                    }
                }
            }
            // Check variant types
            else if (ast.isVariantType(node)) {
                for (const constructor of node.constructors) {
                    if (constructor.params) {
                        for (const param of constructor.params) {
                            checkType(param.type);
                        }
                    }
                }
            }
            // Check interface types
            else if (ast.isInterfaceType(node)) {
                for (const method of node.methods) {
                    const methodHeader = method.header;
                    // Check parameter types
                    for (const param of methodHeader.args || []) {
                        if (param.type) {
                            checkType(param.type);
                        }
                    }
                    // Check return type
                    if (methodHeader.returnType) {
                        checkType(methodHeader.returnType);
                    }
                }
            }
        };

        checkType(typeNode);
        return usedTemplates;
    }

    /**
     * Check that `this` is not used in static contexts (static methods or static blocks).
     *
     * The `this` keyword refers to the current instance, so it cannot be used in static
     * contexts which don't have access to an instance.
     *
     * Examples:
     * ```tc
     * class C {
     *     let value: u32
     *
     *     static fn bad() {
     *         let x = this.value  // ❌ Error: `this` in static method
     *     }
     *
     *     fn good() {
     *         let x = this.value  // ✅ OK: `this` in instance method
     *     }
     *
     *     static {
     *         let x = this.value  // ❌ Error: `this` in static block
     *     }
     * }
     * ```
     */
    checkThisInStaticContext = (node: ast.ThisExpression, accept: ValidationAcceptor): void => {
        // Check if we're in a static method
        const staticMethod = this.getContainingStaticMethod(node);
        if (staticMethod) {
            accept('error',
                `Cannot use 'this' in static method. Static methods exist at the class level and don't have access to instance members.`,
                {
                    node,
                    code: ErrorCode.TC_STATIC_CONTEXT_INSTANCE_MEMBER_ACCESS
                }
            );
            return;
        }

        // Check if we're in a static block
        const staticBlock = this.getContainingStaticBlock(node);
        if (staticBlock) {
            accept('error',
                `Cannot use 'this' in static block. Static blocks execute at class initialization and don't have access to instance members.`,
                {
                    node,
                    code: ErrorCode.TC_STATIC_BLOCK_INSTANCE_MEMBER_ACCESS
                }
            );
        }
    }

    /**
     * Check that instance members are not accessed in static contexts.
     *
     * Static methods and blocks cannot access instance attributes or non-static methods
     * because they don't have an instance to work with. Class members are not in the
     * lexical scope, so a bare name reaches one only inside an `impl` block.
     *
     * Examples:
     * ```tc
     * class C<T> {
     *     let property: T
     *     let static instance: C<u32>
     *
     *     static fn wrap() {
     *         let c = property           // ❌ class.bare-member (a bare name never reaches a class member)
     *         let c2 = this.property     // ❌ Error: using `this`
     *         let c3 = C.instance        // ✅ OK: accessing static attribute
     *     }
     *
     *     static {
     *         this.property = ...        // ❌ Error: accessing instance via `this`
     *         C.instance.property = ...  // ✅ OK: accessing via instance reference
     *     }
     * }
     * ```
     */
    checkInstanceMemberInStaticContext = (node: ast.QualifiedReference, accept: ValidationAcceptor): void => {
        const ref = node.reference?.ref;
        if (!ref) {
            return; // Unresolved reference, will be caught elsewhere
        }

        // Check if we're accessing a class attribute or method
        const isInstanceMember = (ast.isClassAttributeDecl(ref) && !ref.isStatic) ||
                                 (ast.isClassMethod(ref) && !ref.isStatic);

        if (!isInstanceMember) {
            return; // Not an instance member, no validation needed
        }

        // Check if we're in a static method
        const staticMethod = this.getContainingStaticMethod(node);
        if (staticMethod) {
            const memberName = ast.isClassAttributeDecl(ref) ? ref.name :
                              ast.isClassMethod(ref) ? (ref.method?.names[0] || 'method') : 'member';
            const memberKind = ast.isClassAttributeDecl(ref) ? 'attribute' : 'method';

            accept('error',
                `Cannot access instance ${memberKind} '${memberName}' in static method. ` +
                `Static methods exist at the class level and don't have access to instance members. ` +
                `Use 'ClassName.${memberName}' if it's a static member, or access it through an instance.`,
                {
                    node,
                    property: 'reference',
                    code: ErrorCode.TC_STATIC_CONTEXT_INSTANCE_MEMBER_ACCESS
                }
            );
            return;
        }

        // Check if we're in a static block
        const staticBlock = this.getContainingStaticBlock(node);
        if (staticBlock) {
            const memberName = ast.isClassAttributeDecl(ref) ? ref.name :
                              ast.isClassMethod(ref) ? (ref.method?.names[0] || 'method') : 'member';
            const memberKind = ast.isClassAttributeDecl(ref) ? 'attribute' : 'method';

            accept('error',
                `Cannot access instance ${memberKind} '${memberName}' in static block. ` +
                `Static blocks execute at class initialization and don't have access to instance members. ` +
                `Access it through an instance reference instead.`,
                {
                    node,
                    property: 'reference',
                    code: ErrorCode.TC_STATIC_BLOCK_INSTANCE_MEMBER_ACCESS
                }
            );
        }
    }

    /**
     * Helper method to check if a node is contained within a static method.
     *
     * @param node The AST node to check
     * @returns The static method if found, undefined otherwise
     */
    private getContainingStaticMethod(node: AstNode): ast.ClassMethod | undefined {
        let current: AstNode | undefined = node.$container;

        while (current) {
            // Check if we're in a class method
            if (ast.isClassMethod(current)) {
                // Check if it's static
                if (current.isStatic) {
                    return current;
                }
                // If we hit a non-static method, we're not in a static context
                return undefined;
            }

            // Stop if we hit a class boundary (don't traverse into nested classes)
            if (ast.isClassType(current)) {
                return undefined;
            }

            current = current.$container;
        }

        return undefined;
    }

    /**
     * Helper method to check if a node is contained within a static block.
     *
     * @param node The AST node to check
     * @returns The static block if found, undefined otherwise
     */
    private getContainingStaticBlock(node: AstNode): ast.BlockStatement | undefined {
        let current: AstNode | undefined = node.$container;

        while (current) {
            // Check if we're in a block statement
            if (ast.isBlockStatement(current)) {
                // Check if the parent is a ClassType (static block is a direct child of ClassType)
                const parent = current.$container;
                if (ast.isClassType(parent)) {
                    // Check if this block is in the staticBlock array
                    if (parent.staticBlock && parent.staticBlock.includes(current)) {
                        return current;
                    }
                }
            }

            // Stop if we hit a method (static or not)
            if (ast.isClassMethod(current)) {
                return undefined;
            }

            // Stop if we hit a class boundary
            if (ast.isClassType(current)) {
                return undefined;
            }

            current = current.$container;
        }

        return undefined;
    }
}
