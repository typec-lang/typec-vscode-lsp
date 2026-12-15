import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

/**
 * Normalized interface contracts (spec 3.1.16, 3.2): inherited overloads, merged
 * identical requirements, mut/purity/result conflicts, transitive alias groups with one
 * shared body, inheritance kinds and cycles, and order-independent recursive identity.
 * Every fixture is checked as an exact contract: each diagnostic is annotated with its
 * code and source range, and nothing else is reported.
 */
const fixtures = [
    'interfaces/correct/inherited-overloads.tc',
    'interfaces/correct/merged-requirements.tc',
    'interfaces/correct/recursive-results.tc',
    'interfaces/correct/inheritance-generic.tc',
    'interfaces/incorrect/requirement-conflicts.tc',
    'interfaces/incorrect/alias-groups.tc',
    'interfaces/incorrect/inheritance-kinds-cycles.tc',
    'interfaces/incorrect/interface-identity.tc',
];

describe('interface requirement contracts', () => {
    const setup = setupLanguageServices();
    for (const fixture of fixtures) {
        test(fixture, async () => {
            const text = readFileSync(path.join(__dirname, 'test-cases/tc-inline', fixture), 'utf-8');
            const document = await setup.parseAndValidate(text);
            await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
            const result = await runInlineTestOnSource(text, document, undefined, { exactDiagnostics: true });
            const failures = result.results.filter(r => !r.passed).map(r => r.message);
            expect(failures, fixture).toEqual([]);
        });
    }
});
