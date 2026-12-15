import { ValidationAcceptor, ValidationChecks } from "langium";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import { TypeCTypeProvider } from "../typing/type-c-type-provider.js";
import { TypeDescription, isConstType, isErrorType, isImplementationType, isReferenceType } from "../typing/type-c-types.js";
import { TypeCTypeUtils } from "../typing/type-utils.js";
import { TypeCBaseValidation } from "./base-validation.js";
import { ErrorCode } from "../codes/errors.js";
import { InstanceOverloads } from "./instance-overloads.js";

/**
 * Method signature for overload detection.
 * Note: Return type is NOT part of the signature!
 */
interface MethodSignature {
    name: string;
    genericParamCount: number;
    parameterTypes: string[];  // Serialized type representations
    parameters: TypeDescription[];
    parameterMutability: boolean[];  // Whether each parameter is mutable
    defaultCount: number;  // Number of parameters with default values
    node: ast.MethodHeader | ast.FunctionDeclaration;
}

/**
 * Validator for function overload uniqueness.
 * 
 * Ensures that function overloads within the same scope are unique.
 * The signature includes:
 * - Function name
 * - Generic parameter count
 * - Parameter types (in order)
 * 
 * Note: Return type is NOT part of the signature for overload resolution.
 * 
 * Examples:
 * ```
 * fn add(a: u32, b: u32) -> u32 { ... }  // ✅ OK
 * fn add(a: f64, b: f64) -> f64 { ... }  // ✅ OK - different parameter types
 * fn add(a: u32, b: u32) -> i32 { ... }  // ❌ Error - duplicate signature (return type doesn't matter)
 * 
 * fn map<T>(xs: T[]) -> T[] { ... }      // ✅ OK
 * fn map<T, U>(xs: T[]) -> U[] { ... }   // ✅ OK - different generic param count
 * ```
 */
export class FunctionOverloadValidator extends TypeCBaseValidation {
    private readonly typeProvider: TypeCTypeProvider;
    private readonly typeUtils: TypeCTypeUtils;
    private readonly instanceOverloads: InstanceOverloads;

    constructor(services: TypeCServices) {
        super();
        this.typeProvider = services.typing.TypeProvider;
        this.typeUtils = services.typing.TypeUtils;
        this.instanceOverloads = new InstanceOverloads(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            Module: this.checkModuleFunctions,
            NamespaceDecl: this.checkNamespaceFunctions,
            BlockStatement: this.checkBlockFunctions,
            ClassType: [this.checkClassMethods, this.checkClassFieldNames],
            InterfaceType: this.checkInterfaceMethods,
            ImplementationType: this.checkImplementationMethods,
            ReferenceType: this.checkInstanceMethods,
            NewExpression: this.checkInferredInstanceMethods,
        };
    }

    /**
     * The type arguments of an instance may not make two of its methods take the same
     * parameter types (3.9 step 1): a class, interface or implementation written with its
     * type arguments is checked where it is written.
     */
    checkInstanceMethods = (node: ast.ReferenceType, accept: ValidationAcceptor): void => {
        if (!node.genericArgs?.length) return;
        this.reportInstanceDuplicates(this.typeProvider.getType(node), node, accept);
    }

    /** `new C(x)` creates the instance its arguments give (3.4.3): that instance is checked at the class's name. */
    checkInferredInstanceMethods = (node: ast.NewExpression, accept: ValidationAcceptor): void => {
        if (!ast.isReferenceType(node.instanceType) || node.instanceType.genericArgs?.length) return;
        const declaration = node.instanceType.field?.ref;
        if (!ast.isTypeDeclaration(declaration) || !declaration.genericParameters.length) return;
        this.reportInstanceDuplicates(this.typeProvider.getType(node), node.instanceType, accept);
    }

    private reportInstanceDuplicates(type: TypeDescription, at: ast.ReferenceType, accept: ValidationAcceptor): void {
        for (const duplicate of this.instanceOverloads.duplicates(type)) {
            accept('error',
                `'${type.toString()}' has two '${duplicate.name}' methods with the same parameter types (${duplicate.parameters}): its type arguments make two overloads one signature.`,
                { node: at, code: ErrorCode.TC_DUPLICATE_FUNCTION_OVERLOAD });
        }
    }

    /**
     * Check for duplicate function overloads at module/file root level.
     */
    checkModuleFunctions = (node: ast.Module, accept: ValidationAcceptor): void => {
        const functions = node.definitions.filter(
            (def): def is ast.FunctionDeclaration => ast.isFunctionDeclaration(def)
        );
        
        this.checkFunctionOverloads(functions, accept);
    }

    /** Nested functions declared in one block overload each other like module functions (2.5.9). */
    checkBlockFunctions = (node: ast.BlockStatement, accept: ValidationAcceptor): void => {
        const functions = node.statements
            .filter((s): s is ast.FunctionDeclarationStatement => ast.isFunctionDeclarationStatement(s))
            .map(s => s.fn)
            .filter((fn): fn is ast.FunctionDeclaration => !!fn);
        if (functions.length > 1) this.checkFunctionOverloads(functions, accept);
    }

    /**
     * Check for duplicate function overloads within a namespace.
     */
    checkNamespaceFunctions = (node: ast.NamespaceDecl, accept: ValidationAcceptor): void => {
        const functions = node.definitions.filter(
            (def): def is ast.FunctionDeclaration => ast.isFunctionDeclaration(def)
        );
        
        this.checkFunctionOverloads(functions, accept);
    }

    /**
     * Check for duplicate method overloads within a class.
     * This includes both methods defined directly in the class and methods from implementations.
     * Errors are always reported on the class node or class method, never on impl methods.
     */
    checkClassMethods = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        // Extract methods from the class
        const classMethods: ast.ClassMethod[] = [];
        for (const item of node.methods) {
            if (ast.isClassMethod(item)) {
                classMethods.push(item);
            }
        }
        
        // Track method headers with their source for proper error reporting
        interface MethodWithSource {
            header: ast.MethodHeader;
            source: 'class' | 'impl';
            classMethod?: ast.ClassMethod;  // For class methods
            implDecl?: ast.ClassImplementationMethodDecl;  // For impl methods
            substitutions?: Map<string, TypeDescription>;
        }
        
        const allMethods: MethodWithSource[] = [];
        
        // Add class methods
        for (const classMethod of classMethods) {
            allMethods.push({
                header: classMethod.method,
                source: 'class',
                classMethod
            });
        }
        
        // Add methods from implementations
        for (const implDecl of node.implementations ?? []) {
            const implRef = this.typeProvider.getType(implDecl.type);
            let implType = implRef;
            // An adopted method is read with the adoption's type arguments (3.1.18.4)
            let substitutions: Map<string, TypeDescription> | undefined;
            if (isReferenceType(implRef)) {
                const parameters = implRef.declaration.genericParameters ?? [];
                if (implRef.genericArgs.length > 0 && parameters.length > 0) {
                    substitutions = new Map<string, TypeDescription>();
                    parameters.forEach((param, i) => {
                        if (i < implRef.genericArgs.length) substitutions!.set(param.name, implRef.genericArgs[i]);
                    });
                }
                implType = this.typeProvider.resolveReference(implRef);
            }
            
            if (isImplementationType(implType) && implType.node && ast.isImplementationType(implType.node)) {
                for (const implMethod of implType.node.methods ?? []) {
                    allMethods.push({
                        header: implMethod.method,
                        source: 'impl',
                        implDecl,
                        substitutions
                    });
                }
            }
        }
        
        // Check for duplicates with proper error reporting
        this.checkClassMethodsWithSources(allMethods, node, accept);
    }

    /**
     * Two fields of a class cannot share a name, and a field cannot share a name with a
     * method. The later declaration of each clashing pair is reported. Method/method
     * clashes are overload questions, checked by checkClassMethods.
     */
    checkClassFieldNames = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        const fields = new Map<string, ast.ClassAttributeDecl>();
        for (const attribute of node.attributes ?? []) {
            if (!attribute.name) continue;
            const first = fields.get(attribute.name);
            if (first) {
                accept('error',
                    `Duplicate class member '${attribute.name}': a field with this name is already declared.`,
                    { node: attribute, property: 'name', code: ErrorCode.TC_DUPLICATE_CLASS_MEMBER }
                );
            } else {
                fields.set(attribute.name, attribute);
            }
        }

        const offset = (n: ast.ClassAttributeDecl | ast.ClassMethod) => n.$cstNode?.offset ?? 0;
        // A field declared after several overloads of one name is reported once.
        const reportedFields = new Set<ast.ClassAttributeDecl>();
        for (const method of node.methods ?? []) {
            const names = method.method?.names ?? [];
            names.forEach((name, index) => {
                const field = fields.get(name);
                if (!field) return;
                if (offset(method) > offset(field)) {
                    accept('error',
                        `Duplicate class member '${name}': a field with this name is already declared.`,
                        { node: method.method, property: 'names', index, code: ErrorCode.TC_DUPLICATE_CLASS_MEMBER }
                    );
                } else if (!reportedFields.has(field)) {
                    reportedFields.add(field);
                    accept('error',
                        `Duplicate class member '${name}': a method with this name is already declared.`,
                        { node: field, property: 'name', code: ErrorCode.TC_DUPLICATE_CLASS_MEMBER }
                    );
                }
            });
        }
    }

    /**
     * Check for duplicate method overloads within an interface.
     */
    checkInterfaceMethods = (node: ast.InterfaceType, accept: ValidationAcceptor): void => {
        this.checkMethodOverloads(node.methods, accept, 'interface');
    }

    /**
     * Check for duplicate method overloads within an implementation type.
     */
    checkImplementationMethods = (node: ast.ImplementationType, accept: ValidationAcceptor): void => {
        // Extract method headers from implementation methods
        const methodHeaders: ast.MethodHeader[] = [];
        for (const method of node.methods ?? []) {
            if (ast.isClassMethod(method)) {
                methodHeaders.push(method.method);
            }
        }
        
        this.checkMethodOverloads(methodHeaders, accept, 'implementation');
    }

    /**
     * Check methods from both class and implementations for duplicates.
     * Errors are always reported on class methods or the class node itself.
     */
    private checkClassMethodsWithSources(
        methods: Array<{
            header: ast.MethodHeader;
            source: 'class' | 'impl';
            classMethod?: ast.ClassMethod;
            implDecl?: ast.ClassImplementationMethodDecl;
            substitutions?: Map<string, TypeDescription>;
        }>,
        classNode: ast.ClassType,
        accept: ValidationAcceptor
    ): void {
        // Group methods by each of their names (methods can have multiple names for operators)
        const methodsByName = new Map<string, typeof methods>();
        
        for (const method of methods) {
            for (const name of method.header.names) {
                if (!methodsByName.has(name)) {
                    methodsByName.set(name, []);
                }
                methodsByName.get(name)!.push(method);
            }
        }

        // Check each group for duplicate signatures
        for (const [name, methodGroup] of methodsByName.entries()) {
            if (methodGroup.length > 1) {
                this.checkClassMethodGroupWithSources(name, methodGroup, classNode, accept);
            }
        }
    }

    /**
     * Check a group of methods with the same name for duplicate signatures.
     * Errors are reported on class methods or the class node.
     */
    private checkClassMethodGroupWithSources(
        name: string,
        methods: Array<{
            header: ast.MethodHeader;
            source: 'class' | 'impl';
            classMethod?: ast.ClassMethod;
            implDecl?: ast.ClassImplementationMethodDecl;
            substitutions?: Map<string, TypeDescription>;
        }>,
        classNode: ast.ClassType,
        accept: ValidationAcceptor
    ): void {
        // Check if any method in the group is generic
        const hasGenericMethod = methods.some(m =>
            m.header.genericParameters && m.header.genericParameters.length > 0
        );

        if (hasGenericMethod) {
            // Generic methods cannot be overloaded at all
            if (methods.length > 1) {
                for (const method of methods) {
                    if (method.header.genericParameters && method.header.genericParameters.length > 0) {
                        const errorCode = ErrorCode.TC_GENERIC_CLASS_METHOD_CANNOT_OVERLOAD;
                        
                        // Report error on class method if it's from the class, otherwise on class node
                        if (method.source === 'class' && method.classMethod) {
                            accept('error',
                                `Generic class method overload error: Generic method '${name}' cannot be overloaded. Generic methods use type inference and cannot have multiple signatures.`,
                                {
                                    node: method.classMethod.method,
                                    property: 'names',
                                    code: errorCode
                                }
                            );
                        } else if (method.source === 'impl' && method.implDecl) {
                            // Report on the impl declaration in the class
                            accept('error',
                                `Generic class method overload error: Generic method '${name}' from implementation cannot be overloaded. Generic methods use type inference and cannot have multiple signatures.`,
                                {
                                    node: method.implDecl,
                                    property: 'type',
                                    code: errorCode
                                }
                            );
                        }
                    }
                }
            }
            return;
        }

        // For non-generic methods, check for duplicate signatures
        const signatures: Array<{
            sig: MethodSignature;
            method: typeof methods[0];
        }> = [];

        for (const method of methods) {
            // An implementation declares no init (impl.init); it is not adopted.
            if (method.source === 'impl' && name === 'init') continue;
            const signature = this.computeMethodSignature(name, method.header, method.substitutions);
            
            // Check if this signature already exists
            // For classes, parameter mutability should NOT distinguish overloads
            const duplicate = signatures.find(s =>
                this.signaturesEqualIgnoringMutability(s.sig, signature)
            );

            if (duplicate) {
                // Two methods of one adoption: the implementation reports the pair it declares, the
                // adoption's type arguments the pair they make (3.9 step 1, checkInstanceMethods).
                if (method.source === 'impl' && duplicate.method.source === 'impl' && method.implDecl === duplicate.method.implDecl) continue;

                // Check if this is a valid override shadowing an impl method
                // Case 1: Current method (class override) shadows existing method (impl)
                const isValidOverride = this.isValidOverrideShadowing(method, duplicate.method);
                
                if (isValidOverride) {
                    // Override method shadows impl method - this is allowed, no error
                    // Replace the impl method with the override in signatures list
                    const index = signatures.findIndex(s => s === duplicate);
                    if (index !== -1) {
                        signatures[index] = { sig: signature, method };
                    }
                    continue;
                }
                
                // Case 2: Current method (impl) is shadowed by existing method (class override)
                const isValidShadowed = this.isValidOverrideShadowing(duplicate.method, method);
                
                if (isValidShadowed) {
                    // Impl method is shadowed by override method - this is allowed, no error
                    // Keep the existing override method in the signatures list, skip this impl method
                    continue;
                }
                
                // two methods of the class that differ only in `mut` are function.ambiguous-overload (2.5.4), as
                // for functions; with an adopted method it stays a duplicate method, as the compiler reports it
                const mutOnly = method.source === 'class' && duplicate.method.source === 'class' && !this.signaturesEqual(duplicate.sig, signature);
                const errorCode = mutOnly ? ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_MUTABILITY : ErrorCode.TC_DUPLICATE_CLASS_METHOD_OVERLOAD;
                const errorMsg = mutOnly
                    ? `Invalid class method overload: Method '${name}' cannot be overloaded based on parameter mutability alone. ` +
                      `Overloads must differ in parameter types or count, not just mutability. ` +
                      `Found: ${this.formatSignature(duplicate.sig)} and ${this.formatSignature(signature)}`
                    : `Duplicate class method: Method '${name}' with signature ${this.formatSignature(signature)} is already defined in this class. Each overload must have a unique parameter signature.`;
                
                // Report error on the later of the two in the source
                const at = (m: typeof method) => (m.classMethod ?? m.implDecl)?.$cstNode?.offset ?? 0;
                if (method.source === 'impl' && duplicate.method.source === 'class' && duplicate.method.classMethod &&
                    at(duplicate.method) > at(method)) {
                    accept('error', errorMsg, {
                        node: duplicate.method.classMethod.method,
                        property: 'names',
                        code: errorCode
                    });
                } else if (method.source === 'class' && method.classMethod) {
                    // Report on the class method
                    accept('error', errorMsg, {
                        node: method.classMethod.method,
                        property: 'names',
                        code: errorCode
                    });
                } else if (method.source === 'impl' && method.implDecl) {
                    // Report on the impl declaration in the class
                    accept('error',
                        `Duplicate class method: Method '${name}' with signature ${this.formatSignature(signature)} from implementation is already defined in this class. Each overload must have a unique parameter signature.`,
                        {
                            node: method.implDecl,
                            property: 'type',
                            code: errorCode
                        }
                    );
                }
            } else {
                const constOnly = signatures.find(s => this.signaturesEqualIgnoringTopConst(s.sig, signature));
                if (constOnly) {
                    const message = this.constOnlyMessage('class method', name, constOnly.sig, signature);
                    const code = ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_CONST;
                    // Reported on the later of the two in the source
                    const at = (m: typeof method) => (m.classMethod ?? m.implDecl)?.$cstNode?.offset ?? 0;
                    const later = at(constOnly.method) > at(method) ? constOnly.method : method;
                    if (later.source === 'class' && later.classMethod) {
                        accept('error', message, { node: later.classMethod.method, property: 'names', code });
                    } else if (later.implDecl) {
                        accept('error', message, { node: later.implDecl, property: 'type', code });
                    }
                    continue;
                }
                signatures.push({ sig: signature, method });
            }
        }

        // Check for ambiguous overloads due to default parameters
        this.checkDefaultParamAmbiguity(signatures.map(s => s.sig), accept);
    }

    /**
     * Check a list of functions for duplicate overloads.
     * Groups functions by name and validates each group.
     */
    private checkFunctionOverloads(
        functions: ast.FunctionDeclaration[],
        accept: ValidationAcceptor
    ): void {
        // Group functions by name
        const functionsByName = new Map<string, ast.FunctionDeclaration[]>();
        
        for (const fn of functions) {
            if (!functionsByName.has(fn.name)) {
                functionsByName.set(fn.name, []);
            }
            functionsByName.get(fn.name)!.push(fn);
        }

        // Check each group for duplicate signatures
        for (const [name, fns] of functionsByName.entries()) {
            if (fns.length > 1) {
                this.checkFunctionGroup(name, fns, accept);
            }
        }
    }

    /**
     * Check a list of methods for duplicate overloads.
     * Methods can have multiple names (for operator overloading), so we need to check each name separately.
     */
    private checkMethodOverloads(
        methods: ast.MethodHeader[],
        accept: ValidationAcceptor,
        context: 'class' | 'interface' | 'implementation'
    ): void {
        // Group methods by each of their names (methods can have multiple names for operators)
        const methodsByName = new Map<string, ast.MethodHeader[]>();
        
        for (const method of methods) {
            for (const name of method.names) {
                if (!methodsByName.has(name)) {
                    methodsByName.set(name, []);
                }
                methodsByName.get(name)!.push(method);
            }
        }

        // Check each group for duplicate signatures
        for (const [name, methodGroup] of methodsByName.entries()) {
            if (methodGroup.length > 1) {
                this.checkMethodGroup(name, methodGroup, accept, context);
            }
        }
    }

    /**
     * Check a group of functions with the same name for duplicate signatures.
     */
    private checkFunctionGroup(
        name: string,
        functions: ast.FunctionDeclaration[],
        accept: ValidationAcceptor
    ): void {
        // Check if any function in the group is generic
        const hasGenericFunction = functions.some(fn =>
            fn.genericParameters && fn.genericParameters.length > 0
        );

        if (hasGenericFunction) {
            // Generic functions cannot be overloaded at all
            if (functions.length > 1) {
                // The first declaration stands; each later one overloads it (2.5.4)
                for (const fn of functions.slice(1)) {
                    {
                        const errorCode = ErrorCode.TC_GENERIC_FUNCTION_CANNOT_OVERLOAD;
                        accept('error',
                            `Generic function overload error: Generic function '${name}' cannot be overloaded. Generic functions use type inference and cannot have multiple signatures.`,
                            {
                                node: fn,
                                property: 'name',
                                code: errorCode
                            }
                        );
                    }
                }
            }
            return;
        }

        // For non-generic functions, check for duplicate signatures
        const signatures: MethodSignature[] = [];

        for (const fn of functions) {
            const signature = this.computeFunctionSignature(fn);
            
            // Check if this signature already exists
            const duplicate = signatures.find(sig =>
                this.signaturesEqual(sig, signature)
            );

            if (duplicate) {
                // Report error on the current function
                const errorCode = ErrorCode.TC_DUPLICATE_FUNCTION_OVERLOAD;
                accept('error',
                    `Duplicate function overload: Function '${name}' with signature ${this.formatSignature(signature)} is already defined. Each overload must have a unique parameter signature.`,
                    {
                        node: fn,
                        property: 'name',
                        code: errorCode
                    }
                );
            } else {
                // Check if there's a signature that differs only in parameter mutability
                const differsOnlyInMutability = signatures.find(sig =>
                    this.signaturesEqualIgnoringMutability(sig, signature) &&
                    !this.signaturesEqual(sig, signature)
                );
                
                if (differsOnlyInMutability) {
                    // Report error - cannot overload based on mutability alone
                    const errorCode = ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_MUTABILITY;
                    accept('error',
                        `Invalid function overload: Function '${name}' cannot be overloaded based on parameter mutability alone. ` +
                        `Overloads must differ in parameter types or count, not just mutability. ` +
                        `Found: ${this.formatSignature(differsOnlyInMutability)} and ${this.formatSignature(signature)}`,
                        {
                            node: fn,
                            property: 'name',
                            code: errorCode
                        }
                    );
                } else {
                    const constOnly = signatures.find(sig => this.signaturesEqualIgnoringTopConst(sig, signature));
                    if (constOnly) {
                        accept('error', this.constOnlyMessage('function', name, constOnly, signature),
                            { node: fn, property: 'name', code: ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_CONST });
                    } else {
                        signatures.push(signature);
                    }
                }
            }
        }

        // Check for ambiguous overloads due to default parameters
        this.checkDefaultParamAmbiguity(signatures, accept);
    }

    /**
     * Detect overload ambiguity caused by default parameters.
     * Two overloads are ambiguous if their callable arity ranges overlap
     * and parameter types match for some arity in the overlap.
     */
    private checkDefaultParamAmbiguity(signatures: MethodSignature[], accept: ValidationAcceptor): void {
        for (let i = 0; i < signatures.length; i++) {
            for (let j = i + 1; j < signatures.length; j++) {
                const sigA = signatures[i];
                const sigB = signatures[j];

                if (sigA.name !== sigB.name) continue;
                if (sigA.genericParamCount !== sigB.genericParamCount) continue;

                const minA = sigA.parameterTypes.length - sigA.defaultCount;
                const maxA = sigA.parameterTypes.length;
                const minB = sigB.parameterTypes.length - sigB.defaultCount;
                const maxB = sigB.parameterTypes.length;

                const overlapMin = Math.max(minA, minB);
                const overlapMax = Math.min(maxA, maxB);

                if (overlapMin > overlapMax) continue;

                // Check if types match for any arity in the overlap range
                for (let arity = overlapMin; arity <= overlapMax; arity++) {
                    let allMatch = true;
                    for (let k = 0; k < arity; k++) {
                        if (!this.sameParameterType(sigA, sigB, k)) {
                            allMatch = false;
                            break;
                        }
                    }
                    if (allMatch) {
                        accept('error',
                            `Ambiguous function overload: '${sigA.name}' overloads have overlapping callable arity at ${arity} argument(s) with identical parameter types. Default parameters create ambiguity.`,
                            {
                                node: sigB.node,
                                code: ErrorCode.TC_OVERLOAD_AMBIGUOUS_WITH_DEFAULTS
                            }
                        );
                        break;
                    }
                }
            }
        }
    }

    /**
     * Check a group of methods with the same name for duplicate signatures.
     */
    private checkMethodGroup(
        name: string,
        methods: ast.MethodHeader[],
        accept: ValidationAcceptor,
        context: 'class' | 'interface' | 'implementation'
    ): void {
        // Check if any method in the group is generic
        const hasGenericMethod = methods.some(m =>
            m.genericParameters && m.genericParameters.length > 0
        );

        if (hasGenericMethod) {
            // Generic methods cannot be overloaded at all
            if (methods.length > 1) {
                for (const method of methods) {
                    if (method.genericParameters && method.genericParameters.length > 0) {
                        const errorCode = context === 'class'
                            ? ErrorCode.TC_GENERIC_CLASS_METHOD_CANNOT_OVERLOAD
                            : context === 'interface'
                            ? ErrorCode.TC_GENERIC_INTERFACE_METHOD_CANNOT_OVERLOAD
                            : ErrorCode.TC_GENERIC_IMPLEMENTATION_METHOD_CANNOT_OVERLOAD;
                        accept('error',
                            `Generic ${context} method overload error: Generic method '${name}' cannot be overloaded. Generic methods use type inference and cannot have multiple signatures.`,
                            {
                                node: method,
                                property: 'names',
                                code: errorCode
                            }
                        );
                    }
                }
            }
            return;
        }

        // For non-generic methods, check for duplicate signatures
        const signatures: MethodSignature[] = [];

        for (const method of methods) {
            const signature = this.computeMethodSignature(name, method);
            
            // Check if this signature already exists
            const duplicate = signatures.find(sig =>
                this.signaturesEqual(sig, signature)
            );

            if (duplicate) {
                // Report error on the current method
                const errorCode = context === 'class'
                    ? ErrorCode.TC_DUPLICATE_CLASS_METHOD_OVERLOAD
                    : context === 'interface'
                    ? ErrorCode.TC_DUPLICATE_INTERFACE_METHOD_OVERLOAD
                    : ErrorCode.TC_DUPLICATE_IMPLEMENTATION_METHOD_OVERLOAD;
                accept('error',
                    `Duplicate ${context} method overload: Method '${name}' with signature ${this.formatSignature(signature)} is already defined in this ${context}. Each overload must have a unique parameter signature.`,
                    {
                        node: method,
                        property: 'names',
                        code: errorCode
                    }
                );
            } else {
                // Check if there's a signature that differs only in parameter mutability
                const differsOnlyInMutability = signatures.find(sig =>
                    this.signaturesEqualIgnoringMutability(sig, signature) &&
                    !this.signaturesEqual(sig, signature)
                );
                
                if (differsOnlyInMutability) {
                    // Report error - cannot overload based on mutability alone
                    const errorCode = ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_MUTABILITY;
                    accept('error',
                        `Invalid ${context} method overload: Method '${name}' cannot be overloaded based on parameter mutability alone. ` +
                        `Overloads must differ in parameter types or count, not just mutability. ` +
                        `Found: ${this.formatSignature(differsOnlyInMutability)} and ${this.formatSignature(signature)}`,
                        {
                            node: method,
                            property: 'names',
                            code: errorCode
                        }
                    );
                } else {
                    const constOnly = signatures.find(sig => this.signaturesEqualIgnoringTopConst(sig, signature));
                    if (constOnly) {
                        accept('error', this.constOnlyMessage(`${context} method`, name, constOnly, signature),
                            { node: method, property: 'names', code: ErrorCode.TC_OVERLOAD_DIFFERS_ONLY_IN_CONST });
                    } else {
                        signatures.push(signature);
                    }
                }
            }
        }

        // Check for ambiguous overloads due to default parameters
        this.checkDefaultParamAmbiguity(signatures, accept);
    }

    /**
     * Compute the signature of a function for overload resolution.
     * Note: Return type is NOT included!
     */
    private computeFunctionSignature(fn: ast.FunctionDeclaration): MethodSignature {
        const genericParamCount = fn.genericParameters?.length ?? 0;
        const parameterTypes: string[] = [];
        const parameters: TypeDescription[] = [];
        const parameterMutability: boolean[] = [];
        let defaultCount = 0;

        // Get parameter types and mutability
        for (const param of fn.header.args) {
            const paramType = this.typeProvider.getType(param.type);
            parameters.push(paramType);
            parameterTypes.push(this.serializeType(paramType));
            parameterMutability.push(param.isMut || false);
            if (param.defaultValue) defaultCount++;
        }

        return {
            name: fn.name,
            genericParamCount,
            parameterTypes,
            parameters,
            parameterMutability,
            defaultCount,
            node: fn
        };
    }

    /**
     * Compute the signature of a method for overload resolution.
     * Note: Return type is NOT included!
     */
    private computeMethodSignature(name: string, method: ast.MethodHeader, substitutions?: Map<string, TypeDescription>): MethodSignature {
        const genericParamCount = method.genericParameters?.length ?? 0;
        const parameterTypes: string[] = [];
        const parameters: TypeDescription[] = [];
        const parameterMutability: boolean[] = [];
        let defaultCount = 0;

        // Get parameter types and mutability
        for (const param of method?.header?.args ?? []) {
            const written = this.typeProvider.getType(param.type);
            const paramType = substitutions && substitutions.size > 0 ? this.typeUtils.substituteGenerics(written, substitutions) : written;
            parameters.push(paramType);
            parameterTypes.push(this.serializeType(paramType));
            parameterMutability.push(param.isMut || false);
            if (param.defaultValue) defaultCount++;
        }

        return {
            name,
            genericParamCount,
            parameterTypes,
            parameters,
            parameterMutability,
            defaultCount,
            node: method
        };
    }

    /**
     * Check if two signatures are equal (for duplicate detection).
     * Signatures are equal if they have the same name, generic count, parameter types, AND parameter mutability.
     */
    private signaturesEqual(sig1: MethodSignature, sig2: MethodSignature): boolean {
        // Different names -> not equal
        if (sig1.name !== sig2.name) {
            return false;
        }

        // Different generic parameter counts -> not equal
        if (sig1.genericParamCount !== sig2.genericParamCount) {
            return false;
        }

        // Different parameter counts -> not equal
        if (sig1.parameterTypes.length !== sig2.parameterTypes.length) {
            return false;
        }

        // Check each parameter type and mutability
        for (let i = 0; i < sig1.parameterTypes.length; i++) {
            if (!this.sameParameterType(sig1, sig2, i)) {
                return false;
            }
            
            // Check parameter mutability
            if (sig1.parameterMutability[i] !== sig2.parameterMutability[i]) {
                return false;
            }
        }

        return true;
    }

    /**
     * Two parameters at one position have the same type (2.5.4). A type that is an error
     * reported elsewhere is compared by its spelling.
     */
    private sameParameterType(a: MethodSignature, b: MethodSignature, index: number): boolean {
        const x = a.parameters[index];
        const y = b.parameters[index];
        if (isErrorType(x) || isErrorType(y)) return a.parameterTypes[index] === b.parameterTypes[index];
        return this.typeUtils.areTypesEqual(x, y).success;
    }

    /**
     * Two overloads no call can tell apart (2.5.4): their parameter types are the same once
     * a `const` at the top of a parameter's type is left out (3.1.29), whatever their `mut`.
     */
    private signaturesEqualIgnoringTopConst(a: MethodSignature, b: MethodSignature): boolean {
        if (a.name !== b.name || a.genericParamCount !== b.genericParamCount || a.parameters.length !== b.parameters.length) return false;
        return a.parameters.every((x, i) => {
            const y = b.parameters[i];
            if (isErrorType(x) || isErrorType(y)) return a.parameterTypes[i] === b.parameterTypes[i];
            return this.typeUtils.areTypesEqual(this.withoutTopConst(x), this.withoutTopConst(y)).success;
        });
    }

    private withoutTopConst(type: TypeDescription): TypeDescription {
        const resolved = this.typeUtils.resolveDeepIfReference(type);
        return isConstType(resolved) ? resolved.baseType : type;
    }

    private constOnlyMessage(kind: string, name: string, first: MethodSignature, second: MethodSignature): string {
        return `Invalid ${kind} overload: '${name}' cannot be overloaded on a 'const' at the top of a parameter's type alone; no call can tell the two apart. ` +
            `Found: ${this.formatSignature(first)} and ${this.formatSignature(second)}`;
    }

    /**
     * Serialize a type description for signature comparison.
     * This creates a normalized string representation of the type.
     */
    private serializeType(type: TypeDescription): string {
        // Use the type's toString method for now
        // This should handle most cases including generics, arrays, etc.
        return type.toString();
    }

    /**
     * Format a signature for error messages.
     */
    private formatSignature(sig: MethodSignature): string {
        const genericPart = sig.genericParamCount > 0
            ? `<${Array(sig.genericParamCount).fill('T').map((_, i) => `T${i}`).join(', ')}>`
            : '';
        
        // Include mutability in parameter representation
        const paramsPart = sig.parameterTypes.map((type, i) => {
            const mutPrefix = sig.parameterMutability[i] ? 'mut ' : '';
            return `${mutPrefix}${type}`;
        }).join(', ');
        
        return `${sig.name}${genericPart}(${paramsPart})`;
    }

    /**
     * Check if a method validly shadows another method via override.
     * Returns true if current method is a class override method shadowing an impl method.
     */
    private isValidOverrideShadowing(
        current: {
            source: 'class' | 'impl';
            classMethod?: ast.ClassMethod;
        },
        existing: {
            source: 'class' | 'impl';
        }
    ): boolean {
        // Override shadowing only happens when:
        // 1. Current method is from class with override flag
        // 2. Existing method is from impl
        return current.source === 'class' &&
               current.classMethod?.isOverride === true &&
               existing.source === 'impl';
    }

    /**
     * Check if two signatures are equal ignoring parameter mutability.
     * Used to detect overloads that differ only in mutability.
     */
    private signaturesEqualIgnoringMutability(sig1: MethodSignature, sig2: MethodSignature): boolean {
        // Different names -> not equal
        if (sig1.name !== sig2.name) {
            return false;
        }

        // Different generic parameter counts -> not equal
        if (sig1.genericParamCount !== sig2.genericParamCount) {
            return false;
        }

        // Different parameter counts -> not equal
        if (sig1.parameterTypes.length !== sig2.parameterTypes.length) {
            return false;
        }

        // Check each parameter type (but NOT mutability)
        for (let i = 0; i < sig1.parameterTypes.length; i++) {
            if (!this.sameParameterType(sig1, sig2, i)) {
                return false;
            }
        }

        return true;
    }
}