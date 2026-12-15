import { type AstNode, AstUtils, Cancellation, CstUtils, DefaultDocumentValidator, DocumentValidator, interruptAndCheck, LangiumDocument, ParseResult, ValidationOptions } from 'langium';
import type { LangiumServices } from 'langium/lsp';
import type { Diagnostic } from 'vscode-languageserver-types';
import { ErrorCode } from '../codes/errors.js';
import { WarningCode } from '../codes/warnings.js';
import * as ast from '../generated/ast.js';
import { EditorAnalysis } from '../operations/analysis/index.js';
import { isErrorType } from '../typing/type-c-types.js';
import type { TypeCLexingError } from '../parser/tc-lexer.js';
import { TypeCScopeProvider } from '../scope-system/tc-scope-provider.js';
import { isBareClassMemberLinkingError, isCodedLinkingError, isOverloadLinkingError } from '../scope-system/tc-scope-utils.js';
import type { TypeCServices } from '../type-c-module.js';

/**
 * Reports lexing, parsing and linking errors as Langium does, with eight refinements:
 * - every lexer error carries the code of the lexical rule it breaks (an unexpected
 *   character unless the lexer named another rule);
 * - every parser error, trailing tokens after the last declaration included, is
 *   `syntax.invalid-source` (A.17, B.5): the source does not match the grammar; at a `:=`
 *   the message says to use `=` (2.9.24.1);
 * - a bare name naming a member of an enclosing class (class.bare-member, 3.1.17) is
 *   reported under its own code;
 * - an unknown name in a type position is type.not-a-type, and an unknown guard
 *   parameter function.guard-unknown-parameter;
 * - an overload resolution failure (3.9) is reported under its rule's code on the call,
 *   or on the name of an overloaded function used as a value; one another check reports
 *   (an ambiguous literal, an argument's own error) is not reported again;
 * - a name imported from a path that names no module is not reported: the
 *   import's own module error (2.1.2, 2.1.3) is enough;
 * - a member an implementation body cannot reach is reported once, by the type
 *   provider, as impl.unknown-member (3.1.18);
 * - a message builder's target that is not a send is reported once, as
 *   builder.invalid-target (3.10.3).
 *
 * After the other checks, the analysis of permissions and sharing judges the document
 * (`operations/analysis`): only a document with no other error, as the compiler does.
 */
export class TypeCDocumentValidator extends DefaultDocumentValidator {
    private readonly scopeProvider: LangiumServices['references']['ScopeProvider'];
    private readonly services: LangiumServices;
    private readonly analysis: EditorAnalysis;

    constructor(services: LangiumServices) {
        super(services);
        this.services = services;
        this.scopeProvider = services.references.ScopeProvider;
        this.analysis = new EditorAnalysis(services as TypeCServices);
    }

    override async validateDocument(document: LangiumDocument, options: ValidationOptions = {}, cancelToken = Cancellation.CancellationToken.None): Promise<Diagnostic[]> {
        const diagnostics = [...await this.ownDiagnostics(document, options, cancelToken)];
        if (options.categories && !options.categories.includes('fast')) return diagnostics;
        await interruptAndCheck(cancelToken);
        diagnostics.push(...await this.analysis.diagnostics(document, diagnostics, other => this.ownDiagnostics(other, options, cancelToken)));
        return diagnostics;
    }

    /** The own diagnostics of each document version, by the categories asked, for one generation. */
    private readonly own = new WeakMap<LangiumDocument, { version: number; generation: number; categories: string; diagnostics: Promise<Diagnostic[]> }>();

    /**
     * The diagnostics of every check but the analysis of permissions and sharing. They are kept
     * for the document's version: the analysis of another document of the program reads them
     * (`EditorAnalysis`), and the document's own validation then does not check it twice.
     */
    private ownDiagnostics(document: LangiumDocument, options: ValidationOptions, cancelToken: Cancellation.CancellationToken): Promise<readonly Diagnostic[]> {
        const generation = this.analysis.currentGeneration;
        const categories = options.categories?.join(',') ?? '';
        const known = this.own.get(document);
        if (known && known.version === document.textDocument.version && known.generation === generation && known.categories === categories) return known.diagnostics;
        const diagnostics = super.validateDocument(document, options, cancelToken).then(found => withoutFollowOnMismatches(found, statementFinder(document)));
        const entry ={ version: document.textDocument.version, generation, categories, diagnostics };
        this.own.set(document, entry);
        diagnostics.catch(() => { if (this.own.get(document) === entry) this.own.delete(document); });
        return diagnostics;
    }

    protected override processLexingErrors(parseResult: ParseResult, diagnostics: Diagnostic[], options: ValidationOptions): void {
        const start = diagnostics.length;
        super.processLexingErrors(parseResult, diagnostics, options);
        // Langium reports the lexer errors first, in order, then the token builder's report.
        const lexerErrors: TypeCLexingError[] = parseResult.lexerErrors;
        lexerErrors.forEach((error, i) => {
            const diagnostic = diagnostics[start + i];
            if (diagnostic) {
                diagnostic.code = error.code ?? ErrorCode.TC_UNEXPECTED_CHARACTER;
            }
        });
    }

    protected override processParsingErrors(parseResult: ParseResult, diagnostics: Diagnostic[], options: ValidationOptions): void {
        const start = diagnostics.length;
        super.processParsingErrors(parseResult, diagnostics, options);
        // Langium reports one diagnostic per parser error, in order.
        diagnostics.slice(start).forEach((diagnostic, i) => {
            diagnostic.code ??= ErrorCode.TC_INVALID_SOURCE;
            if (parseResult.parserErrors[i]?.token.image === ':=') {
                // `:=` is no operator (2.9.24.1): the message names the form to use, as the compiler's does.
                diagnostic.message = "':=' is not valid syntax; use '=' with an assignable binding.";
                return;
            }
            // A token that starts no declaration is skipped and the declarations after it are read.
            diagnostic.message = diagnostic.message.replace(/^Expecting token of type 'EOF' but found/, 'Expecting a declaration or the end of the file but found');
        });
    }

    protected override processLinkingErrors(document: LangiumDocument, diagnostics: Diagnostic[], _options: ValidationOptions): void {
        for (const reference of document.references) {
            const linkingError = reference.error;
            if (linkingError) {
                if (this.isNameOfUnresolvedImport(linkingError.info.container)) continue;
                if (this.isImportedNameWithOwnError(linkingError.info.container)) continue;
                if (this.isNameWithOwnError(linkingError.info.container)) continue;
                if (isOverloadLinkingError(linkingError)) {
                    if (linkingError.code) {
                        diagnostics.push(this.toDiagnostic('error', linkingError.message, {
                            node: linkingError.target,
                            range: linkingError.overload === 'value' ? reference.$refNode?.range : undefined,
                            code: linkingError.code
                        }));
                    }
                    continue;
                }
                if (this.isImplementationMember(linkingError.info.container)) continue;
                if (this.isMemberOfErrorValue(linkingError.info.container)) continue;
                if (this.isMemberWithOwnError(linkingError.info.container)) continue;
                if (this.isBuilderTarget(linkingError.info.container)) continue;
                if (this.isRefusedTypeParameter(linkingError.info.container, linkingError.info.reference.$refText)) continue;
                diagnostics.push(this.toDiagnostic('error', linkingError.message, {
                    node: linkingError.info.container,
                    range: reference.$refNode?.range,
                    property: linkingError.info.property,
                    index: linkingError.info.index,
                    code: isBareClassMemberLinkingError(linkingError) || isCodedLinkingError(linkingError) ? linkingError.code : this.linkingCode(linkingError.info.container, linkingError.info.property),
                    data: {
                        code: DocumentValidator.LinkingError,
                        containerType: linkingError.info.container.$type,
                        property: linkingError.info.property,
                        refText: linkingError.info.reference.$refText
                    }
                }));
            }
        }
    }

    /**
     * A name in a type position that names no type is type.not-a-type (2.3); an unknown
     * parameter in a type guard is function.guard-unknown-parameter (2.5.6).
     */
    private linkingCode(container: AstNode, property: string): string | undefined {
        if (ast.isReferenceType(container) && property === 'field') return ErrorCode.TC_VARIABLE_USED_AS_TYPE;
        if (ast.isStructPrototypeDeclaration(container)) return ErrorCode.TC_VARIABLE_USED_AS_TYPE;
        if (ast.isTypeGuard(container) && property === 'param') return ErrorCode.TC_GUARD_UNKNOWN_PARAMETER;
        return undefined;
    }

    /** True for a member access whose receiver already failed to type: its error is reported there. */
    private isMemberOfErrorValue(container: AstNode): boolean {
        if (!ast.isMemberAccess(container) || !container.expr) return false;
        const typeProvider = (this.services as TypeCServices).typing?.TypeProvider;
        return !!typeProvider && isErrorType(typeProvider.getType(container.expr));
    }

    /**
     * True for a member access whose typing reports its own error (`Member 'x' not found`, a
     * member of a variant not narrowed): the same violation is not reported twice (Appendix A).
     */
    private isMemberWithOwnError(container: AstNode): boolean {
        if (!ast.isMemberAccess(container)) return false;
        const typeProvider = (this.services as TypeCServices).typing?.TypeProvider;
        if (!typeProvider || !isErrorType(typeProvider.getType(container))) return false;
        return typeProvider.getTypeDiagnostics(container).some(d => d.severity === 'error');
    }

    /**
     * A name of a type parameter that a declaration may not have (an interface method's or a
     * prototype's): the declaration's own error reports it, its uses are not reported again.
     */
    private isRefusedTypeParameter(container: AstNode, name: string): boolean {
        for (let node: AstNode | undefined = container; node; node = node.$container) {
            const generics = ast.isMethodHeader(node) || ast.isStructPrototypeDeclaration(node) ? node.genericParameters : undefined;
            if (generics?.some(g => g.name === name)) return true;
        }
        return false;
    }

    /** True for a message builder's target that is not a send: builder.invalid-target reports it (3.10.3). */
    private isBuilderTarget(container: AstNode): boolean {
        const typeProvider = (this.services as TypeCServices).typing?.TypeProvider;
        return !!typeProvider && typeProvider.isInvalidBuilderTarget(container);
    }

    /** True for a member access whose receiver is an implementation's view of its host. */
    private isImplementationMember(container: AstNode): boolean {
        if (!ast.isMemberAccess(container)) return false;
        const typeProvider = (this.services as TypeCServices).typing?.TypeProvider;
        return !!typeProvider && typeProvider.isImplementationReceiver(typeProvider.getType(container.expr));
    }

    /** True for an imported name whose import's path does not name a module it can bind from. */
    private isNameOfUnresolvedImport(container: AstNode): boolean {
        if (!ast.isSubModule(container) || !ast.isImport(container.$container)) return false;
        return this.scopeProvider instanceof TypeCScopeProvider
            && this.scopeProvider.findURIForImport(container.$container) === undefined;
    }

    /**
     * A name an import takes from a module that does not export it: the import check reports
     * it once, as a name the module does not have or keeps `local` (2.1.4).
     */
    private isImportedNameWithOwnError(container: AstNode): boolean {
        if (!ast.isSubModule(container) || !ast.isImport(container.$container) || !(this.scopeProvider instanceof TypeCScopeProvider)) return false;
        const uri = this.scopeProvider.findURIForImport(container.$container);
        return uri !== undefined && uri !== AstUtils.getDocument(container).uri.toString();
    }

    /** A bare name that names nothing: its typing reports it once, as the compiler does (`unknown identifier`). */
    private isNameWithOwnError(container: AstNode): boolean {
        if (!ast.isQualifiedReference(container)) return false;
        const typeProvider = (this.services as TypeCServices).typing?.TypeProvider;
        if (!typeProvider || !isErrorType(typeProvider.getType(container))) return false;
        return typeProvider.getTypeDiagnostics(container).some(d => d.severity === 'error');
    }
}

/** The codes of `type.mismatch`: a value does not fit the type its place expects. */
const MISMATCH_CODES = new Set<string>([
    ErrorCode.TC_VARIABLE_TYPE_MISMATCH, ErrorCode.TC_ASSIGNMENT_TYPE_MISMATCH, ErrorCode.TC_FUNCTION_CALL_ARG_TYPE_MISMATCH,
    ErrorCode.TC_COROUTINE_CALL_ARG_TYPE_MISMATCH, ErrorCode.TC_DEFAULT_PARAM_TYPE_MISMATCH, ErrorCode.TC_RETURN_TYPE_MISMATCH,
    ErrorCode.TC_YIELD_TYPE_MISMATCH, ErrorCode.TC_FUNCTION_RETURN_TYPE_MISMATCH, ErrorCode.TC_COROUTINE_YIELD_TYPE_MISMATCH,
    ErrorCode.TC_METHOD_RETURN_TYPE_MISMATCH, ErrorCode.TC_INDEX_SET_TYPE_MISMATCH, ErrorCode.TC_REVERSE_INDEX_SET_TYPE_MISMATCH,
    ErrorCode.TC_NULLISH_COALESCING_TYPE_MISMATCH, ErrorCode.TC_STRUCT_SPREAD_FIELD_TYPE_MISMATCH,
    ErrorCode.TC_VARIANT_CONSTRUCTOR_ARG_TYPE_MISMATCH, ErrorCode.TC_CHANNEL_CAPACITY_NOT_INTEGER,
    ErrorCode.TC_ARRAY_ELEMENT_TYPE_MISMATCH, ErrorCode.TC_SELECT_SEND_TYPE_MISMATCH
]);

/**
 * Errors about a type, a declaration form or a literal's fields: the value they belong to keeps
 * its type, so the compiler still judges whether it fits.
 */
const NOT_A_VALUE_ERROR = new Set<string>([
    ErrorCode.TC_GENERIC_CONSTRAINT_NOT_SATISFIED, ErrorCode.TC_TUPLE_MISPLACED_TYPE, ErrorCode.TC_MATCH_NON_EXHAUSTIVE,
    ErrorCode.TC_INVALID_SOURCE, ErrorCode.TC_DEFAULT_PARAM_REFERENCES_LOCAL, ErrorCode.TC_DESTRUCTURE_WRONG_KIND,
    ErrorCode.TC_STRUCT_LITERAL_UNKNOWN_FIELD, ErrorCode.TC_COROUTINE_NO_YIELD, ErrorCode.TC_OPERATOR_INVALID_SIGNATURE
]);

function within(inner: Diagnostic['range'], outer: Diagnostic['range']): boolean {
    const before = (a: Diagnostic['range']['start'], b: Diagnostic['range']['start']) => a.line < b.line || (a.line === b.line && a.character <= b.character);
    return before(outer.start, inner.start) && before(inner.end, outer.end);
}

/**
 * A mismatch of a value that holds another error only follows from that error and is not
 * reported (Appendix A): the compiler gives the failing part an error type, and a value of an
 * error type fits every place.
 */
function withoutFollowOnMismatches(diagnostics: Diagnostic[], statementOf: StatementOf): Diagnostic[] {
    const together: Together = (a, b) => a.range.start.line === b.range.start.line && nested(statementOf(a), statementOf(b));
    const causes = diagnostics.filter(d => d.severity === 1 && !MISMATCH_CODES.has(String(d.code)) && !NOT_A_VALUE_ERROR.has(String(d.code)));
    if (causes.length === 0) return diagnostics.filter(d => !repeatsAnother(d, diagnostics, together));
    const tuples = causes.filter(d => d.code === ErrorCode.TC_TUPLE_NOT_DESTRUCTURED);
    const secondaries = diagnostics.filter(d => d.severity === 1 && isSecondaryCheck(d));
    if (secondaries.length > 0) {
        const primaries = causes.filter(c => !isSecondaryCheck(c));
        diagnostics = diagnostics.filter(d => !secondaries.includes(d) || !primaries.some(p => together(p, d)
            && (within(p.range, d.range) || within(d.range, p.range))));
    }
    const refusedMembers = causes.filter(d => d.code === ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER || d.code === ErrorCode.TC_INTERFACE_SELF_CALL);
    diagnostics = diagnostics.filter(d => !followsFromTuple(d, tuples, together) && !isNameInsideError(d, diagnostics) && !followsFromRefusedMember(d, refusedMembers, together) && (d.severity !== 1 || !MISMATCH_CODES.has(String(d.code))
        || !causes.some(cause => within(cause.range, d.range))));
    // A repeat is judged against what is still reported: a diagnostic dropped above repeats nothing
    return diagnostics.filter(d => !repeatsAnother(d, diagnostics, together));
}

/** The statement (or declaration outside any block) a diagnostic starts in. */
type StatementOf = (d: Diagnostic) => AstNode | undefined;

/**
 * Two diagnostics on one line of one statement, one of them possibly in a block inside it (the
 * body of a `do`, a `when` or a builder). A rule that reads "on the same line" means this: two
 * statements written side by side on one line are judged apart, as the compiler judges them.
 */
type Together = (a: Diagnostic, b: Diagnostic) => boolean;

/** One statement is the other, or holds it. */
function nested(a: AstNode | undefined, b: AstNode | undefined): boolean {
    const holds = (outer: AstNode | undefined, inner: AstNode | undefined) => {
        for (let n = inner; n; n = n.$container) if (n === outer) return true;
        return false;
    };
    return holds(a, b) || holds(b, a);
}

function statementFinder(document: LangiumDocument): StatementOf {
    const known = new Map<Diagnostic, AstNode | undefined>();
    const root = document.parseResult.value.$cstNode;
    return d => {
        if (known.has(d)) return known.get(d);
        const leaf = root ? CstUtils.findLeafNodeAtOffset(root, document.textDocument.offsetAt(d.range.start)) : undefined;
        let node: AstNode | undefined = leaf?.astNode;
        while (node && node.$container && !ast.isBlockStatement(node.$container) && node.$container.$container) node = node.$container;
        known.set(d, node);
        return node;
    };
}

/**
 * A member a bound's alternatives do not share (2.9.13), or a Self-parameter method through a
 * hidden class (3.1.19), is reported at the member: that it is not found, or that an argument
 * does not fit it, follows from that error.
 */
function followsFromRefusedMember(d: Diagnostic, refused: Diagnostic[], together: Together): boolean {
    if (MISMATCH_CODES.has(String(d.code))) return refused.some(member => together(member, d));
    return d.code === ErrorCode.TC_MEMBER_NOT_FOUND && refused.some(member => member.code === ErrorCode.TC_CALL_NO_OVERLOAD_FOR_MEMBER
        && (within(member.range, d.range) || within(d.range, member.range)));
}

/**
 * Checks on a value or a type that another error already makes an error (Appendix A): an index
 * that is not uint, a literal that does not fit, an enum's backing type, a lambda parameter with
 * no type, a variable typed through its own initializer.
 */
const SECONDARY_CHECKS = new Set<string>([ErrorCode.TC_INDEX_NOT_UINT, ErrorCode.TC_LITERAL_OUT_OF_RANGE,
    ErrorCode.TC_ENUM_INVALID_BACKING_TYPE, ErrorCode.TC_FUNCTION_UNTYPED_PARAMETER]);

function isSecondaryCheck(d: Diagnostic): boolean {
    return SECONDARY_CHECKS.has(String(d.code))
        || (d.code === ErrorCode.TC_EXPR_NO_COMMON_TYPE && d.message.startsWith('Circular type reference'));
}

/**
 * Pairs of checks that report one mistake twice at one place (Appendix A: the same violation is
 * not reported twice): the first is dropped where the second is reported over it. A pair applies
 * only to two diagnostics of one statement whose ranges lie one inside the other: two checks of
 * one node, or of a node and the part that makes it wrong. Each pair says why the first only
 * restates the second.
 */
const REPEATS: ReadonlyArray<readonly [string, readonly string[]]> = [
    // a second `main` is a duplicate overload of `main` by its definition
    [ErrorCode.TC_DUPLICATE_FUNCTION_OVERLOAD, [ErrorCode.TC_DUPLICATE_MAIN_FUNCTION]],
    // `C.init(...)` names an instance member through its type: the direct call of `init` is that mistake
    [ErrorCode.TC_MEMBER_INSTANCE_THROUGH_TYPE, [ErrorCode.TC_CLASS_DIRECT_INIT_CALL]],
    // a bare member in a field initializer is the use of `this` there
    [ErrorCode.TC_CLASS_BARE_MEMBER, [ErrorCode.TC_FIELD_INITIALIZER_THIS]],
    // an untyped `[]` that is called, or that leaves a type argument open, has no type because of that use
    [ErrorCode.TC_LITERAL_UNTYPED_EMPTY_ARRAY, [ErrorCode.TC_NOT_CALLABLE, ErrorCode.TC_GENERIC_CANNOT_INFER]],
    // `new x()` with a variable `x`: that `x` is no class is that it is a variable
    [ErrorCode.TC_NEW_EXPRESSION_REQUIRES_CLASS, [ErrorCode.TC_VARIABLE_USED_AS_TYPE]],
    // `f()!` on a `void` result: there is no value to be nullable or not
    [ErrorCode.TC_DENULL_ON_NON_NULLABLE, [ErrorCode.TC_VOID_IS_NOT_A_VALUE]],
    // an empty `select` has no value because it has no arm
    [ErrorCode.TC_VOID_IS_NOT_A_VALUE, [ErrorCode.TC_SELECT_EMPTY]],
    // a call through an operator the bound does not give: the callee's nullability is not judged
    [ErrorCode.TC_NULLABLE_CALLEE, [ErrorCode.TC_GENERIC_MISSING_OPERATOR_CONSTRAINT]],
    // a member reached through an implementation's name: the name is the error (3.1.18)
    [ErrorCode.TC_MEMBER_NOT_FOUND, [ErrorCode.TC_IMPL_NOT_A_TYPE]],
    // a destructuring of the wrong kind is why the initializer does not fit
    [ErrorCode.TC_DESTRUCTURE_WRONG_KIND, [ErrorCode.TC_VARIABLE_TYPE_MISMATCH]],
    // a call that fails for another reason reports that, not an argument's ambiguity (Appendix A)
    [ErrorCode.TC_CALL_AMBIGUOUS, [ErrorCode.TC_CALL_NO_MATCHING_OVERLOAD]],
    // an override of a field the joined struct does not have cannot conflict with that field's type
    [ErrorCode.TC_JOIN_STRUCT_FIELD_TYPE_CONFLICT, [ErrorCode.TC_STRUCT_OVERRIDE_UNKNOWN_FIELD]],
    // a negative literal index is out of `uint`'s range because it is no `uint`
    [ErrorCode.TC_LITERAL_OUT_OF_RANGE, [ErrorCode.TC_INDEX_NOT_UINT]],
    // a name assigned before its declaration is no target yet
    [ErrorCode.TC_INVALID_ASSIGNMENT_TARGET, [ErrorCode.TC_VARIABLE_USED_BEFORE_DECLARATION]],
    // a literal's unknown field is why it does not fit its declared type
    [ErrorCode.TC_STRUCT_LITERAL_UNKNOWN_FIELD, [ErrorCode.TC_VARIABLE_TYPE_MISMATCH]],
    // an import that is itself refused is not also unused
    [WarningCode.TC_UNUSED_IMPORT, [ErrorCode.TC_IMPORT_LOCAL_NAME]]
];

/**
 * Pairs that need no nested ranges, only one line of one statement. A message builder shown to
 * keep an outside reference (3.10.3) is refused for that: that its code could not be proved safe
 * follows from it.
 */
const SAME_LINE_REPEATS: ReadonlyArray<readonly [string, string]> = [
    [ErrorCode.TC_BUILDER_UNPROVED_SAFETY, ErrorCode.TC_BUILDER_OUTSIDE_REFERENCE],
    // An ambiguous reverse index has no meaning: which index operator it calls is not judged (2.9.14)
    [ErrorCode.TC_NUMERIC_OP_REQUIRES_NUMERIC, ErrorCode.TC_INDEX_AMBIGUOUS_REVERSE],
    // A member reached through an implementation's name: the name is the error (3.1.18)
    [ErrorCode.TC_MEMBER_NOT_FOUND, ErrorCode.TC_IMPL_NOT_A_TYPE],
    // A `when` on a value that is not a shared handle: its body is not judged (3.10.4)
    [ErrorCode.TC_WHEN_BODY_MAY_WAIT, ErrorCode.TC_WHEN_NOT_A_HANDLE]
];

/** A variable's written type in error (missing type arguments, no such type): its value is not judged against it. */
const TYPE_IN_ERROR = new Set<string>([ErrorCode.TC_GENERIC_ARG_COUNT_MISMATCH, ErrorCode.TC_VARIABLE_USED_AS_TYPE]);

function repeatsAnother(d: Diagnostic, diagnostics: Diagnostic[], together: Together): boolean {
    const code = String(d.code);
    if (code === ErrorCode.TC_VARIABLE_TYPE_MISMATCH) {
        return diagnostics.some(o => o.severity === 1 && TYPE_IN_ERROR.has(String(o.code)) && together(o, d));
    }
    if (SAME_LINE_REPEATS.some(([follower, over]) => follower === code && diagnostics.some(o => o.code === over && together(o, d)))) return true;
    const over = REPEATS.find(([follower]) => follower === code)?.[1];
    return !!over && diagnostics.some(o => o !== d && o.severity === 1 && over.includes(String(o.code))
        && together(o, d) && (within(o.range, d.range) || within(d.range, o.range)));
}

/** A name that names no type, inside a pattern that cannot match its subject: the pattern's error reports it (2.11). */
function isNameInsideError(d: Diagnostic, diagnostics: Diagnostic[]): boolean {
    return d.code === ErrorCode.TC_VARIABLE_USED_AS_TYPE && diagnostics.some(other => other !== d && other.severity === 1
        && other.code === ErrorCode.TC_PATTERN_TYPE_MISMATCH && within(d.range, other.range));
}

/**
 * A tuple used as one value is an error type once reported (2.5.7): what is built on it, a
 * member, an index, a cast, a test, is not reported again.
 */
function followsFromTuple(d: Diagnostic, tuples: Diagnostic[], together: Together): boolean {
    if (d.code === ErrorCode.TC_TUPLE_NOT_DESTRUCTURED) return false;
    const onTheTuple = TUPLE_USES.has(String(d.code));
    return tuples.some(tuple => within(tuple.range, d.range) || (onTheTuple && together(tuple, d)));
}

/** Checks of a use of a value (optional member, cast, type test) that a misplaced tuple already fails. */
const TUPLE_USES = new Set<string>([ErrorCode.TC_NON_NULLABLE_ACCESSED_WITH_OPTIONAL_CHAINING, ErrorCode.TC_CAST_INVALID_REGULAR_CAST,
    WarningCode.TC_CONSTANT_CONDITION]);
