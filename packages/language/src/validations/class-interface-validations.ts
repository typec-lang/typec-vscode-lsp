import { AstNode, AstUtils, DiagnosticInfo, ValidationAcceptor, ValidationChecks } from "langium";
import { ErrorCode } from "../codes/errors.js";
import * as ast from "../generated/ast.js";
import { TypeCServices } from "../type-c-module.js";
import {
    ClassTypeDescription,
    InterfaceTypeDescription,
    isClassType,
    isGenericType,
    isImplementationType,
    isInterfaceType,
    isJoinType,
    isUnionType,
    isNullableType,
    isReferenceType,
    isSelfType,
    isStructType,
    MethodType,
    TypeDescription
} from "../typing/type-c-types.js";
import { TypeCTypedValidation } from "./typed-base-validation.js";
import { coversAliasGroup, describeConflictKinds } from "../typing/interface-requirements.js";

/**
 * Class/interface validator for Type-C.
 *
 * Performs validation of:
 * - Join types (intersection types)
 * - Interface inheritance, method names, and defaults
 * - Class interface implementations
 * - Implementation types
 * - Class impl declarations
 * - Member access (optional chaining, local access, variant constructor usage)
 */
export class TypeCClassInterfaceValidator extends TypeCTypedValidation {
    private nextHiddenSelf = 0;
    constructor(services: TypeCServices) {
        super(services);
    }

    getChecks(): ValidationChecks<ast.TypeCAstType> {
        return {
            JoinType: this.checkJoinType,
            InterfaceType: [this.checkInterfaceInheritance, this.checkInterfaceMethodNames, this.checkInterfaceMethodDefaults, this.checkInterfaceMembers],
            ClassType: [this.checkClassImplementation, this.checkClassNotAnonymous],
            ImplementationType: this.checkImplementaiton,
            ClassImplementationMethodDecl: this.checkClassImplDeclaration,
            MemberAccess: [this.checkVariantConstructorUsage, this.checkMemberAccess, this.checkLocalMemberAccess, this.checkOptionalChainingBasicType, this.checkExpressionForErrors, this.checkImplementationMemberAccess, this.checkInterfaceSelfCall],
            ReferenceType: this.checkImplementationNotAType,
            BinaryExpression: this.checkOperatorSelfCall,
            IndexAccess: this.checkOperatorSelfCall,
            IndexSet: this.checkOperatorSelfCall,
            ReverseIndexAccess: this.checkOperatorSelfCall,
            ReverseIndexSet: this.checkOperatorSelfCall,
            FunctionCall: this.checkOperatorSelfCall,
            MethodHeader: this.checkMethodKeyword,
        };
    }

    /** An interface holds instance-method headers only (3.1.16): no fields, static methods or bodies. */
    checkInterfaceMembers = (node: ast.InterfaceType, accept: ValidationAcceptor): void => {
        for (const attribute of node.strayAttributes ?? []) {
            accept('error', `An interface declares methods only; '${attribute.name}' is a field.`,
                { node: attribute, code: ErrorCode.TC_INTERFACE_DEFAULT_PARAM });
        }
        for (const method of node.methods ?? []) {
            if (method.isStatic) {
                accept('error', 'An interface method is an instance method; it cannot be static.',
                    { node: method, keyword: 'static', code: ErrorCode.TC_INTERFACE_DEFAULT_PARAM });
            }
            const body = method.strayExpr ?? method.strayBody;
            if (body) {
                accept('error', 'An interface method is a header only; it has no body.',
                    { node: body, code: ErrorCode.TC_INTERFACE_DEFAULT_PARAM });
            }
        }
    };

    checkMethodKeyword = (node: ast.MethodHeader, accept: ValidationAcceptor): void => {
        if (!node.isCoroutine) return;
        accept('error', `A method is declared with 'fn', not 'cfn'; make a coroutine from a function or a lambda with 'coro'.`,
            { node, keyword: 'cfn', code: ErrorCode.TC_METHOD_DECLARED_CFN });
    };

    /**
     * Validate join (intersection) types.
     *
     * Rules:
     * 1. Join types can only combine interfaces and structs (not classes, enums, etc.)
     * 2. Cannot mix interfaces with structs in the same join
     * 3. Struct combination must have unique fields (no duplicate field names)
     * 4. Interface combination must have unique method signatures (overloading is allowed)
     */
    checkJoinType = (node: ast.JoinType, accept: ValidationAcceptor): void => {
        // Get the joined types
        const leftType = this.typeProvider.getType(node.left);
        const rightType = this.typeProvider.getType(node.right);

        // Resolve references
        const resolvedLeft = this.typeUtils.resolveIfReference(leftType);
        const resolvedRight = this.typeUtils.resolveIfReference(rightType);

        // Collect all types from nested joins
        const allTypes: TypeDescription[] = [];
        this.collectJoinTypes(resolvedLeft, allTypes);
        this.collectJoinTypes(resolvedRight, allTypes);

        // Validate that all types are either interfaces or structs
        const hasInterface = allTypes.some(t => isInterfaceType(t));
        const hasStruct = allTypes.some(t => isStructType(t));
        const hasOther = allTypes.some(t => !isInterfaceType(t) && !isStructType(t));

        // Check rule 1: Only interfaces and structs allowed
        if (hasOther) {
            const invalidType = allTypes.find(t => !isInterfaceType(t) && !isStructType(t));
            const errorCode = ErrorCode.TC_JOIN_TYPE_INVALID_MEMBER;
            accept('error',
                `Join type invalid member: Join types can only combine interfaces and structs. Found invalid type: ${invalidType?.toString()}`,
                { node, code: errorCode },
            );
            return;
        }

        // Check rule 2: Cannot mix interfaces with structs
        if (hasInterface && hasStruct) {
            const errorCode = ErrorCode.TC_JOIN_TYPE_MIXING_KINDS;
            accept('error',
                `Join type mixing error: Cannot combine interfaces with structs in the same join type. All members must be either interfaces or structs.`,
                { node, code: errorCode }
            );
            return;
        }

        // Check rule 3: a field name appears on one side only, or is overridden with `@` on the right
        if (hasStruct) {
            const structs = allTypes.filter(isStructType);
            const fieldTypeMap = new Map<string, { type: TypeDescription; sources: string[] }>();
            let duplicate: { conflict: boolean; message: string } | undefined;

            for (const struct of structs) {
                const structName = struct.toString();
                for (const field of struct.fields) {
                    const existing = fieldTypeMap.get(field.name);
                    if (existing && ast.isStructField(field.node) && field.node.isOverride) {
                        existing.type = field.type;
                        existing.sources.push(structName);
                        continue;
                    }
                    if (existing) {
                        // A name on both sides is an error even with one type, unless the right side overrides it (3.1.11)
                        const conflict = existing.type.toString() !== field.type.toString();
                        if (!duplicate || (conflict && !duplicate.conflict)) duplicate = { conflict, message: conflict
                            ? `Join struct field type conflict: Field '${field.name}' has conflicting types: '${existing.type.toString()}' in ${existing.sources.join(', ')} vs '${field.type.toString()}' in ${structName}`
                            : `Join struct field '${field.name}' is in ${existing.sources.join(', ')} and in ${structName}; write '@${field.name}: T' on the right side to override it` };
                        existing.sources.push(structName);
                    } else {
                        fieldTypeMap.set(field.name, {
                            type: field.type,
                            sources: [structName]
                        });
                    }
                }
            }
            if (duplicate) accept('error', duplicate.message, { node, code: ErrorCode.TC_JOIN_STRUCT_FIELD_TYPE_CONFLICT });
        }

        // Check rule 4: Interface methods must have compatible signatures
        // Allow duplicate methods with the same signature (inheritance), but error on conflicting signatures
        if (hasInterface) {
            const interfaces = allTypes.filter(isInterfaceType);
            this.validateInterfaceMethodCompatibility(interfaces, node, accept);
        }
    }

    /**
     * Combining interfaces merges their normalized requirements (3.1.16). Requirements
     * with the same name and parameter types must agree on parameter mutability, purity
     * and result type; different parameter lists are overloads. A conflict already inside
     * one operand is reported on that operand's declaration, not again here.
     */
    private validateInterfaceMethodCompatibility(
        interfaces: TypeDescription[],
        node: ast.JoinType,
        accept: ValidationAcceptor
    ): void {
        // A nested join is checked as part of the outermost one.
        if (ast.isJoinType(node.$container)) {
            return;
        }
        const normalized = this.typeUtils.normalizeOperandRequirements(interfaces);
        for (const conflict of normalized.conflicts) {
            if (conflict.first.origin === conflict.second.origin) {
                continue;
            }
            const first = interfaces[conflict.first.origin];
            const second = interfaces[conflict.second.origin];
            accept('error',
                conflict.kinds.length === 1 && conflict.kinds[0] === 'pure' ? this.receiverConflict(conflict.first.method, conflict.second.method) :
                `Join interface method conflict: Method '${this.describeRequirement(conflict.second.method, conflict.name)}' has conflicting ` +
                `${describeConflictKinds(conflict.kinds)}: '${this.describeRequirement(conflict.first.method, conflict.name)}' in ${first?.toString()} vs ` +
                `'${this.describeRequirement(conflict.second.method, conflict.name)}' in ${second?.toString()}`,
                { node, code: ErrorCode.TC_JOIN_INTERFACE_METHOD_SIGNATURE_CONFLICT }
            );
        }
    }

    /** The declaring interfaces can be ancestors of the two operands. */
    private receiverConflict(a: MethodType, b: MethodType): string {
        const owner = (m: MethodType) => (m.node && AstUtils.getContainerOfType(m.node, ast.isTypeDeclaration)?.name) ?? 'anonymous interface';
        return `method '${a.names[0]}' of '${owner(a)}' and '${b.names[0]}' of '${owner(b)}' combine with different receiver mutability: one requirement cannot have both`;
    }

    /** A requirement's header as written in a message: `name(mut x: T) -> R`, with `mut` for writable receivers. */
    private describeRequirement(method: MethodType, name: string): string {
        const params = method.parameters.map(p => `${p.isMut ? 'mut ' : ''}${p.type.toString()}`).join(', ');
        return `${method.isPure ? '' : 'mut '}${name}(${params}) -> ${method.returnType.toString()}`;
    }

    /**
     * Recursively collect all types from a join type.
     * Resolves reference types to get the actual interface/struct definitions.
     */
    private collectJoinTypes(type: TypeDescription, result: TypeDescription[]): void {
        // Resolve reference types first
        let resolvedType = type;
        if (isReferenceType(type)) {
            const resolved = this.typeProvider.resolveReference(type);
            if (resolved) {
                resolvedType = resolved;
            }
        }

        if (isJoinType(resolvedType)) {
            // Recursively flatten nested joins
            for (const t of resolvedType.types) {
                this.collectJoinTypes(t, result);
            }
        } else {
            result.push(resolvedType);
        }
    }


    /**
     * Check interface inheritance for method conflicts and circular references.
     *
     * Validates:
     * 1. Interfaces can only extend other interfaces
     * 2. No circular inheritance (A extends B, B extends A)
     * 3. When an interface extends another interface, it cannot override methods with
     *    different return types (same parameters, different return type).
     */
    checkInterfaceInheritance = (node: ast.InterfaceType, accept: ValidationAcceptor): void => {
        if (!node.superTypes || node.superTypes.length === 0) {
            return; // No inheritance to check
        }

        // Get the type description for this interface
        const interfaceType = this.typeProvider.getType(node);
        if (!isInterfaceType(interfaceType)) {
            return;
        }

        // Inheritance must be acyclic, including through aliases and joins. A method
        // parameter or result naming the interface is not an inheritance edge.
        const cycle = this.findInheritanceCycle(node);
        if (cycle) {
            const errorCode = ErrorCode.TC_INTERFACE_CIRCULAR_INHERITANCE;
            accept('error',
                `Circular interface inheritance detected: ${cycle.path}`,
                {
                    node: node.superTypes[cycle.via],
                    code: errorCode
                }
            );
            return; // Don't process further if there's a circular reference
        }

        for (const extendedRef of node.superTypes) {
            const parentType = this.typeProvider.getType(extendedRef);
            const resolvedParent = isReferenceType(parentType)
                ? this.typeUtils.resolveReferenceChain(parentType)
                : parentType;

            // Use asInterfaceType to handle both direct interfaces and join types that resolve to interfaces
            if (!this.typeUtils.asInterfaceType(resolvedParent)) {
                const errorCode = ErrorCode.TC_INTERFACE_INVALID_SUPERTYPE;
                accept('error',
                    `Interface can only extend other interfaces, but '${resolvedParent.toString()}' is not an interface`,
                    {
                        node: extendedRef,
                        code: errorCode
                    }
                );
            }
        }

        // Inheritance combines requirements; it does not override them. A requirement
        // with the same name and parameter types as another one, own or inherited, must
        // agree on parameter mutability, purity and result type (3.1.16). Two
        // declarations in this body are duplicates (reported as such), and a conflict
        // inside one parent is reported on that parent.
        const normalized = this.typeUtils.normalizeInterfaceRequirements(interfaceType);
        for (const conflict of normalized.conflicts) {
            const { first, second } = conflict;
            if (first.origin === second.origin) {
                continue;
            }
            const own = first.origin === -1 ? first : second.origin === -1 ? second : undefined;
            const inherited = own === first ? second : first;
            const ownHeader = own?.method.node;
            const target: AstNode = ownHeader ?? node.superTypes[Math.max(first.origin, second.origin)];
            const description = own
                ? `Method '${this.describeRequirement(own.method, conflict.name)}' in interface cannot redeclare inherited requirement ` +
                  `'${this.describeRequirement(inherited.method, conflict.name)}' with a different ${describeConflictKinds(conflict.kinds)}`
                : `Inherited requirements '${this.describeRequirement(first.method, conflict.name)}' and ` +
                  `'${this.describeRequirement(second.method, conflict.name)}' differ in ${describeConflictKinds(conflict.kinds)}`;
            accept('error',
                conflict.kinds.length === 1 && conflict.kinds[0] === 'pure' ? this.receiverConflict(first.method, second.method) :
                `Interface inheritance method conflict: ${description}. Requirements with the same name and parameter types ` +
                `must agree on parameter mutability, purity and result type.`,
                { node: target, code: ErrorCode.TC_INTERFACE_INHERITANCE_METHOD_CONFLICT }
            );
        }
    }

    /**
     * The interface declarations a declared parent stands for: the interface it names
     * (through any chain of aliases), or every interface of a join.
     */
    private parentInterfaceNodes(type: TypeDescription, seen: Set<object> = new Set()): ast.InterfaceType[] {
        let current = type;
        while (isReferenceType(current) && !seen.has(current.declaration)) {
            seen.add(current.declaration);
            const next = this.typeProvider.resolveReference(current);
            if (next === current) break;
            current = next;
        }
        if (isInterfaceType(current) && current.node && ast.isInterfaceType(current.node)) {
            return [current.node];
        }
        if (isJoinType(current)) {
            return current.types.flatMap(member => this.parentInterfaceNodes(member, new Set(seen)));
        }
        return [];
    }

    private interfaceName(node: ast.InterfaceType): string {
        return ast.isTypeDeclaration(node.$container) ? node.$container.name : 'interface';
    }

    /**
     * Finds a path of inheritance edges from this interface back to itself. Returns the
     * index of the declared parent the cycle leaves through, and the path for the message.
     */
    private findInheritanceCycle(node: ast.InterfaceType): { via: number; path: string } | undefined {
        const parentsOf = (n: ast.InterfaceType): ast.InterfaceType[][] =>
            (n.superTypes ?? []).map(ref => this.parentInterfaceNodes(this.typeProvider.getType(ref)));

        const search = (current: ast.InterfaceType, path: ast.InterfaceType[], done: Set<ast.InterfaceType>): ast.InterfaceType[] | undefined => {
            for (const parents of parentsOf(current)) {
                for (const parent of parents) {
                    if (parent === node) return [...path, parent];
                    if (done.has(parent) || path.includes(parent)) continue;
                    const found = search(parent, [...path, parent], done);
                    if (found) return found;
                    done.add(parent);
                }
            }
            return undefined;
        };

        const done = new Set<ast.InterfaceType>();
        const direct = parentsOf(node);
        for (let via = 0; via < direct.length; via++) {
            for (const parent of direct[via]) {
                const found = parent === node ? [node] : search(parent, [parent], done);
                if (found) {
                    return { via, path: [node, ...found].map(n => this.interfaceName(n)).join(' → ') };
                }
            }
        }
        return undefined;
    }

    /**
     * Check that interface methods don't use reserved names like 'init'.
     *
     * The name 'init' is reserved for class initializers/constructors,
     * so interface methods cannot use this name.
     *
     * Examples:
     * ```tc
     * interface Bad {
     *     fn init()  // ❌ Error - 'init' is reserved
     * }
     *
     * interface Good {
     *     fn initialize()  // ✅ OK
     *     fn setup()       // ✅ OK
     * }
     * ```
     */
    checkInterfaceMethodNames = (node: ast.InterfaceType, accept: ValidationAcceptor): void => {
        // Check each method in the interface
        for (const method of node.methods) {
            // Check all names for this method (methods can have multiple names for overloading)
            for (const name of method.names) {
                if (name === 'init') {
                    const errorCode = ErrorCode.TC_INTERFACE_METHOD_RESERVED_NAME;
                    accept('error',
                        `Interface method cannot be named 'init': The name 'init' is reserved for class initializers and cannot be used in interface methods`,
                        {
                            node: method,
                            code: errorCode
                        }
                    );
                }
            }
        }
    }

    /**
     * Interface methods cannot have default parameter values.
     * Defaults are implementation-specific — they belong on the implementing class or impl, not the interface contract.
     */
    checkInterfaceMethodDefaults = (node: ast.InterfaceType, accept: ValidationAcceptor): void => {
        for (const method of node.methods) {
            for (const param of method.header?.args ?? []) {
                if (param.defaultValue) {
                    accept('error',
                        `Interface methods cannot have default parameter values. Default values are implementation-specific — move the default to the implementing class or impl.`,
                        {
                            node: param.defaultValue,
                            code: ErrorCode.TC_INTERFACE_DEFAULT_PARAM
                        }
                    );
                }
            }
        }
    }

    /**
     * Check class implementation of interfaces.
     *
     * When a class declares it extends interfaces (e.g., `class Container<T>`),
     * validate that it properly implements all required methods.
     */
    checkClassImplementation = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        if (!node.superTypes || node.superTypes.length === 0) {
            return; // No interfaces to implement
        }

        // Get the class type
        const classType = this.typeProvider.getType(node);
        if (!isClassType(classType)) {
            return;
        }

        // Check each extended interface
        for (const superTypeRef of node.superTypes) {
            const interfaceType = this.typeProvider.getType(superTypeRef);
            const resolvedInterface = isReferenceType(interfaceType)
                ? this.typeProvider.resolveReference(interfaceType)
                : interfaceType;

            if (!isInterfaceType(resolvedInterface)) {
                // Bug D: grammar accepts `class Foo : Bar { ... }` for any
                // type-reference Bar, but Type-C class supertypes must be
                // interfaces — class-from-class inheritance is not
                // implemented (no field/method propagation, no super-init
                // chaining). Silently accepting non-interface supertypes
                // produces dead code that looks like inheritance and isn't.
                accept('error',
                    `Class supertype must be an interface, found '${resolvedInterface.toString()}'. ` +
                    `Type-C does not support class-from-class inheritance.`,
                    {
                        node: superTypeRef,
                        code: ErrorCode.TC_CLASS_INVALID_SUPERTYPE
                    });
                continue;
            }

            // Use the existing compatibility check from type-utils
            const compatResult = this.typeUtils.isClassAssignableToInterface(classType, resolvedInterface);
            if (!compatResult.success) {
                const errorCode = ErrorCode.TC_VARIABLE_INTERFACE_IMPLEMENTATION_ERROR;
                const errorMsg = compatResult.permissionMismatch && compatResult.message
                    ? compatResult.message
                    : `Class must implement interface '${resolvedInterface.toString()}': ${compatResult.message}`;
                accept('error', errorMsg, {
                    node: compatResult.permissionMismatch && ast.isTypeDeclaration(node.$container) ? node.$container : superTypeRef,
                    code: errorCode
                });
            }
        }
    }

    /** An adoption error is reported at the adopting class's name; the `impl` clause is its related location. */
    private adoptionSite(clause: ast.ClassImplementationMethodDecl): DiagnosticInfo<AstNode, string> {
        const declaration = clause.$container.$container;
        if (!ast.isTypeDeclaration(declaration) || !clause.$cstNode) return { node: clause };
        return {
            node: declaration,
            property: 'name',
            relatedInformation: [{
                location: { uri: AstUtils.getDocument(clause).textDocument.uri, range: clause.$cstNode.range },
                message: `'${this.getImplName(clause.type)}' is adopted here`
            }]
        };
    }

    checkImplementaiton = (node: ast.ImplementationType, accept: ValidationAcceptor): void => {
        const supertypes = (node?.superTypes ?? []).map(e => this.typeUtils.resolveIfReference(this.typeProvider.getType(e)));
        for (const [i, v] of supertypes.entries()) {
            if(!isInterfaceType(v)) {
                accept('error', `Implementation requirement is not an interface`, {
                    code: ErrorCode.TC_IMPL_REQUIREMENT_NOT_INTERFACE,
                    node: node.superTypes[i]
                })
            }
        }

        // A static requirement must be const: a static binding grants no write or rebind
        // permission (3.1.18.3).
        for (const attribute of node.attributes ?? []) {
            if (attribute.isStatic && !attribute.isConst) {
                accept('error',
                    `Static implementation requirement '${attribute.name}' must be const: a static binding cannot grant write permission`,
                    { node: attribute, property: 'name', code: ErrorCode.TC_IMPL_CONST_BINDING });
            }
        }

        // Construction belongs to the host class (3.1.18.4).
        for (const method of node.methods ?? []) {
            const index = method.method?.names.indexOf('init') ?? -1;
            if (index >= 0) {
                accept('error',
                    `An implementation cannot declare init: construction belongs to the adopting class`,
                    { node: method.method, property: 'names', index, code: ErrorCode.TC_IMPL_INIT });
            }
        }
    }

    /**
     * Check member access for proper usage of optional chaining.
     *
     * Rules:
     * 1. Accessing a nullable type with `.` → error (should use `?.`)
     *    UNLESS there's `?.` somewhere in the parent chain (nullability propagation)
     * 2. Accessing a non-nullable type with `?.` → warning
     *
     * Examples:
     * - `e?.serialize()` where `e: Entity?` → ✅ OK
     * - `e.serialize()` where `e: Entity?` → ❌ Error
     * - `e?.serialize()` where `e: Entity` → ⚠️ Warning
     * - `e.serialize()` where `e: Entity` → ✅ OK
     * - `c?.getData().getValue()` → ✅ OK (nullability propagates from `?.`)
     */
    checkMemberAccess = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const baseType = this.typeProvider.getType(node.expr);
        const isBaseNullable = isNullableType(baseType);
        const usesOptionalChaining = node.isNullable;

        // Check if optional chaining is used anywhere in the parent chain
        const hasOptionalChainingInChain = this.hasOptionalChaining(node.expr);

        // Rule 1: Accessing nullable type with regular `.`
        // EXCEPTION: If there's `?.` in the parent chain, nullability propagates so `.` is OK
        if (isBaseNullable && !usesOptionalChaining && !hasOptionalChainingInChain) {
            const errorCode = ErrorCode.TC_NULLABLE_ACCESSED_WITHOUT_OPTIONAL_CHAINING;
            accept('error',
                `Cannot access member of nullable type '${baseType.toString()}' using '.'. Use optional chaining '?.' instead, or unwrap with '!' if you're certain the value is not null.`,
                {
                    node,
                    property: 'element',
                    code: errorCode
                }
            );
            return;
        }

        // Rule 2: Accessing non-nullable type with `?.`. A type parameter is exempt: it may be
        // nullable in some instances.
        if (!isBaseNullable && usesOptionalChaining && !isGenericType(this.typeUtils.resolveIfReference(baseType))) {
            const errorCode = ErrorCode.TC_NON_NULLABLE_ACCESSED_WITH_OPTIONAL_CHAINING;
            accept('warning',
                `Unnecessary optional chaining: Type '${baseType.toString()}' is not nullable. Use regular member access '.' instead.`,
                {
                    node,
                    property: 'element',
                    code: errorCode
                }
            );
        }
    }

    /**
     * Check that local attributes and methods are only accessed within their class scope.
     *
     * Local members (marked with `local` keyword) are private to the class and cannot be accessed
     * from outside the class, even from subclasses or instances in other contexts.
     *
     * Rules:
     * 1. Local attributes can only be accessed within methods of the same class
     * 2. Local methods can only be called within methods of the same class
     * 3. Access via `this` within the class is allowed
     * 4. Access from outside the class (even from subclasses) is forbidden
     *
     * Examples:
     * ```tc
     * class Counter {
     *     local let count: u32 = 0
     *     local fn increment() { this.count += 1 }
     *
     *     fn getCount() -> u32 = this.count  // ✅ OK - accessing local within class
     *     fn tick() { this.increment() }      // ✅ OK - calling local method within class
     * }
     *
     * let c = new Counter()
     * let x = c.count           // ❌ Error - accessing local attribute outside class
     * c.increment()             // ❌ Error - calling local method outside class
     * ```
     */
    checkLocalMemberAccess = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const element = node.element?.ref;
        if (!element) {
            return; // Unresolved reference, will be caught elsewhere
        }

        // Check if accessing a class attribute
        if (ast.isClassAttributeDecl(element)) {
            if (!element.isLocal) {
                return; // Not a local attribute, no validation needed
            }

            // Get the containing class of the attribute
            const attributeClass = AstUtils.getContainerOfType(element, ast.isClassType);
            if (!attributeClass) {
                return; // Shouldn't happen, but be safe
            }

            // Check if we're accessing from within the same class
            if (this.isAccessWithinClass(node, attributeClass)) {
                return; // ✅ Access from within the same class is allowed
            }

            // ❌ Error: Accessing local attribute from outside the class
            const errorCode = ErrorCode.TC_LOCAL_ATTRIBUTE_ACCESS_OUTSIDE_CLASS;
            accept('error',
                `Cannot access local attribute '${element.name}' outside of its class. ` +
                `Local attributes are private to the class and can only be accessed by code inside the class.`,
                {
                    node,
                    property: 'element',
                    code: errorCode
                }
            );
            return;
        }

        // Check if accessing a class method
        if (ast.isClassMethod(element)) {
            if (!element.isLocal) {
                return; // Not a local method, no validation needed
            }

            // A local implementation method becomes private to each adopting class (3.1.18.4).
            if (ast.isImplementationType(element.$container)) {
                if (this.isWithinImplementationOrAdopter(node, element.$container)) {
                    return;
                }
                const methodNames = element.method?.names || ['method'];
                accept('error',
                    `Cannot access local method '${methodNames[0]}' outside of its class. ` +
                    `A local implementation method is private to the adopting class.`,
                    { node, property: 'element', code: ErrorCode.TC_LOCAL_METHOD_ACCESS_OUTSIDE_CLASS });
                return;
            }

            // Get the containing class of the method
            const methodClass = AstUtils.getContainerOfType(element, ast.isClassType);
            if (!methodClass) {
                return; // Shouldn't happen, but be safe
            }

            // Check if we're accessing from within the same class
            if (this.isAccessWithinClass(node, methodClass)) {
                return; // ✅ Access from within the same class is allowed
            }

            // ❌ Error: Accessing local method from outside the class
            const errorCode = ErrorCode.TC_LOCAL_METHOD_ACCESS_OUTSIDE_CLASS;
            const methodNames = element.method?.names || ['method'];
            accept('error',
                `Cannot access local method '${methodNames[0]}' outside of its class. ` +
                `Local methods are private to the class and can only be called by code inside the class.`,
                {
                    node,
                    property: 'element',
                    code: errorCode
                }
            );
        }
    }

    /** True inside the implementation itself or inside a class that adopts it. */
    private isWithinImplementationOrAdopter(node: AstNode, impl: ast.ImplementationType): boolean {
        if (AstUtils.getContainerOfType(node, ast.isImplementationType) === impl) return true;
        let classNode = AstUtils.getContainerOfType(node, ast.isClassType);
        while (classNode) {
            const adopts = (classNode.implementations ?? []).some(decl =>
                this.typeUtils.resolveIfReference(this.typeProvider.getType(decl.type)).node === impl);
            if (adopts) return true;
            classNode = AstUtils.getContainerOfType(classNode.$container, ast.isClassType);
        }
        return false;
    }

    /**
     * A class declaration is permitted only as the complete definition of a named type
     * declaration. An inline class type in a parameter, field, array element type or any
     * other type expression is an error; an alias of a named class is fine.
     */
    checkClassNotAnonymous = (node: ast.ClassType, accept: ValidationAcceptor): void => {
        if (ast.isTypeDeclaration(node.$container) && node.$containerProperty === 'definition') {
            return;
        }
        accept('error',
            `A class must be the complete definition of a named type declaration, as in 'type Name = class { ... }'.`,
            { node, keyword: 'class', code: ErrorCode.TC_CLASS_ANONYMOUS }
        );
    }

    /**
     * Helper method to check if a member access is within the same class.
     *
     * Code belonging to a class is everything inside its declaration: instance and
     * static methods, static blocks, field initializers and lambdas nested in them.
     *
     * @param accessNode The member access node
     * @param targetClass The class that contains the member being accessed
     * @returns true if the access is from within the same class, false otherwise
     */
    private isAccessWithinClass(accessNode: ast.MemberAccess, targetClass: ast.ClassType): boolean {
        return AstUtils.getContainerOfType(accessNode.$container, ast.isClassType) === targetClass;
    }

    /**
     * Check that variant constructor expressions are only used in function call contexts.
     *
     * Variant constructors like Option.Some are inferred as function types for ease of use,
     * but they cannot be stored in variables or passed as parameters without being called.
     *
     * Examples:
     * - Option.Some(42) ✅ OK (function call)
     * - let z = Option.Some<u32> ❌ Error (storing constructor reference)
     * - foo(Option.Some) ❌ Error (passing constructor as argument)
     */
    checkVariantConstructorUsage = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        // Get the type of this reference
        const targetRef = node.element?.ref;
        // A constructor without fields may be written without its parentheses (2.9.15).
        if(ast.isVariantConstructor(targetRef) && targetRef.params.length > 0 && !ast.isFunctionCall(node.$container)){
            if(!(ast.isFunctionCall(node.$container) && (node.$containerProperty === "expr"))){
                accept("error", "Variant constructors must be called", {
                    node,
                    code: ErrorCode.TC_VARIANT_CONSTRUCTOR_NOT_CALLED
                })
            }
        }
    }

    /**
     * Check class impl declaration.
     *
     * When a class uses an impl (e.g., `impl Default3DImpl<vec3>(pos, scale, rot)`),
     * validate:
     * 1. The referenced type is actually an implementation type
     * 2. The argument count matches the expected attributes
     * 3. Each argument type matches the expected attribute type
     * 4. All interface methods required by the impl are satisfied
     *
     * Examples:
     * ```tc
     * type Default3DImpl<T> = impl Object3D (
     *     pos: T,
     *     scale: T,
     *     rot: T
     * ) { ... }
     *
     * class Mesh {
     *     let pos: vec3
     *     let scale: vec3
     *     let rot: vec3
     *     impl Default3DImpl<vec3>(pos, scale, rot)  // ✅ OK - 3 args, all vec3
     * }
     *
     * class BadMesh {
     *     let pos: vec3
     *     impl Default3DImpl<vec3>(pos)  // ❌ Error - needs 3 args
     * }
     *
     * class BadMesh2 {
     *     let pos: u32
     *     let scale: vec3
     *     let rot: vec3
     *     impl Default3DImpl<vec3>(pos, scale, rot)  // ❌ Error - pos is u32, not vec3
     * }
     * ```
     */
    checkClassImplDeclaration = (node: ast.ClassImplementationMethodDecl, accept: ValidationAcceptor): void => {
        // Get the impl type being referenced
        const implRefType = this.typeProvider.getType(node.type);

        // Resolve the reference to get the actual implementation type
        let resolvedImplType = isReferenceType(implRefType)
            ? this.typeProvider.resolveReference(implRefType)
            : implRefType;

        // Resolve again if still a reference (nested references)
        resolvedImplType = this.typeUtils.resolveIfReference(resolvedImplType);

        // Verify it's an implementation type
        if (!isImplementationType(resolvedImplType)) {
            accept('error', `Expected implementation reference, instead got ${resolvedImplType.kind}`, {
                node: node.type,
                code: ErrorCode.TC_IMPL_NOT_IMPL
            })

            return;
        }

        // Get the expected attributes from the impl type
        const expectedAttributes = resolvedImplType.attributes;

        // Get the provided arguments
        const providedArgs = node.args || [];

        // Check 1: Argument count must match
        if (providedArgs.length !== expectedAttributes.length) {
            const errorCode = ErrorCode.TC_IMPL_ARG_COUNT_MISMATCH;
            accept('error',
                `Implementation argument count mismatch: ` +
                `'${this.getImplName(node.type)}' expects ${expectedAttributes.length} argument(s), ` +
                `but got ${providedArgs.length}`,
                { ...this.adoptionSite(node), code: errorCode }
            );
            return;
        }

        // Check 2: Each argument type must match the expected attribute type
        // Build generic substitutions from the impl reference if it has generic args
        let substitutions: Map<string, TypeDescription> | undefined;
        if (isReferenceType(implRefType) && implRefType.genericArgs.length > 0 && implRefType.declaration.genericParameters) {
            substitutions = new Map<string, TypeDescription>();
            implRefType.declaration.genericParameters.forEach((param, i) => {
                if (i < implRefType.genericArgs.length) {
                    substitutions!.set(param.name, implRefType.genericArgs[i]);
                }
            });
        }

        for (let i = 0; i < providedArgs.length; i++) {
            const argRef = providedArgs[i].ref;
            if (!argRef || !ast.isClassAttributeDecl(argRef)) {
                continue; // Unresolved reference, will be caught elsewhere
            }
            const requirement = expectedAttributes[i];
            const at = { node, property: 'args', index: i } as const;

            // Storage kind matches in both directions, independently of the type (3.1.18.3).
            if (requirement.isStatic !== argRef.isStatic) {
                accept('error',
                    `Implementation argument ${i + 1} ('${argRef.name}') storage kind mismatch: ` +
                    `requirement '${requirement.name}' is ${requirement.isStatic ? 'static' : 'an instance attribute'}, ` +
                    `but the host field is ${argRef.isStatic ? 'static' : 'an instance field'}`,
                    { ...at, code: ErrorCode.TC_IMPL_STORAGE_KIND });
            }

            // A writable requirement cannot bind a read-only host field (3.1.18.2).
            if (!requirement.isConst && argRef.isConst) {
                accept('error',
                    `Implementation argument ${i + 1} ('${argRef.name}') is a const field, ` +
                    `but requirement '${requirement.name}' is writable; declare the requirement const`,
                    { ...at, code: ErrorCode.TC_IMPL_CONST_BINDING });
            }

            // Get the actual type of the provided argument (the class attribute)
            const argType = this.typeProvider.getType(argRef.type);

            // Get the expected type from the impl attribute
            let expectedType = requirement.type;

            // Apply generic substitutions if we have them
            if (substitutions && substitutions.size > 0) {
                expectedType = this.typeUtils.substituteGenerics(expectedType, substitutions);
            }

            // A writable requirement needs the identical type (3.1.18.1); a const one is a
            // read-only view that the field fits without conversion (3.1.18.2).
            const compatResult = requirement.isConst
                ? this.typeUtils.isConversionFreeAssignable(argType, expectedType)
                : this.typeUtils.areTypesEqual(argType, expectedType);
            if (!compatResult.success) {
                const errorCode = ErrorCode.TC_IMPL_ARG_TYPE_MISMATCH;
                const errorMsg = `Implementation argument ${i + 1} ('${argRef.name}') type mismatch: ` +
                      `Expected '${expectedType.toString()}', but got '${argType.toString()}'` +
                      (requirement.isConst ? '' : ` (a writable requirement binds a field of the identical type)`);
                accept('error', errorMsg, { ...at, code: errorCode });
            }
        }

        this.checkAdoptedStaticTypeParameters(node, resolvedImplType.node, accept);

        // Check 3: Validate that impl interface requirements are satisfied by the class
        // This ensures that when an impl extends an interface but doesn't implement all methods,
        // the class using the impl provides the missing methods
        this.checkImplInterfaceRequirementsSatisfied(node, resolvedImplType, implRefType, accept);
    }

    /**
     * Check that all interface methods required by an impl are satisfied by the class.
     *
     * When an impl extends an interface (e.g., `impl Object3D`), it may implement some
     * interface methods but not all. The impl methods can then call the unimplemented
     * interface methods (e.g., `this.randomFn()`), expecting them to be provided elsewhere.
     *
     * This validation ensures that the class using the impl provides all methods that:
     * 1. Are required by the interface
     * 2. Are NOT implemented by the impl itself
     * 3. Are NOT provided by other impls
     *
     * Examples:
     * ```tc
     * type Object3D = interface {
     *     fn getPos() -> vec3
     *     fn randomFn() -> vec3
     * }
     *
     * type Default3DImpl<T> = impl Object3D (pos: T) {
     *     fn getPos() = this.position
     *     fn useRandom() = this.randomFn()  // Calls interface method
     * }
     *
     * class MyObject {
     *     let pos: vec3
     *     impl Default3DImpl<vec3>(pos)
     *     // ❌ Error: Must provide randomFn() since impl doesn't implement it
     * }
     *
     * class MyObject2 {
     *     let pos: vec3
     *     impl Default3DImpl<vec3>(pos)
     *     fn randomFn() -> vec3 { ... }  // ✅ OK: Provides missing method
     * }
     * ```
     */
    private checkImplInterfaceRequirementsSatisfied = (
        implDeclNode: ast.ClassImplementationMethodDecl,
        resolvedImplType: TypeDescription,
        implRefType: TypeDescription,
        accept: ValidationAcceptor
    ): void => {
        if (!isImplementationType(resolvedImplType)) {
            return;
        }

        // Build generic substitutions from the impl reference if it has generic args
        let substitutions: Map<string, TypeDescription> | undefined;
        if (isReferenceType(implRefType) && implRefType.genericArgs.length > 0 && implRefType.declaration.genericParameters) {
            substitutions = new Map<string, TypeDescription>();
            implRefType.declaration.genericParameters.forEach((param, i) => {
                if (i < implRefType.genericArgs.length) {
                    substitutions!.set(param.name, implRefType.genericArgs[i]);
                }
            });
        }

        // Get the containing class
        const classNode = AstUtils.getContainerOfType(implDeclNode, ast.isClassType);
        if (!classNode) {
            return;
        }

        const classType = this.typeProvider.getType(classNode);
        if (!isClassType(classType)) {
            return;
        }

        // Check each interface that this impl extends
        for (const targetType of resolvedImplType.targetTypes) {
            // Resolve reference types to get the actual interface
            let resolvedTargetType = isReferenceType(targetType)
                ? this.typeProvider.resolveReference(targetType)
                : targetType;

            const interfaceType = this.typeUtils.asInterfaceType(resolvedTargetType);
            if (!interfaceType) {
                continue; // Not an interface, skip
            }

            // Check each normalized requirement (own and inherited)
            for (const interfaceMethod of this.typeUtils.collectAllInterfaceMethods(interfaceType)) {
                // Apply generic substitutions to the interface method if we have them
                let expectedMethod = interfaceMethod;
                if (substitutions && substitutions.size > 0) {
                    expectedMethod = {
                        ...interfaceMethod,
                        parameters: interfaceMethod.parameters.map(p => ({
                            name: p.name,
                            type: this.typeUtils.substituteGenerics(p.type, substitutions),
                            isMut: p.isMut,
                            hasDefault: p.hasDefault
                        })),
                        returnType: this.typeUtils.substituteGenerics(interfaceMethod.returnType, substitutions)
                    };
                }

                // Check if this interface method is implemented by the impl itself
                const implementedByImpl = resolvedImplType.methods.some(implMethod =>
                    this.methodMatchesInterfaceMethod(implMethod, expectedMethod, classType)
                );

                if (implementedByImpl) {
                    continue; // Impl provides this method, no need for class to provide it
                }

                // Check if the class provides this method (directly or via other impls)
                // Collect all class methods + methods from all impls
                const allClassMethods = [...classType.methods];

                // Add methods from all other impls
                for (const otherImplRef of classType.implementations) {
                    const otherImpl = this.typeProvider.resolveReference(otherImplRef);
                    if (isImplementationType(otherImpl)) {
                        // Build substitutions for this other impl
                        let otherSubstitutions: Map<string, TypeDescription> | undefined;
                        if (isReferenceType(otherImplRef) && otherImplRef.genericArgs.length > 0 && otherImplRef.declaration.genericParameters) {
                            otherSubstitutions = new Map<string, TypeDescription>();
                            otherImplRef.declaration.genericParameters.forEach((param, i) => {
                                if (i < otherImplRef.genericArgs.length) {
                                    otherSubstitutions!.set(param.name, otherImplRef.genericArgs[i]);
                                }
                            });
                        }

                        // Add substituted methods from other impl
                        for (const otherImplMethod of otherImpl.methods) {
                            if (otherSubstitutions && otherSubstitutions.size > 0) {
                                allClassMethods.push({
                                    ...otherImplMethod,
                                    parameters: otherImplMethod.parameters.map(p => ({
                                        name: p.name,
                                        type: this.typeUtils.substituteGenerics(p.type, otherSubstitutions!),
                                        isMut: p.isMut,
                                        hasDefault: p.hasDefault
                                    })),
                                    returnType: this.typeUtils.substituteGenerics(otherImplMethod.returnType, otherSubstitutions!)
                                });
                            } else {
                                allClassMethods.push(otherImplMethod);
                            }
                        }
                    }
                }

                // Check if any method in the class (including from other impls) provides this interface method
                const providedByClass = allClassMethods.some(classMethod =>
                    this.methodMatchesInterfaceMethod(classMethod, expectedMethod, classType)
                );

                if (!providedByClass) {
                    // Missing required interface method
                    const errorCode = ErrorCode.TC_IMPL_INTERFACE_METHOD_NOT_SATISFIED;
                    const methodSignature = `${expectedMethod.names.join(' | ')}(${expectedMethod.parameters.map(p => `${p.name}: ${p.type.toString()}`).join(', ')}) -> ${expectedMethod.returnType.toString()}`;
                    accept('error',
                        `Class must implement interface method '${expectedMethod.names[0]}': ` +
                        `Implementation '${this.getImplName(implDeclNode.type)}' extends interface with method '${methodSignature}', ` +
                        `but neither the impl nor the class provides this method.`,
                        { ...this.adoptionSite(implDeclNode), code: errorCode }
                    );
                }
            }
        }
    }

    /**
     * Check if a method matches an interface method's signature.
     *
     * @param method The method to check (from impl or class)
     * @param interfaceMethod The interface method to match against
     * @returns true if the method satisfies the interface method requirement
     */
    private methodMatchesInterfaceMethod(
        method: MethodType,
        interfaceMethod: MethodType,
        classType?: ClassTypeDescription
    ): boolean {
        // One method must carry every name of the requirement's alias group.
        if (!coversAliasGroup(method.names, interfaceMethod.names)) {
            return false;
        }

        // CRITICAL: Interface methods are always public
        // Local (private) methods cannot implement interface methods
        if (method.isLocal) {
            return false;
        }

        // A provided static method does not satisfy an instance requirement (3.1.18.4).
        if (method.isStatic) {
            return false;
        }

        // Substitute Self with the class type before comparing signatures
        let effectiveMethod = method;
        let effectiveInterfaceMethod = interfaceMethod;
        if (classType) {
            const selfSubs = new Map<string, TypeDescription>([['Self', classType]]);
            if (isSelfType(method.returnType)) {
                effectiveMethod = { ...method, returnType: this.typeUtils.substituteGenerics(method.returnType, selfSubs) };
            }
            if (isSelfType(interfaceMethod.returnType)) {
                effectiveInterfaceMethod = { ...interfaceMethod, returnType: this.typeUtils.substituteGenerics(interfaceMethod.returnType, selfSubs) };
            }
        }

        // Check signature compatibility
        const compatResult = this.typeUtils.isMethodImplementationCompatible(effectiveMethod, effectiveInterfaceMethod);
        return compatResult.success && (!interfaceMethod.isPure || method.isPure);
    }

    /**
     * Helper method to get a display name for an impl type reference.
     */
    private getImplName(typeRef: ast.ReferenceType): string {
        if (typeRef.field?.ref && ast.isTypeDeclaration(typeRef.field.ref)) {
            const decl = typeRef.field.ref;
            if (typeRef.genericArgs && typeRef.genericArgs.length > 0) {
                return `${decl.name}<${typeRef.genericArgs.map(g => g.$cstNode?.text || '?').join(', ')}>`;
            }
            return decl.name;
        }
        return typeRef.$cstNode?.text || 'unknown';
    }


    /**
     * An implementation is a descriptor, not a value type (3.1.18.4): its name appears only
     * in an adoption `impl Name(...)`, never as a variable, field, parameter, result,
     * type argument or `new` target.
     */
    checkImplementationNotAType = (node: ast.ReferenceType, accept: ValidationAcceptor): void => {
        const decl = node.field?.ref;
        if (!decl || !ast.isTypeDeclaration(decl) || !ast.isImplementationType(decl.definition)) return;
        if (ast.isClassImplementationMethodDecl(node.$container) && node.$container.type === node) return;
        accept('error',
            `Implementation '${decl.name}' is not a type: an implementation can only be adopted by a class with 'impl ${decl.name}(...)'`,
            { node, code: ErrorCode.TC_IMPL_NOT_A_TYPE });
    }

    /**
     * Static requirements and provided static methods use the implementation-name
     * qualifier, and only inside that implementation's bodies; the qualifier reaches no
     * instance member, and `this` or a Self value reaches no static one (3.1.18.3).
     */
    checkImplementationMemberAccess = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const target = node.element?.ref;
        const qualified = this.implementationQualifier(node.expr);
        if (qualified) {
            const enclosing = AstUtils.getContainerOfType(node, ast.isImplementationType);
            if (enclosing !== qualified.definition) {
                accept('error',
                    `Implementation '${qualified.name}' is not a type and has no static side of its own: ` +
                    `outside its bodies, adopted static methods are called through the adopting class's name`,
                    { node: node.expr, code: ErrorCode.TC_IMPL_NOT_A_TYPE });
                return;
            }
            if (target && this.isInstanceImplementationMember(target)) {
                accept('error',
                    `Instance member '${node.element.$refText}' cannot be reached through the implementation name '${qualified.name}'; use 'this.${node.element.$refText}'`,
                    { node, property: 'element', code: ErrorCode.TC_MEMBER_INSTANCE_THROUGH_TYPE });
            }
            return;
        }
        // `this` in static code is already class.static-instance-access.
        const staticThis = ast.isThisExpression(node.expr) &&
            AstUtils.getContainerOfType(node, ast.isClassMethod)?.isStatic === true;
        if (target && !staticThis && this.isStaticImplementationMember(target) &&
            this.typeProvider.isImplementationReceiver(this.typeProvider.getType(node.expr))) {
            const impl = AstUtils.getContainerOfType(target, ast.isImplementationType);
            const name = impl && ast.isTypeDeclaration(impl.$container) ? impl.$container.name : 'the implementation';
            accept('error',
                `Static member '${node.element.$refText}' cannot be reached through a value; use '${name}.${node.element.$refText}'`,
                { node, property: 'element', code: ErrorCode.TC_MEMBER_STATIC_THROUGH_VALUE });
        }
    }

    /** The implementation declaration an expression names directly (`Name` in `Name.member`). */
    private implementationQualifier(expr: ast.Expression): ast.TypeDeclaration | undefined {
        if (!ast.isQualifiedReference(expr) || (expr.genericArgs?.length ?? 0) > 0) return undefined;
        const ref = expr.reference?.ref;
        return ref && ast.isTypeDeclaration(ref) && ast.isImplementationType(ref.definition) ? ref : undefined;
    }

    private isStaticImplementationMember(target: AstNode): boolean {
        if (!ast.isImplementationType(target.$container)) return false;
        return (ast.isImplementationAttributeDecl(target) || ast.isClassMethod(target)) && target.isStatic;
    }

    private isInstanceImplementationMember(target: AstNode): boolean {
        if (ast.isImplementationType(target.$container)) {
            return (ast.isImplementationAttributeDecl(target) || ast.isClassMethod(target)) && !target.isStatic;
        }
        // A method promised by an interface requirement is an instance method.
        return ast.isMethodHeader(target) && ast.isInterfaceType(target.$container);
    }

    /**
     * A call to an interface method whose parameter types contain Self needs the
     * receiver's concrete class (3.1.19): while the receiver is known only through an
     * interface, the call is rejected, whatever the argument. Through such a receiver, a
     * result holding Self inside an array, struct or generic instance has no available
     * view [type.mismatch].
     */
    checkInterfaceSelfCall = (node: ast.MemberAccess, accept: ValidationAcceptor): void => {
        const target = node.element?.ref;
        if (!target || !ast.isMethodHeader(target) || !ast.isInterfaceType(target.$container)) return;
        const receiverType = this.typeProvider.getType(node.expr);
        const base = this.receiverBase(receiverType);
        // A union bound of interfaces hides the class like one interface does
        const viaUnion = isUnionType(base) && base.types.length > 0 &&
            base.types.every(t => this.typeUtils.asInterfaceType(this.typeUtils.resolveDeepIfReference(t)) !== undefined);
        if (!viaUnion && !this.isAbstractInterfaceReceiver(receiverType)) return;
        const iface = viaUnion
            ? this.typeUtils.asInterfaceType(this.typeProvider.getType(target.$container))
            : this.typeUtils.asInterfaceType(base);
        if (!iface) return;
        const methods = this.typeUtils.collectInterfaceRequirementSources(iface)
            .map(source => source.method).filter(m => m.node === target);
        // A method used as a value is no call: member.method-value reports it (2.9.13).
        const called = ast.isFunctionCall(node.$container) && node.$container.expr === node;
        if (called && methods.some(m => m.parameters.some(p => this.typeUtils.containsMethodSelf(p.type, m)))) {
            accept('error',
                `Method '${node.element.$refText}' takes a Self parameter, so it can be called only on a receiver whose concrete class is known; ` +
                `this receiver is known only through an interface. Narrow it first, e.g. with 'is'`,
                { node, property: 'element', code: ErrorCode.TC_INTERFACE_SELF_CALL });
            return;
        }
        if (methods.some(m => this.hasUnavailableSelfResult(m, iface))) {
            accept('error',
                `The result of '${node.element.$refText}' holds Self inside an array, struct, generic instance or callable slot; ` +
                `through an interface receiver no compatible view of the hidden implementing type is available`,
                { node, property: 'element', code: ErrorCode.TC_VARIABLE_TYPE_MISMATCH });
        }
    }

    /**
     * The operator form of the Self-parameter call rule (3.1.19): an operator method,
     * index or call operator, declared by an interface with a Self parameter, applied to
     * an operand known only through that interface.
     */
    checkOperatorSelfCall = (node: ast.BinaryExpression | ast.IndexAccess | ast.IndexSet | ast.ReverseIndexAccess | ast.ReverseIndexSet | ast.FunctionCall, accept: ValidationAcceptor): void => {
        let receiver: ast.Expression | undefined;
        let operator: string;
        let args: ast.Expression[];
        if (ast.isBinaryExpression(node)) {
            [receiver, operator, args] = [node.left, node.op, [node.right]];
        } else if (ast.isIndexAccess(node)) {
            [receiver, operator, args] = [node.expr, '[]', [...(node.indexes ?? [])]];
        } else if (ast.isIndexSet(node)) {
            [receiver, operator, args] = [node.expr, '[]=', [...(node.indexes ?? []), node.value]];
        } else if (ast.isReverseIndexAccess(node)) {
            [receiver, operator, args] = [node.expr, '[-]', [node.index]];
        } else if (ast.isReverseIndexSet(node)) {
            [receiver, operator, args] = [node.expr, '[-]=', [node.index, node.value]];
        } else {
            if (ast.isMemberAccess(node.expr)) return; // a method call, checked on the member access
            [receiver, operator, args] = [node.expr, '()', [...(node.args ?? [])]];
        }
        if (!receiver || args.some(a => !a)) return;
        const receiverType = this.typeProvider.getType(receiver);
        if (!this.isAbstractInterfaceReceiver(receiverType)) return;
        const iface = this.typeUtils.asInterfaceType(this.receiverBase(receiverType));
        if (!iface) return;
        const candidates = this.typeUtils.collectInterfaceRequirementSources(iface)
            .map(source => source.method)
            .filter(m => m.names.includes(operator) && m.parameters.length === args.length);
        if (candidates.length === 0) return;
        // The operator the operands select: the only candidate, or those the arguments fit.
        const argTypes = args.map(a => this.typeProvider.getType(a));
        const exact = candidates.filter(m => m.parameters.every((p, i) =>
            this.typeUtils.areTypesEqual(argTypes[i], this.typeUtils.specializeMethodSlot(p.type, iface, m)).success));
        const fitting = exact.length ? exact : candidates.length === 1 ? candidates : candidates.filter(m => m.parameters.every((p, i) =>
            this.typeUtils.isAssignable(argTypes[i], this.typeUtils.specializeMethodSlot(p.type, iface, m)).success));
        if (fitting.length === 0) return;
        if (fitting.every(m => m.parameters.some(p => this.typeUtils.containsMethodSelf(p.type, m)))) {
            accept('error',
                `Operator '${operator}' takes a Self parameter, so it applies only to an operand whose concrete class is known; ` +
                `this operand is known only through an interface. Narrow it first, e.g. with 'is'`,
                { node, code: ErrorCode.TC_INTERFACE_SELF_CALL });
            return;
        }
        if (fitting.some(m => this.hasUnavailableSelfResult(m, iface))) {
            accept('error',
                `The result of operator '${operator}' retains the hidden implementing type in a slot ` +
                `that cannot be exposed through this interface operand`,
                { node, code: ErrorCode.TC_VARIABLE_TYPE_MISMATCH });
        }
    }

    /** Lookup shape only; actual value permissions remain on the original receiver. */
    private receiverBase(type: TypeDescription): TypeDescription {
        let resolved = type;
        const seen = new Set<TypeDescription>();
        while (!seen.has(resolved)) {
            seen.add(resolved);
            const shape = this.typeUtils.resolveDeepIfReference(this.typeUtils.accessType(resolved));
            if (isNullableType(shape)) { resolved = shape.baseType; continue; }
            if (isGenericType(shape) && shape.constraint) { resolved = shape.constraint; continue; }
            return shape;
        }
        return resolved;
    }

    /** True when a receiver is known only through an interface (or a join of interfaces). */
    private isAbstractInterfaceReceiver(type: TypeDescription): boolean {
        const base = this.receiverBase(type);
        return isInterfaceType(base) || (isJoinType(base) && !!this.typeUtils.asInterfaceType(base));
    }

    /** The hidden implementing type has this contract but is not identical to it. */
    private hasUnavailableSelfResult(method: MethodType, iface: InterfaceTypeDescription): boolean {
        if (!this.typeUtils.containsMethodSelf(method.returnType, method)) return false;
        const hidden = this.typeFactory.createGenericType(`$hiddenSelf${this.nextHiddenSelf++}`, iface);
        const actual = this.typeUtils.specializeMethodSlot(method.returnType, hidden, method);
        const projected = this.typeUtils.specializeMethodSlot(method.returnType, iface, method);
        // Reuse ordinary slot invariance and callable variance. An incomplete
        // comparison cannot establish an available view of the hidden type.
        return !this.typeUtils.isConversionFreeAssignable(actual, projected).success;
    }

    /**
     * Adopted static methods cannot depend on the host class's instance type parameters,
     * including through the adoption's type arguments (3.1.18.4): a static method that
     * uses an implementation type parameter bound to one of them is rejected.
     */
    private checkAdoptedStaticTypeParameters(node: ast.ClassImplementationMethodDecl, implNode: AstNode | undefined, accept: ValidationAcceptor): void {
        if (!implNode || !ast.isImplementationType(implNode)) return;
        const implDecl = implNode.$container;
        const hostDecl = AstUtils.getContainerOfType(node, ast.isClassType)?.$container;
        if (!ast.isTypeDeclaration(implDecl) || !ast.isTypeDeclaration(hostDecl)) return;
        const hostParams = new Set((hostDecl.genericParameters ?? []).map(p => p.name));
        if (hostParams.size === 0) return;
        const namesIn = (root: AstNode | undefined): Set<string> => new Set(root
            ? AstUtils.streamAst(root).filter(ast.isReferenceType).map(r => r.field?.$refText ?? '').toArray()
            : []);
        // Implementation parameters whose argument mentions a host type parameter.
        const tainted = new Set<string>();
        (implDecl.genericParameters ?? []).forEach((param, i) => {
            const arg = node.type.genericArgs?.[i];
            if (arg && [...namesIn(arg)].some(name => hostParams.has(name))) tainted.add(param.name);
        });
        if (tainted.size === 0) return;
        for (const method of implNode.methods ?? []) {
            if (!method.isStatic) continue;
            const used = [...namesIn(method)].filter(name => tainted.has(name));
            if (used.length > 0) {
                accept('error',
                    `Adopted static method '${method.method.names[0]}' uses implementation type parameter '${used[0]}', ` +
                    `which this adoption binds to an instance type parameter of the host class; static methods cannot depend on them`,
                    { node, property: 'type', code: ErrorCode.TC_STATIC_METHOD_USES_CLASS_TEMPLATE });
            }
        }
    }
}
