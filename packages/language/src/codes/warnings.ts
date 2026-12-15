/**
 * (c) Copyright 2025 Soulaymen Chouri.
 * This software is licensed under the Apache License 2.0.
 * See the LICENSE.md file in the project root for details.
 */

/**
 * This file defines enums for the warnings that can be emitted by the TypeC language.
 */
export enum WarningCode {
    // Cast Expression Warnings (TCW010-TCW019)
    TC_CAST_UNNECESSARY_SAFE_CAST = 'TCW010',
    TC_CAST_UNNECESSARY_FORCE_CAST = 'TCW011',
    TC_CAST_DANGEROUS_FORCE_CAST = 'TCW012',
    TC_CAST_SAFE_CAST_ALWAYS_NULL = 'TCW013',
    TC_CAST_SAFE_CAST_ALWAYS_SUCCEEDS = 'TCW014',
    TC_CAST_SAFE_CAST_WITH_PRIMITIVE = 'TCW015',

    // Constant Condition Warnings (TCW020-TCW029)
    TC_CONSTANT_CONDITION = 'TCW021',   // the answer is known statically: an `is` already decided, or expr.constant-condition (2.9.8)

    // Null-handling and known-value warnings (TCW040-TCW044)
    TC_KNOWN_CONDITION = 'TCW040',          // expr.known-condition (2.9.8): a `let const` or never-reassigned local decides a condition
    TC_UNNECESSARY_COALESCE = 'TCW041',     // expr.unnecessary-coalesce (2.9.2): the left side of `??` cannot be null
    TC_UNNECESSARY_OPTIONAL_CALL = 'TCW042', // call.unnecessary-optional (2.9.15): `f?(…)` on a function value that cannot be null

    // Import Warnings (TCW030-TCW039)
    TC_UNUSED_IMPORT = 'TCW030',        // import.unused: an imported name, or every name of a `*` import, is never used

    // Reachability/Exhaustiveness Warnings (TCW050-TCW059)
    TC_UNREACHABLE_CODE = 'TCW050',         // flow.unreachable (3.5.3): a statement no path reaches
    TC_UNREACHABLE_ELSE = 'TCW051',
    TC_UNREACHABLE_DEFAULT = 'TCW052',      // match.unreachable-arm (2.11.6): earlier arms already cover every value an arm or catch-all matches
    TC_MATCH_STMT_NON_EXHAUSTIVE = 'TCW053', // match.statement-not-exhaustive (2.11.6): a match statement does not cover every value

    // Warnings the spec names; the number is the spec's.
    TC_FLOW_MARK = 'TCW05800',            // style.flow-mark (2.5): prefer a single star before a parameter name
    TC_ASSIGNMENT_CONDITION = 'TCW09809',   // expr.assignment-condition (2.9.24): a condition assigns a constant, a literal, null or a const global
    TC_UNUSED_VALUE = 'TCW09810',           // expr.unused-value (2.10.3): an expression statement computes a value only to discard it
    TC_IS_DECIDED = 'TCW09806',             // is.decided (2.9.17): a test against null that the operand's type answers: it is never null
    TC_VARIABLE_UNUSED = 'TCW04800',        // variable.unused (2.10.2): a local variable, a destructured name or a let-in binding is never read
    TC_INFINITE_LOOP = 'TCW30801',          // flow.infinite-loop (3.6): a loop whose condition is always true and that nothing leaves
    TC_INIT_NEVER_FINISHES = 'TCW33800',    // class.unconditional-recursion (3.1.17.2): every path through init creates a new instance of its class
    TC_UNCHECKED_ELEMENT = 'TCW34800',      // concurrency.unchecked-element (3.1.23): an element of the results of process.awaitAll is read where its status is not proven Ok
}
