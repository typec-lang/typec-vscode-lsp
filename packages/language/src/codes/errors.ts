/**
 * (c) Copyright 2025 Soulaymen Chouri.
 * This software is licensed under the Apache License 2.0.
 * See the LICENSE.md file in the project root for details.
 */

/**
 * Error codes for the TypeC language compiler.
 * 
 * Format: Meaningful enum name → User-facing code (TCE###)
 * This allows us to:
 * 1. Use descriptive names in code for maintainability
 * 2. Show short codes to users (TCE001, TCE002, etc.)
 * 3. Create a comprehensive error glossary/documentation
 */
export enum ErrorCode {
    TC_FRESHNESS = 'TCE30020', // mutability.freshness
    // Variable Declaration Errors (TCE001-TCE009)
    TC_VARIABLE_USED_BEFORE_DECLARATION = 'TCE001',
    TC_VARIABLE_MISSING_INITIALIZER = 'TCE080',
    TC_VARIABLE_TYPE_MISMATCH = 'TCE006',
    TC_VARIABLE_INTERFACE_IMPLEMENTATION_ERROR = 'TCE007',
    TC_CLASS_ATTRIBUTE_MISSING_TYPE_OR_INITIALIZER = 'TCE210',

    // Join Type Errors (TCE002-TCE005)
    TC_JOIN_TYPE_INVALID_MEMBER = 'TCE002',     // type.bad-join (3.1.26): a join member that is not a struct or an interface
    TC_JOIN_TYPE_MIXING_KINDS = 'TCE003',       // type.bad-join (3.1.26): a join of a struct and an interface
    TC_JOIN_STRUCT_FIELD_TYPE_CONFLICT = 'TCE004', // struct.duplicate-join-field (3.1.11): both sides of a struct join have a field of one name, without `@` on the right
    TC_JOIN_INTERFACE_METHOD_SIGNATURE_CONFLICT = 'TCE005', // type.mismatch (3.1.16, 3.1.26): combined requirements share a signature but differ in result, mutability or purity

    // Interface/Struct Inheritance Errors (TCE008-TCE009)
    TC_INTERFACE_INHERITANCE_METHOD_CONFLICT = 'TCE008', // type.mismatch (3.1.16, 3.1.26): inherited requirements share a signature but differ in result, mutability or purity
    TC_STRUCT_INHERITANCE_FIELD_CONFLICT = 'TCE009',
    TC_INTERFACE_INVALID_SUPERTYPE = 'TCE081',
    TC_INTERFACE_CIRCULAR_INHERITANCE = 'TCE082',
    TC_INTERFACE_METHOD_RESERVED_NAME = 'TCE130',

    // Binary Expression Errors (TCE010-TCE019)
    TC_BINARY_OP_INCOMPATIBLE_TYPES = 'TCE010', // expr.bad-operand (2.9.3): the left operand's operator methods do not take the operands
    TC_ASSIGNMENT_TYPE_MISMATCH = 'TCE011',
    TC_CONCATENATION_ERROR = 'TCE012',          // expr.bad-concatenation (2.9.6): a string joined with a value that has no text form
    TC_NUMERIC_OP_REQUIRES_NUMERIC = 'TCE013',  // expr.bad-operand (2.9.3): an operator is given an operand of a kind it does not take
    TC_THROW_REQUIRES_STRING = 'TCE013',        // `throw` takes a string message
    TC_COMPARISON_INCOMPATIBLE_TYPES = 'TCE014', // expr.incompatible-comparison (2.9.3, 2.9.4): unrelated types or two different enums compared
    TC_INVALID_OBJ_UPDATE_LHS = 'TCE015',
    TC_BUILTIN_METHOD_AS_VALUE = 'TCE016',      // `s.length` without the call
    TC_MEMBER_NOT_FOUND = 'TCE016',             // no such member on the receiver

    // Function Call Errors (TCE020-TCE029)
    TC_FUNCTION_CALL_ARG_COUNT_MISMATCH = 'TCE020',
    TC_FUNCTION_CALL_ARG_TYPE_MISMATCH = 'TCE021',
    TC_COROUTINE_CALL_ARG_COUNT_MISMATCH = 'TCE022',
    TC_COROUTINE_CALL_ARG_TYPE_MISMATCH = 'TCE023',
    TC_FUNCTION_GENERIC_ARG_COUNT_MISMATCH = 'TCE024',
    TC_DEFAULT_PARAM_BEFORE_REQUIRED = 'TCE025',
    TC_DEFAULT_PARAM_TYPE_MISMATCH = 'TCE026',
    TC_DEFAULT_PARAM_REFERENCES_LOCAL = 'TCE027',
    TC_NOT_CALLABLE = 'TCE028',                  // call.not-callable (2.9.15): a value that is not a function, a coroutine instance or a value with `()` is called
    TC_INTERFACE_DEFAULT_PARAM = 'TCE029',

    // Return/Yield Statement Errors (TCE030-TCE039)
    TC_RETURN_TYPE_MISMATCH = 'TCE031',
    TC_RETURN_MISSING_VALUE = 'TCE032',
    TC_YIELD_OUTSIDE_COROUTINE = 'TCE033',
    TC_YIELD_IN_FUNCTION = 'TCE034',
    TC_YIELD_TYPE_MISMATCH = 'TCE035',
    TC_YIELD_MISSING_VALUE = 'TCE036',

    // Function Declaration Errors (TCE040-TCE049)
    TC_FUNCTION_RETURN_TYPE_INFERENCE_FAILED = 'TCE040', // function.no-common-result-type (2.5.1, 3.4.4): the returned or yielded values have no common type
    TC_FUNCTION_RETURN_TYPE_MISMATCH = 'TCE041',
    TC_COROUTINE_YIELD_TYPE_INFERENCE_FAILED = 'TCE042', // function.no-common-result-type (2.5.1, 3.4.4): the returned or yielded values have no common type
    TC_COROUTINE_YIELD_TYPE_MISMATCH = 'TCE043',
    TC_METHOD_RETURN_TYPE_INFERENCE_FAILED = 'TCE044', // function.no-common-result-type (2.5.1, 3.4.4): the returned or yielded values have no common type
    TC_METHOD_RETURN_TYPE_MISMATCH = 'TCE045',

    // Index Set Errors (TCE050-TCE059)
    TC_INDEX_SET_TYPE_MISMATCH = 'TCE050',
    TC_REVERSE_INDEX_SET_TYPE_MISMATCH = 'TCE051',

    // Function Overload Errors (TCE060-TCE069)
    TC_DUPLICATE_FUNCTION_OVERLOAD = 'TCE060',
    TC_DUPLICATE_CLASS_METHOD_OVERLOAD = 'TCE061',
    TC_DUPLICATE_CLASS_MEMBER = 'TCE061',        // class.duplicate-member (3.1.17): field/field or field/method name clash
    TC_DUPLICATE_INTERFACE_METHOD_OVERLOAD = 'TCE062',
    TC_GENERIC_FUNCTION_CANNOT_OVERLOAD = 'TCE063',
    TC_GENERIC_CLASS_METHOD_CANNOT_OVERLOAD = 'TCE064',
    TC_GENERIC_INTERFACE_METHOD_CANNOT_OVERLOAD = 'TCE065',
    TC_DUPLICATE_IMPLEMENTATION_METHOD_OVERLOAD = 'TCE066',
    TC_GENERIC_IMPLEMENTATION_METHOD_CANNOT_OVERLOAD = 'TCE067',
    TC_OVERRIDE_WITHOUT_IMPL_METHOD = 'TCE068',
    TC_OVERRIDE_SIGNATURE_MISMATCH = 'TCE069',

    // Member Access Errors (TCE070-TCE079)
    TC_NULLABLE_ACCESSED_WITHOUT_OPTIONAL_CHAINING = 'TCE070',
    TC_NON_NULLABLE_ACCESSED_WITH_OPTIONAL_CHAINING = 'TCE071',
    TC_DENULL_ON_NON_NULLABLE = 'TCE072',
    TC_OPTIONAL_CHAINING_BASIC_TYPE_REQUIRES_NULLISH_COALESCING = 'TCE073',
    TC_NULLISH_COALESCING_TYPE_MISMATCH = 'TCE074',
    TC_GENERIC_SHADOWED_TYPE_NAME = 'TCE075',   // generic.shadowed-type-name (2.6.1): a type parameter hides an enclosing type parameter, a visible type name or the name of its own type declaration
    TC_IMPL_METHOD_GENERIC = 'TCE076',          // an impl method cannot be generic

    // Duplicate Declaration Errors (TCE083-TCE089)
    TC_DUPLICATE_FUNCTION_PARAMETER = 'TCE083',
    TC_DUPLICATE_VARIABLE_DECLARATION = 'TCE084',
    TC_DUPLICATE_STRUCT_FIELD = 'TCE085',
    TC_DUPLICATE_STRUCT_CONSTRUCTION_FIELD = 'TCE086',
    TC_STRUCT_SPREAD_FIELD_TYPE_MISMATCH = 'TCE087',
    TC_DUPLICATE_TYPE_DECLARATION = 'TCE088',
    TC_DUPLICATE_VARIANT_CONSTRUCTOR = 'TCE089',

    // Control Flow Errors (TCE090-TCE099)
    TC_BREAK_OUTSIDE_LOOP = 'TCE090',
    TC_CONTINUE_OUTSIDE_LOOP = 'TCE091',
    TC_RETURN_OUTSIDE_VALID_CONTEXT = 'TCE092',
    TC_RETURN_TUPLE_IN_DO_EXPRESSION = 'TCE093',
    TC_TUPLE_MISPLACED_TYPE = 'TCE499', // tuple.misplaced-type: tuples are transient function results
    TC_TUPLE_NESTED = 'TCE500',         // tuple.nested: a tuple result cannot contain another tuple
    TC_TUPLE_ARITY = 'TCE510',          // tuple.arity (2.5.7): a tuple destructuring does not have one name per element
    TC_TUPLE_MISPLACED_VALUE = 'TCE501', // tuple.misplaced-value: a tuple value outside a function's tail position
    TC_BUILDER_MESSAGE_MISMATCH = 'TCE503', // type.mismatch (2.9.29): a builder's message does not fit the channel's message type
    TC_WHEN_NOT_A_HANDLE = 'TCE505',     // shared.not-a-handle (3.10.4): a `when` target is not a shared handle
    TC_WHEN_INVALID_CAPTURE = 'TCE506',  // shared.invalid-capture (3.10.4): a `when` body captures a prohibited kind
    TC_WHEN_INVALID_RESULT = 'TCE507',   // shared.invalid-result (3.10.4): a `when` expression returns a prohibited kind
    TC_WHEN_BODY_MAY_WAIT = 'TCE508',    // shared.body-may-wait (3.10.4): an owner body may wait for another process
    TC_SHARED_PAYLOAD_ESCAPE = 'TCE509', // shared.payload-escape (3.10.4): an owner's payload reaches another process
    TC_SELECT_MISSING_DEFAULT = 'TCE511', // select.missing-default (2.9.27): a select expression without a default arm
    TC_SELECT_DEFAULT_POSITION = 'TCE512', // select.default-position (2.9.27): a default arm that is not the last arm
    TC_SELECT_DUPLICATE_DEFAULT = 'TCE513', // select.duplicate-default (2.9.27): a second default arm
    TC_SELECT_EMPTY = 'TCE514',          // select.empty (2.9.27): a select with no arm
    TC_MAIN_INVALID_PARAMETERS = 'TCE515', // main.invalid-parameters (2.5.11): main takes no parameters or one string[]
    TC_REST_DEFAULT = 'TCE516',          // function.rest-default (2.5.2.1): a default value with a rest group
    TC_REST_SHAPE = 'TCE517',            // function.rest-shape (2.5.2.1): an empty rest group or a second one
    TC_STRUCT_EMPTY = 'TCE518',          // struct.empty (3.1.11): a struct type with no field
    TC_ENUM_EMPTY = 'TCE519',            // enum.empty (3.1.12): an enum with no case
    TC_VARIANT_EMPTY = 'TCE520',         // variant.empty (3.1.15): a variant with no constructor
    TC_LITERAL_EMPTY_STRUCT = 'TCE521',  // literal.empty-struct (2.9.11): `{}` as a value
    TC_OPERATOR_NOT_OVERLOADABLE = 'TCE522', // operator.not-overloadable (2.9.13): a built-in operator declared as a method or constraint
    TC_VARIANT_DUPLICATE_FIELD = 'TCE523', // variant.duplicate-field (3.1.15): a repeated payload name, or a payload default
    TC_LITERAL_UNTYPED_EMPTY_ARRAY = 'TCE524', // literal.untyped-empty-array (2.9.10): `[]` with no element type from context
    TC_PATTERN_BAD_REST = 'TCE525',      // pattern.bad-rest (2.9.24): a rest that is repeated, not last, or binds a non-name
    TC_PATTERN_ALTERNATIVE_BINDINGS = 'TCE526', // pattern.alternative-bindings (2.9.24): alternatives bind different names or types
    TC_STRUCT_OVERRIDE_UNKNOWN_FIELD = 'TCE527', // struct.override-unknown-field (3.1.11): `@f` with no field `f` on the left of a join
    TC_FOREACH_NOT_ITERABLE = 'TCE530',  // foreach.not-iterable (2.10.7): a foreach source without the iteration contract, or nullable
    TC_FOREACH_ZERO_STEP = 'TCE531',     // foreach.zero-step (2.10.7.2): a range step that is the literal zero
    TC_FOR_INVALID_INITIALIZER = 'TCE532', // for.invalid-initializer (2.10.6): a for initializer that is neither a local declaration nor an expression
    TC_LITERAL_MISSING_FIELD = 'TCE533', // literal.missing-field (2.9.11): a struct literal against a target type leaves out one of its fields
    TC_LITERAL_UNNAMED_FIELD = 'TCE534', // literal.unnamed-field (2.9.11): a struct literal item that is neither `name: value` nor a bare name
    TC_IF_MISSING_ELSE = 'TCE535',       // expr.if-missing-else (2.9.20): an if expression without a final else
    TC_STRUCT_OVERRIDE_NOT_SUBTYPE = 'TCE528', // struct.override-not-subtype (3.1.11): `@f: T` where T is not a subtype of f's type
    TC_SPAWN_METHOD = 'TCE540',          // process.spawn-method (2.9.26): `spawn` takes a method call
    TC_SHARED_WRITE = 'TCE541',          // sharing.shared-write (3.10.1, 3.10.2): a write through data another process may read
    TC_INBOX_INVALID_USE = 'TCE543',     // inbox.invalid-use (3.10.5): an inbox receive end copied, captured, stored, sent or used after transfer
    TC_INBOX_LIVE_RECEIVER = 'TCE544',   // inbox.live-receiver (3.10.5): another process may receive before the claimed receiver ends
    TC_UNCHECKED_RESULT = 'TCE545',      // concurrency.unchecked-result (3.10.3): a result used where its Ok status is not proven
    TC_CHANNEL_ELEMENT_TYPE = 'TCE502',  // type.mismatch (3.1.24): a message type that is void, never or an inbox receive end
    TC_CONDITION_IS_A_VALUE = 'TCE094',          // a number/enum used as a condition

    // New Expression Errors (TCE100-TCE109)
    TC_NEW_EXPRESSION_REQUIRES_CLASS = 'TCE100',
    TC_NEW_EXPRESSION_BAD_ARGS = 'TCE101',
    TC_NEW_EXPRESSION_REQUIRES_GENERIC_ARGS = 'TCE102',
    TC_IMPL_ARG_COUNT_MISMATCH = 'TCE103',      // impl.binding-count (3.1.18.3): `impl X(a, b)` binds a different number of fields than the impl declares
    TC_IMPL_ARG_TYPE_MISMATCH = 'TCE104', // type.mismatch (3.1.18.3): a bound host field does not have the requirement's type
    TC_IMPL_INTERFACE_METHOD_NOT_SATISFIED = 'TCE105', // impl.unsatisfied-requirement (3.1.18): a class adopts an impl and does not satisfy an interface the impl requires
    TC_IMPL_NOT_IMPL = 'TCE106',
    TC_IMPL_REQUIREMENT_NOT_INTERFACE = 'TCE107', // impl.requirement-not-interface (3.1.18): an impl names a requirement that is not an interface

    // Literal Type Errors (TCE110-TCE119)
    TC_LITERAL_SUFFIX_MISMATCH = 'TCE110',
    TC_LITERAL_TYPE_MISMATCH = 'TCE111',
    TC_MALFORMED_NUMERIC_LITERAL = 'TCE112',    // literal.bad-suffix (2.9.9.1): `42u32`, `42abc`, `1.5f32`
    TC_LITERAL_BAD_SEPARATOR = 'TCE113',        // literal.bad-separator (2.9.9.1): `1_`, `1__0`, `0x_FF`, `1_u`
    TC_LITERAL_BAD_DIGIT = 'TCE114',            // literal.bad-digit (2.9.9.1): `0xZZ`, `0b102`, `0o9`, `0x`
    TC_LITERAL_OUT_OF_RANGE = 'TCE115',         // literal.out-of-range (2.9.9.2): `let b: byte = 300`
    TC_LITERAL_AMBIGUOUS = 'TCE116',            // literal.ambiguous (2.9.9.1): `h(1)` with h(int) and h(uint)
    TC_LITERAL_UNTERMINATED_STRING = 'TCE117',  // literal.unterminated-string (2.9.9.4): a line break inside "…"
    TC_LITERAL_UNKNOWN_ESCAPE = 'TCE118',       // literal.unknown-escape (2.9.9.4): `\q`, `\x41` in a string
    TC_LITERAL_BAD_UNICODE_ESCAPE = 'TCE119',   // literal.bad-unicode-escape (2.9.9.4): `\u{110000}`, `\u{D800}`

    // Expression Type Errors (TCE120-TCE129)
    TC_EXPRESSION_TYPE_ERROR = 'TCE120',

    // Variant Constructor Errors (TCE130-TCE139)
    TC_VARIANT_CONSTRUCTOR_ARG_COUNT_MISMATCH = 'TCE131',
    TC_VARIANT_CONSTRUCTOR_ARG_TYPE_MISMATCH = 'TCE132',
    TC_VARIANT_CONSTRUCTOR_GENERIC_ARG_COUNT_MISMATCH = 'TCE133',
    TC_VARIANT_CONSTRUCTOR_GENERIC_ARG_TYPE_MISMATCH = 'TCE134',
    TC_VARIANT_CONSTRUCTOR_NOT_CALLED = 'TCE135', // call.uncalled-constructor (2.9.15): a variant constructor with fields is not called

    // Generic Reference Type Errors (TCE140-TCE149)
    TC_GENERIC_ARG_COUNT_MISMATCH = 'TCE140',
    TC_NON_GENERIC_TYPE_WITH_ARGS = 'TCE141',
    TC_VARIABLE_USED_AS_TYPE = 'TCE142',         // type.not-a-type (2.3): a name in a type position names no type
    TC_GENERIC_CONSTRAINT_NOT_SATISFIED = 'TCE143',
    TC_TYPE_ALIAS_CYCLE = 'TCE144',              // type.alias-cycle (2.3.3): a definition comes back to its own name
    TC_TYPE_LOWERCASE_NAME = 'TCE145',           // type.lowercase-name (2.3.1): a class or interface name starts lowercase

    // Array/Spread Errors (TCE150-TCE159)
    TC_ARRAY_SPREAD_REQUIRES_ARRAY = 'TCE150',
    TC_INDEX_ACCESS_MULTIPLE_INDICES_ON_BASIC = 'TCE151',
    TC_SPREAD_CONST_NON_FLAT_FIELD = 'TCE152',   // mutability.const-escape (2.9.10, 2.9.11): a spread copies read-only elements or fields into a literal whose type is not const
    TC_STRUCT_LITERAL_UNKNOWN_FIELD = 'TCE153', // literal.unknown-field: a field the target struct type does not have
    TC_INDEX_NOT_UINT = 'TCE154',                // index.not-uint (2.9.14.1): a built-in index is not a uint
    TC_INDEX_IMMUTABLE_STRING = 'TCE155',        // index.immutable-string (2.9.14.2): a string is written through an index
    TC_INDEX_AMBIGUOUS_REVERSE = 'TCE156',       // index.ambiguous-reverse (2.9.14.1): a reverse index has an unparenthesised binary operator at its top level

    // Cast Expression Errors (TCE160-TCE169)
    TC_CAST_INVALID_REGULAR_CAST = 'TCE160',
    TC_CAST_INVALID_TARGET_TYPE = 'TCE161',

    // Nullable Type Errors (TCE170-TCE179)
    TC_NULLABLE_PRIMITIVE_TYPE = 'TCE170',       // double-nullable T??
    TC_NULLABLE_BNT_IN_FFI = 'TCE174',           // BNT in FFI param/return
    TC_NULLABLE_BNT_CLOSURE_CAPTURE = 'TCE176',  // closure capturing BNT local
    TC_NULLABLE_BNT_UNNARROWED_OP = 'TCE177',    // operator on unnarrowed BNT
    TC_NULLABLE_BNT_GLOBAL = 'TCE178',           // BNT global variable
    TC_NULLABLE_BNT_CONDITION = 'TCE179',        // nullable basic used as a condition

    // Instance Check Errors (TCE180-TCE189)
    TC_INSTANCE_CHECK_INVALID_RHS_TYPE = 'TCE180',

    // Lvalue Validation Errors (TCE190-TCE199)
    TC_INVALID_ASSIGNMENT_TARGET = 'TCE190',
    TC_ASSIGNMENT_TO_CONST = 'TCE191',
    TC_ASSIGNMENT_TO_IMMUTABLE = 'TCE192',
    TC_PARAMETER_MUTABILITY_MISMATCH = 'TCE193',
    TC_OVERLOAD_DIFFERS_ONLY_IN_MUTABILITY = 'TCE194', // function.ambiguous-overload (2.5.4): overloads that differ only in whether a parameter is `mut`
    TC_ASSIGNMENT_FROM_CONST_TO_MUTABLE = 'TCE195',
    TC_STATIC_CONST_NOT_FIRST_BLOCK = 'TCE196',  // assign.const (3.1.17): a static attribute assigned outside the first static block of its class

    // Reserved (TCE197-TCE199): never reported; kept so no other rule takes these codes
    TC_REBIND_NON_CONST = 'TCE197',
    TC_REBIND_NON_FLAT = 'TCE198',
    TC_REBIND_IMMUTABLE_TARGET = 'TCE199',

    // Local Member Access Errors (TCE200-TCE209)
    TC_LOCAL_ATTRIBUTE_ACCESS_OUTSIDE_CLASS = 'TCE200', // class.local-member (3.1.17): a local field reached from outside its class
    TC_LOCAL_METHOD_ACCESS_OUTSIDE_CLASS = 'TCE201',    // class.local-member (3.1.17): a local method, or a local init through new, reached from outside its class
    
    // Static Member Generic Errors (TCE220-TCE229)
    TC_STATIC_ATTRIBUTE_USES_CLASS_TEMPLATE = 'TCE220',
    TC_STATIC_METHOD_USES_CLASS_TEMPLATE = 'TCE221',
    TC_STATIC_CONTEXT_INSTANCE_MEMBER_ACCESS = 'TCE222',
    TC_STATIC_BLOCK_INSTANCE_MEMBER_ACCESS = 'TCE223',

    // Entry Point Errors (TCE230-TCE239)
    TC_DUPLICATE_MAIN_FUNCTION = 'TCE230',

    // Operator Constraint Errors (TCE240-TCE249)
    TC_OPERATOR_CONSTRAINT_NOT_SATISFIED = 'TCE240',

    // Self Type Errors (TCE250-TCE259)
    TC_SELF_TYPE_OUTSIDE_CONTEXT = 'TCE250',
    // expr.this-outside (2.8): `this` outside a method of a class, an implementation or a prototype
    TC_THIS_OUTSIDE_CLASS = 'TCE09062',

    // Concurrency Errors (TCE270-TCE289)
    TC_SPAWN_CANNOT_SPAWN_COROUTINE = 'TCE271', // process.invalid-entry (3.1.23): a coroutine, extern or tuple-result spawn entry
    TC_SPAWN_CLOSURE_CAPTURES_MUT = 'TCE272',
    TC_NOT_TRANSFERABLE = 'TCE273',
    TC_CHANNEL_CAPACITY_NOT_INTEGER = 'TCE274',  // type.mismatch (3.1.24, 3.10.5): a channel or inbox capacity that is not a uint
    TC_SELECT_RECV_REQUIRES_CHANNEL = 'TCE275',
    TC_SELECT_SEND_REQUIRES_CHANNEL = 'TCE276',
    TC_MEMBER_NOT_FOUND_ON_PROCESS = 'TCE277',
    TC_MEMBER_NOT_FOUND_ON_CHANNEL = 'TCE278',
    TC_SPAWN_ARG_NOT_TRANSFERABLE = 'TCE279',
    TC_SPAWN_FN_HAS_MUT_PARAM = 'TCE280',
    TC_COROUTINE_TARGET_NOT_CFN = 'TCE281',

    // Exhaustiveness Errors (TCE290-TCE299)
    TC_MATCH_NON_EXHAUSTIVE = 'TCE290',
    TC_MATCH_UNREACHABLE_DEFAULT = 'TCE291',
    TC_MISSING_RETURN = 'TCE292',
    TC_DO_EXPR_MISSING_RETURN = 'TCE293',
    TC_ATTRIBUTE_NOT_INITIALIZED = 'TCE294',
    TC_CFN_FALL_OFF_END = 'TCE295',
    TC_FUNCTION_NEVER_RETURNS = 'TCE296',        // function.never-returns (2.5.8): a never function returns or can fall through
    TC_COROUTINE_NO_YIELD = 'TCE297',            // coroutine.no-yield (2.5.10): a coroutine function's body has no yield
    TC_DO_JUMP_OUT = 'TCE298',                   // do.jump-out (2.9.22): a break or continue inside a do expression targets a loop outside it

    // FFI Errors (TCE300-TCE309)
    TC_FFI_PARAM_NON_PRIMITIVE = 'TCE300',
    TC_FFI_RETURN_NON_PRIMITIVE = 'TCE301',

    // Reserved (TCE302): never reported; kept so no other rule takes this code
    TC_REBIND_GLOBAL_VARIABLE = 'TCE302',

    // Stringify Errors (TCE303-TCE304)
    TC_STRING_INVALID_ARG = 'TCE303',
    TC_SERIALIZE_NOT_IMPLEMENTED = 'TCE304',

    // Global Variable Errors (TCE305)
    TC_GLOBAL_VARIABLE_NOT_CONST = 'TCE305',

    // Closure/Upvalue Errors (TCE306)
    TC_UPVALUE_ASSIGNMENT = 'TCE306',

    // Class supertype constraint (TCE307) — Bug D companion to
    // TC_INTERFACE_INVALID_SUPERTYPE / TCE281 (coroutine target). Type-C
    // class supertypes must be interfaces, not classes — class-from-class
    // inheritance is not implemented; a class supertype is silently dead
    // unless the type-checker rejects it here.
    TC_CLASS_INVALID_SUPERTYPE = 'TCE307',
    // class.anonymous (3.1.17): a class appears outside the complete definition of a named type.
    TC_CLASS_ANONYMOUS = 'TCE308',

    // Import / module-dependency Errors (TCE330-TCE339)
    // A `source` file imported a package declared only under `testDependencies`.
    // Test dependencies are not shipped to consumers, so this would break them.
    TC_TEST_DEPENDENCY_IN_SOURCE = 'TCE330',

    // An import explicitly named a folder's `index` default module (e.g.
    // `from moon.semver.index import ...`). `index.tc` is resolved implicitly by
    // importing the folder itself (`from moon.semver import ...`), so naming it
    // is redundant and reintroduces the very stutter the convention removes.
    TC_REDUNDANT_INDEX_IMPORT = 'TCE331',

    // The same final bound name is imported twice in one module (e.g.
    // `from f32ops import tag` + `from f64ops import tag`). The second binding
    // would silently shadow the first and mis-dispatch; imported names must be
    // unique per module — alias one of them with `as` to disambiguate.
    TC_DUPLICATE_IMPORT = 'TCE332',

    // An imported name the module does not export (`from std.io import printlnn`).
    TC_UNRESOLVED_IMPORT_NAME = 'TCE333',

    // `void` has no inhabitants: a void expression may only be a statement, called for its
    // effect — never an operand, a cast source, a struct field value or a bound name.
    TC_VOID_IS_NOT_A_VALUE = 'TCE334',

    // import.local-name: the imported name exists in the module but is declared `local`.
    TC_IMPORT_LOCAL_NAME = 'TCE335',

    // import.shadowed: a top-level declaration has the name an import binds; reported on both.
    TC_IMPORT_SHADOWED = 'TCE336',

    // import.self: a module imports from itself, whichever path names it.
    TC_IMPORT_SELF = 'TCE337',

    // namespace.not-a-value (2.2.4, 2.7): a namespace or extern declaration may only stand before a `.`.
    TC_NAMESPACE_NOT_A_VALUE = 'TCE338',

    // Scope and declaration order errors (TCE370-TCE379)
    // decl.duplicate-name (2.2.3, 2.3.1, 2.5.9, 3.8): two declarations of different kinds share a name in one scope, or a parameter and a local of the function's outermost block do.
    TC_DUPLICATE_NAME_IN_SCOPE = 'TCE370',
    // decl.used-before-declaration (2.5.9, 2.9, 3.8): a local variable or nested function is read before its declaration, or a variable in its own initializer.
    TC_USED_BEFORE_DECLARATION = 'TCE371',
    // class.instantiated-static (3.1.17): a generic class static member is qualified with class type arguments (`Box<int>.count`).
    TC_CLASS_INSTANTIATED_STATIC = 'TCE372',
    // class.bare-member (3.1.17): a bare name names a member of an enclosing class; members are reached through `this.member` or `Class.member`.
    TC_CLASS_BARE_MEMBER = 'TCE373',

    // Grammar-ambiguity guards (TCE340-TCE349)
    // A bare `{` directly after `=>` in an expression-form match/select arm.
    // The grammar parses it as an anonymous STRUCT LITERAL, never a block —
    // almost always a statement-form arm written with a stray `=>`. Flagged
    // here with a fix-it message instead of failing later in type inference.
    TC_BARE_STRUCT_ARM_BODY = 'TCE340',

    // Declaration contract errors (TCE350-TCE359)
    // operator.invalid-signature (2.9.13): an operator method's arity, parameter or result type breaks the operator's header rule.
    TC_OPERATOR_INVALID_SIGNATURE = 'TCE350',
    // prototype.method-shadows-field (2.8.2): a prototype method has the name of a field of its struct.
    TC_PROTOTYPE_METHOD_SHADOWS_FIELD = 'TCE351',
    // enum.duplicate-case (3.1.13): an enum repeats a case name.
    TC_ENUM_DUPLICATE_CASE = 'TCE352',
    // enum.decreasing-value (3.1.13): a case's written value is not higher than the case before it.
    TC_ENUM_DECREASING_VALUE = 'TCE353',
    // enum.value-out-of-range (3.1.13): a written or computed case value does not fit the backing type.
    TC_ENUM_VALUE_OUT_OF_RANGE = 'TCE354',
    // enum.invalid-backing-type (3.1.13): the type after `enum as` is not `int`, `uint` or `byte`, or an alias of one of them.
    TC_ENUM_INVALID_BACKING_TYPE = 'TCE32005',
    // opaque.anonymous (3.1.15): `opaque` is not the complete definition of a named type.
    TC_OPAQUE_ANONYMOUS = 'TCE355',
    // member.read-only (2.9.13): a read-only built-in property (array `length`, coroutine `alive`) is assigned.
    TC_MEMBER_READ_ONLY = 'TCE356',
    // Condition and null-handling errors (TCE360-TCE369)
    TC_MIXED_COALESCE = 'TCE360',                // expr.mixed-coalesce (2.9.2.1): `??` mixed with `&&`/`||` without parentheses
    TC_NULLABLE_CALLEE = 'TCE361',               // call.nullable-callee (2.9.15): a nullable function value called with `()`
    // Implementation limits (Appendix C)
    TC_NESTING_TOO_DEEP = 'TCE364',              // syntax.nesting-depth: a declaration nests deeper than 3,000 levels; it is dropped and parsing continues
    TC_STRUCT_FIELD_LIMIT = 'TCE31007',          // struct.field-limit: a struct type, struct join or struct literal has more than 255 fields
    TC_GENERIC_PARAMETER_LIMIT = 'TCE06011',     // generic.parameter-limit: a declaration has more than 16 type parameters

    // Type structure errors (TCE390-TCE399)
    TC_TYPE_INFINITE = 'TCE390',                 // type.infinite (2.3.3): a type holds itself flat, with no nullable, array or class in between
    // Operand typing errors (TCE380-TCE389)
    TC_MIXED_NUMERIC_OPERANDS = 'TCE380',        // expr.mixed-numeric-operands (2.9.3): an operator's numeric operands have different types
    TC_BITWISE_FLOAT = 'TCE381',                 // expr.bitwise-float (2.9.3): a bitwise operator has a floating-point operand
    TC_UNSIGNED_NEGATION = 'TCE382',             // expr.unsigned-negation (2.9.3): unary `-` on a `uint` or a `byte`

    // Lexical errors (TCE400-TCE409)
    TC_INVALID_UTF8 = 'TCE400',                  // lex.invalid-utf8 (B.1): a source file read from disk is not valid UTF-8
    TC_SPLIT_OPERATOR = 'TCE401',                // syntax.split-operator (B.3, B.5): a multi-character operator spelled with whitespace or a comment inside it
    TC_UNEXPECTED_CHARACTER = 'TCE402',          // lex.unexpected-character (B.1, B.2): a source character cannot begin a token
    TC_UNTERMINATED_COMMENT = 'TCE403',          // lex.unterminated-comment (B.1): a block comment has no closing `*/`

    // Module resolution errors (TCE410-TCE419)
    TC_IMPORT_UNKNOWN_MODULE = 'TCE410',         // import.unknown-module (2.1.2): no lookup place finds an import path
    TC_IMPORT_AMBIGUOUS_PATH = 'TCE411',         // import.ambiguous-path (2.1.2): an import path names different modules at two lookup places
    TC_IMPORT_AMBIGUOUS_MODULE = 'TCE412',       // import.ambiguous-module (2.1.1): a folder holds both `<name>.tc` and `<name>/index.tc`; reported on both files
    TC_IMPORT_UNDECLARED_DEPENDENCY = 'TCE413',  // import.undeclared-dependency (2.1.3): an import names a package present in the dependencies folder but not declared in module.json
    TC_MODULE_RESERVED_STD = 'TCE414',           // module.reserved-std (2.1.2): a module or folder named `std` directly in the source root

    // Syntax errors (TCE420-TCE429)
    TC_SEMICOLON = 'TCE420',                     // syntax.semicolon (B.4): a semicolon outside a for header
    TC_INVALID_SOURCE = 'TCE421',                // syntax.invalid-source (A.17, B.5; 2.10.1, 2.10.4, 2.10.9, B.2, B.4): every parser error, including trailing tokens; a statement-start form used as an expression statement, a reserved word used as a name, `_` used as a value, or a `throw` operand on a later line

    // Overload resolution errors (TCE450-TCE459)
    TC_CALL_AMBIGUOUS = 'TCE450',                // call.ambiguous (2.5.4, 3.9): several overloads accept a call equally well, or an overloaded function used as a value matches none or several overloads of its expected type
    TC_CALL_NO_MATCHING_OVERLOAD = 'TCE451',     // call.no-matching-overload (3.9): overloads take this many arguments, but none accepts their types
    TC_CALL_NO_OVERLOAD_FOR_MEMBER = 'TCE452',   // call.no-overload-for-member (2.6.5, 3.9): no overload or operator fits a type argument of a generic instance, or an alternative of a union bound
    TC_OVERLOAD_AMBIGUOUS_WITH_DEFAULTS = 'TCE453', // function.ambiguous-overload (2.5.4): defaults make two overloads accept the same arguments
    TC_OVERLOAD_DIFFERS_ONLY_IN_CONST = 'TCE05004', // function.ambiguous-overload (2.5.4, 3.1.29): overloads that differ only in a `const` at the top of a parameter's type
    TC_COROUTINE_DIRECT_CALL = 'TCE454',         // coroutine.direct-call (2.5.10, 2.9.25): a coroutine function is called instead of an instance made with `coro`
    TC_NEW_MISSING_TYPE = 'TCE455',              // new.missing-type (2.9.16): `new` does not name the class it creates
    TC_GUARD_UNKNOWN_PARAMETER = 'TCE456',       // function.guard-unknown-parameter (2.5.6): a type guard names no parameter of its function
    TC_GUARD_NOT_NARROWING = 'TCE05027',         // function.guard-not-narrowing (2.5.6): a type guard's type is not assignable to its parameter's type

    // Prototype declaration errors (TCE560-TCE569)
    TC_PROTOTYPE_NOT_A_STRUCT = 'TCE560',        // prototype.not-a-struct (2.8): a prototype names a type that is not a struct
    TC_PROTOTYPE_DUPLICATE = 'TCE561',           // prototype.duplicate (2.8): a second prototype for one struct type name
    TC_PROTOTYPE_GENERIC = 'TCE562',             // prototype.generic (2.8): a prototype declares type parameters
    TC_PROTOTYPE_DUPLICATE_METHOD = 'TCE563',    // prototype.duplicate-method (2.8): a prototype repeats a method signature
    TC_PROTOTYPE_STATIC_METHOD = 'TCE564',       // prototype.static-method (2.8): a prototype method is static
    TC_PROTOTYPE_OVERRIDE = 'TCE565',            // prototype.override (2.8): a prototype method is marked override
    TC_REST_CONTEXT = 'TCE566',                  // function.rest-context (2.5.2.1): a rest group outside a named regular function or ordinary method, or a rest declaration used as a value
    TC_REST_OVERLOAD = 'TCE567',                 // function.rest-overload (2.5.2.1): a rest declaration shares its name with another declaration of its scope
    TC_CLASS_BAD_INIT = 'TCE568',                // class.bad-init (3.1.17): an init that is static, has its own type parameters, or returns a value
    TC_CLASS_DIRECT_INIT_CALL = 'TCE569',        // class.direct-init-call (3.1.17): init called by name instead of through new
    TC_MAIN_INVALID_RESULT_TYPE = 'TCE570',      // main.invalid-result-type (2.5.11): main's result is not int, uint or void
    TC_VARIABLE_MIXED_CONST = 'TCE571',          // variable.mixed-const (2.10.2): a declaration of several names marks some const and some not
    TC_ARRAY_ELEMENT_TYPE_MISMATCH = 'TCE572',   // type.mismatch (3.3.5): an element of a fresh array literal does not fit the expected element type
    TC_SELECT_SEND_TYPE_MISMATCH = 'TCE573',     // type.mismatch (2.9.27): a select send value does not fit the endpoint's message type

    // Implementation and Self errors (TCE460-TCE469)
    TC_IMPL_CONST_BINDING = 'TCE460',            // impl.const-binding (3.1.18.2, 3.1.18.3): a writable requirement bound to a read-only host field, or a static requirement that is not const
    TC_IMPL_STORAGE_KIND = 'TCE461',             // impl.storage-kind (3.1.18.3): an attribute requirement and its bound host field differ in static or instance storage
    TC_IMPL_UNKNOWN_MEMBER = 'TCE462',           // impl.unknown-member (3.1.18): an implementation body reaches a host member outside its declared requirements and provided methods
    TC_IMPL_NOT_A_TYPE = 'TCE463',               // impl.not-a-type (3.1.18.3, 3.1.18.4): an implementation used as a value type, or its name used as a qualifier outside its own bodies
    TC_IMPL_INIT = 'TCE464',                     // impl.init (3.1.18.4): an implementation declares init
    TC_INTERFACE_SELF_CALL = 'TCE465',           // interface.self-call (3.1.19): a method whose parameters contain Self is called while the receiver's concrete class is hidden behind an interface
    TC_MEMBER_STATIC_THROUGH_VALUE = 'TCE466',   // member.static-through-value (3.1.18.3): a static requirement or static method of an implementation reached through `this` or a Self value
    TC_MEMBER_INSTANCE_THROUGH_TYPE = 'TCE467',  // member.instance-through-type (3.1.18.3): an instance requirement or instance method reached through the implementation-name qualifier

    // Inference and generic errors (TCE470-TCE479)
    TC_GENERIC_CANNOT_INFER = 'TCE470',          // generic.cannot-infer (2.5.5, 3.4.3): a call's arguments and context determine no unique type argument, or their candidates have no common type
    TC_EXPR_NO_COMMON_TYPE = 'TCE471',           // expr.no-common-type (2.9.20, 3.4.4): the branches of an if, match or select expression, or a do expression's returns, have no common type
    TC_LITERAL_NO_COMMON_ELEMENT_TYPE = 'TCE472', // literal.no-common-element-type (2.9.10, 3.4.4): an array literal's elements have no common type
    TC_GENERIC_UNUSED_PARAMETER = 'TCE473',      // generic.unused-parameter (2.3.4, 2.6.1): a type parameter no parameter type or result type of its function uses, or one its type declaration's definition does not use
    TC_GENERIC_DUPLICATE_PARAMETER = 'TCE474',   // generic.duplicate-parameter (2.6.1): two type parameters of one list share a name
    TC_GENERIC_BOUND_CYCLE = 'TCE475',           // generic.bound-cycle (2.6.2): type parameters' bounds name each other in a cycle and never name a type
    TC_GENERIC_MISSING_OPERATOR_CONSTRAINT = 'TCE477', // generic.missing-operator-constraint (2.6.4): an operator on a type parameter value that no operator constraint declares and its bound does not provide
    TC_GENERIC_ARGUMENT_COUNT = 'TCE476',        // generic.argument-count (2.5.5): an explicit type-argument list of a function or method call does not give one type per type parameter

    // Const flow errors (TCE480-TCE489)
    TC_CONST_ARGUMENT = 'TCE480',                // mutability.const-argument (3.7): a reference that may be const data or has a const type is passed to a `mut` parameter of a possible target (the signature when the targets are not known)
    TC_CONST_WRITE = 'TCE481',                   // mutability.const-write (3.7): a write, an array writer or a mutating method call through a reference that may be read-only, or a parameter without `mut` (and what is read through it) passed to a `mut` parameter

    // Explicit qualifier and partial-result diagnostics. Existing values stay stable.
    TC_CONST_BASIC = 'TCE490',                   // type.const-basic: a written qualifier on a copied-value type
    TC_REDUNDANT_CONST = 'TCE491',               // type.redundant-const: a written qualifier on an already qualified type
    TC_CONST_IN_TEST = 'TCE492',                 // type.const-in-test: a qualifier in a runtime shape test
    TC_INCOMPLETE_RESULT_TYPE = 'TCE493',         // function.incomplete-result-type: a bodyless const-only result
    TC_ARBITRARY_UNION = 'TCE494',               // type.arbitrary-union: arbitrary alternatives outside a generic bound
    TC_FUNCTION_UNTYPED_PARAMETER = 'TCE495',    // function.untyped-parameter: no written or context-provided parameter type
    TC_FFI_MISSING_RESULT_TYPE = 'TCE496',       // extern.missing-result-type: a native signature must state its result
    TC_FFI_DEFAULT_VALUE = 'TCE497',             // extern.default-value: native signatures do not admit default arguments
    TC_GENERIC_EXPANDING_INSTANTIATION = 'TCE498', // generic.expanding-instantiation: an infinite family of function instances

    // Global initialization order, recursive results and instance field initialization; the number is the spec's.
    TC_RECURSIVE_RESULT_TYPE = 'TCE05017',       // function.recursive-result-type (2.5.1): a function that calls itself, through functions whose results are inferred, does not declare its result type
    TC_GLOBAL_INITIALIZER_CYCLE = 'TCE04002',    // global.initializer-cycle (2.4.2): a global's initializer reads itself, directly or through other globals
    TC_GLOBAL_USED_BEFORE_DECLARATION = 'TCE04004', // global.used-before-declaration (2.4.2): an initializer reads a global of its module declared further down
    TC_DESTRUCTURE_MISPLACED_SPREAD = 'TCE04007', // destructure.misplaced-spread (2.10.2): a spread in a destructuring is not last, or appears twice
    TC_DESTRUCTURE_WRONG_KIND = 'TCE04008',      // destructure.wrong-kind (2.10.2): a destructuring takes apart a value of the wrong kind, or a nullable one
    TC_TUPLE_NOT_DESTRUCTURED = 'TCE05020',      // tuple.not-destructured (2.5.7): a tuple result is used as one value instead of being taken apart at once
    TC_REST_SPREAD = 'TCE05036',                 // function.rest-spread (2.5.2.1): a call spreads an array into its arguments
    TC_PATTERN_CONSTRUCTOR_ARITY = 'TCE11002',   // pattern.constructor-arity (2.11.5): a constructor pattern with parentheses does not give one pattern per parameter
    TC_PATTERN_TYPE_MISMATCH = 'TCE11003',       // pattern.type-mismatch (2.11): a pattern cannot match a value of the type at its position
    TC_PATTERN_DUPLICATE_BINDING = 'TCE11004',   // pattern.duplicate-binding (2.11.2): one pattern binds a name twice
    TC_PATTERN_DUPLICATE_FIELD = 'TCE11006',     // pattern.duplicate-field (2.11.4): a struct pattern names a field twice
    TC_FIELD_READ_BEFORE_ASSIGNED = 'TCE33002',  // class.used-before-assigned (3.1.17.1): a field is read, or a method of the instance called, before every field is assigned
    TC_THIS_ESCAPES_BEFORE_INITIALIZED = 'TCE33003', // class.escape-before-initialized (3.1.17.1): `this` is passed, stored, aliased or captured before every field is assigned
    TC_FIELD_INITIALIZER_THIS = 'TCE33004',      // class.this-in-initializer (3.1.17.1): a field's declaration initializer uses `this` or another instance field
    TC_MUTABLE_STATIC = 'TCE33011',              // class.mutable-static (3.1.17): a static field that is neither const nor a shared handle
    TC_STATIC_USED_BEFORE_INITIALIZED = 'TCE33012', // class.static-used-before-initialized (3.1.17): static initialization reads an attribute before it has its value
    TC_UNINITIALIZED_STATIC = 'TCE33013',        // class.uninitialized-static (3.1.17): a static field has no value on a path of the static initialization

    TC_METHOD_DECLARED_CFN = 'TCE05040',         // class.coroutine-method (3.1.17): a method is declared with `cfn`; methods use `fn`
    TC_NULLABLE_VOID = 'TCE03009',               // type.nullable-void (3.1.8): `void?` is written
    TC_CHANNEL_NOT_LIGHTWEIGHT = 'TCE34022',     // channel.not-lightweight (3.10.3): a value that is not lightweight is passed to send, trySend or a select send
    TC_BUILDER_INELIGIBLE_CAPTURE = 'TCE34023',  // builder.ineligible-capture (3.10.3): a message builder captures an outer value that is not lightweight
    TC_BUILDER_UNPROVED_SAFETY = 'TCE34024',     // builder.unproved-safety (3.10.3): a call or operation a message builder reaches cannot be followed
    TC_BUILDER_OUTSIDE_REFERENCE = 'TCE34025',   // builder.outside-reference (3.10.3): a message builder's result is shown to keep a reference outside the message
    TC_BUILDER_INVALID_TARGET = 'TCE34026',      // builder.invalid-target (3.10.3): the target of a message builder is not the `send` of a channel or sender
}
