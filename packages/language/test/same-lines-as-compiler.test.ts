import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { annotationTarget } from './corpus-parity.js';

/**
 * Programs of the compiler's tests for rules the compiler has and the server checks the same
 * way: the lines where the server reports an error or a warning are the lines the compiler
 * reports them on. A file of `tests/checker` is read as the checker's harness reads it: every
 * `@Error` line has an error and every error is on an `@Error` line, every `@Warn` line has a
 * warning and no `@NoWarn` line has one. A file of `tests/e2e` is a valid program: it has no
 * error, and its warnings are on the lines listed here, the lines `typec --check` gives.
 * The compiler's repository is read beside this workspace (`../typec`) or from `TYPEC_ROOT`;
 * without it the test is skipped.
 */
const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const root = process.env.TYPEC_ROOT ?? path.resolve(workspace, '..', 'typec');
const tests = path.join(root, 'project', 'tests');

const checkerFiles = [
    'checker/await-all.tc',
    'checker/void-type-argument.tc',
    'checker/tuple-placement.tc',
    'checker/index-store-struct.tc',
    'checker/operator-call-forms.tc',
    'checker/operator-call-forms-types.tc',
    'checker/operator-method-const-escape.tc',
    'checker/array-copyfrom-const.tc',
    'checker/error-type-uses.tc',
    'checker/empty-array-among-results.tc',
    'checker/step-index-operator.tc',
    'checker/nullable-operand-once.tc',
    'checker/tuple-const.tc',
    'checker/cast-no-context.tc',
    'checker/await-all-types.tc',
    'checker/class-mutable-static.tc',
    'checker/global-namespace-const.tc',
    'checker/do-match-valueless.tc',
    'checker/fn-value-to-class.tc',
    'checker/function-value-overload-one-message.tc',
    'checker/narrowing-resets-on-assignment.tc',
    'checker/numeric-no-implicit.tc',
    'checker/opcon-conformance.tc',
    'checker/select-arms.tc',
    'checker/type-recursion.tc',
    'checker/unknown-type-namespace-path.tc',
    'checker/rest-params.tc',
    'checker/pattern-rules.tc',
    'checker/generic-error-argument-no-inbox.tc',
    'checker/syntax-error-records.tc',
    'checker/const-type-argument-slot.tc'
];

/** Valid programs, with the lines of the warnings the compiler gives them. */
const programs: Record<string, number[]> = {
    'e2e/await_all_crashed_slots.tc': [22, 29, 31, 33, 35, 37, 39, 41, 43, 45, 46, 48, 49, 54],
    'e2e/await_all_arrays.tc': [17],
    'e2e/await_all_empty.tc': [12],
    'e2e/await_all_no_object.tc': [19],
    'e2e/await_all_no_object_extern.tc': [19, 20],
    'e2e/field_value_calls.tc': [11],
    'e2e/index_store_struct_setter.tc': [],
    'e2e/generic_struct_unary_operators.tc': [],
    'e2e/operator_forms_struct_and_class.tc': [],
    'e2e/select_eval_order.tc': [5, 6, 11, 12, 15],
    'e2e/flow_effects_preserve_builtins.tc': [17],
    'e2e/destructure_underscore.tc': [],
    'e2e/match_payload_patterns.tc': [],
    'e2e/match_expr.tc': [],
    'e2e/truthy_encoded_bool.tc': [40],
    'e2e/assign-narrows.tc': [18],
    'e2e/nullable_scalar_reassign.tc': [9],
    'e2e/array_builtins.tc': [],
    'e2e/nullable_array_push.tc': [],
    'e2e/array_literal_elem_type.tc': [17],
    'e2e/global_destructure.tc': [],
    'e2e/variant_payload_store.tc': [7, 9, 11, 12, 16, 18, 20, 21],
    'e2e/rest_params.tc': [],
    'e2e/process_exit_never.tc': [],
    'e2e/foreach_coro.tc': [],
    'e2e/member_access_rules.tc': [],
    'e2e/variant_alias_contracts.tc': [18, 21, 24, 27, 30, 33],
    'e2e/enum_backing_generic_alias.tc': [24, 34],
    'e2e/interface_dispatch_exact_overload.tc': [],
    'e2e/impl_promised_method_call.tc': [],
    'e2e/coroutine_two_way.tc': [12, 20, 21, 34],
    'e2e/is_edge_cases.tc': [26, 27, 29, 31, 33],
    'e2e/type_pattern_arguments_paths.tc': [],
    'e2e/string_union_compose.tc': [20],
    'e2e/nullable_enum_bnt.tc': [35, 36, 44, 45, 62, 67],
    'e2e/type_pattern_alias_total.tc': []
};

type Kind = 'error' | 'noerror' | 'warn' | 'nowarn';

/** The annotations of a file, one per line at most, as the checker's harness reads them. */
function annotations(source: string): { kind: Kind; line: number }[] {
    const found: { kind: Kind; line: number }[] = [];
    source.split('\n').forEach((text, index) => {
        const match = /@(NoError|NoWarn|Error|Warn|Info)/.exec(text);
        if (!match) return;
        const kind: Kind = match[1] === 'NoError' ? 'noerror' : match[1] === 'NoWarn' ? 'nowarn' : match[1] === 'Error' ? 'error' : 'warn';
        found.push({ kind, line: annotationTarget(source, index + 1) });
    });
    return found;
}

const sorted = (lines: Iterable<number>) => [...new Set(lines)].sort((a, b) => a - b);

test.skipIf(!existsSync(tests))('the server reports on the lines the compiler reports on', async () => {
    const setup = setupLanguageServices();
    const problems: string[] = [];
    for (const name of [...checkerFiles, ...Object.keys(programs)]) {
        const file = path.join(tests, name);
        const source = readFileSync(file, 'utf8');
        await clearFileDocuments(setup.services.TypeC);
        const document = await setup.parse(source, { documentUri: URI.file(file).toString() });
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
        const diagnostics = document.diagnostics ?? [];
        const errors = sorted(diagnostics.filter(d => d.severity === 1).map(d => d.range.start.line + 1));
        const warnings = new Set(diagnostics.filter(d => d.severity === 2 || d.severity === 3).map(d => d.range.start.line + 1));
        if (name in programs) {
            const expected = programs[name];
            if (errors.length) problems.push(`${name}: errors on lines ${errors.join(', ')}`);
            const got = sorted(warnings);
            if (got.join() !== expected.join()) problems.push(`${name}: warnings on lines ${got.join(', ') || 'none'}, the compiler's on ${expected.join(', ') || 'none'}`);
            continue;
        }
        const notes = annotations(source);
        const errorLines = sorted(notes.filter(n => n.kind === 'error').map(n => n.line));
        const missing = errorLines.filter(line => !errors.includes(line));
        const extra = errors.filter(line => !errorLines.includes(line));
        if (missing.length) problems.push(`${name}: no error on @Error lines ${missing.join(', ')}`);
        if (extra.length) problems.push(`${name}: errors on lines no @Error claims: ${extra.join(', ')}`);
        const unwarned = sorted(notes.filter(n => n.kind === 'warn' && !warnings.has(n.line)).map(n => n.line));
        const warned = sorted(notes.filter(n => n.kind === 'nowarn' && warnings.has(n.line)).map(n => n.line));
        if (unwarned.length) problems.push(`${name}: no warning on @Warn lines ${unwarned.join(', ')}`);
        if (warned.length) problems.push(`${name}: a warning on @NoWarn lines ${warned.join(', ')}`);
    }
    expect(problems, problems.join('\n')).toEqual([]);
}, 600000);
