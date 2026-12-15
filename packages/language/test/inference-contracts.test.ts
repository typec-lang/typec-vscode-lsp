import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { setupLanguageServices, runInlineTestOnSource } from './test-utils.js';

/**
 * Common types and generic inference (spec 3.4.3, 3.4.4), with the generic contracts they
 * rely on (2.3.4, 2.6.1, 2.6.2, 2.9.18.2, 3.1.8): ordered struct prefixes, invariant
 * arrays, safe common function types, nonempty common contracts, literal adaptation,
 * all-argument evidence before result context, rechecked arguments, bounds at every use,
 * unused type parameters, bare generic names in casts, per-instance casts and `void?`
 * instances. Each combination is written in both branch or argument orders. Every
 * fixture is an exact contract: each diagnostic is annotated with its code and range,
 * and nothing else is reported.
 */
const fixtures = [
    'inference/correct/common-types.tc',
    'inference/correct/generic-inference.tc',
    'inference/correct/generic-contracts.tc',
    'inference/incorrect/common-types.tc',
    'inference/incorrect/generic-inference.tc',
    'inference/incorrect/generic-contracts.tc',
];

describe('inference contracts', () => {
    const setup = setupLanguageServices();
    for (const fixture of fixtures) {
        test(fixture, async () => {
            const text = readFileSync(path.join(__dirname, 'test-cases/tc-inline', fixture), 'utf-8');
            const document = await setup.parseAndValidate(text);
            await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
            const result = await runInlineTestOnSource(text, document, setup.typeProvider, { exactDiagnostics: true, checkTypes: true });
            const failures = result.results.filter(r => !r.passed).map(r => r.message);
            expect(failures, fixture).toEqual([]);
        });
    }
});
