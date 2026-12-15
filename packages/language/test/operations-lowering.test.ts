import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { operationsText } from '../src/operations/index.js';

/**
 * The shared tests of the lowering step: every program of the compiler's `tests/lower` folder,
 * lowered by the language server, gives the text of its `.ops` file, the text `typec-dev ops`
 * gives (with the type data when the first line is `// ops: types`). The folder is read in the
 * compiler's repository, beside this workspace, or from `TYPEC_LOWER`; without it the test is
 * skipped.
 */
const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const folder = process.env.TYPEC_LOWER ?? path.resolve(workspace, '..', 'typec', 'project', 'tests', 'lower');

/**
 * Programs whose text differs, each with its reason. A program that starts to match fails the
 * test until it leaves this list.
 */
const knownDifferences: Record<string, string> = {};

/**
 * Programs whose source is no valid Type-C, which the compiler's checker accepts today: they are
 * not compared, and the lowering reports their invalid form as unhandled.
 */
const invalidSource: Record<string, string> = {
    's07-let-tuple.tc': 'takes apart a tuple literal (tuple.misplaced-value), which the compiler is to refuse'
};

test.skipIf(!existsSync(folder))('every program of the shared lowering tests gives the text of its .ops file', async () => {
    const setup = setupLanguageServices();
    const differs: string[] = [];
    const matches: string[] = [];
    const programs = readdirSync(folder).filter(f => f.endsWith('.tc')).sort();
    for (const name of programs) {
        if (invalidSource[name]) continue;
        const file = path.join(folder, name);
        const source = readFileSync(file, 'utf8');
        const want = readFileSync(file.replace(/\.tc$/, '.ops'), 'utf8');
        await clearFileDocuments(setup.services.TypeC);
        const document = await setup.parse(source, { documentUri: URI.file(file).toString() });
        await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: false });
        const { text, lowered, faults } = operationsText(setup.services.TypeC, document, source.startsWith('// ops: types'));
        const same = text === want && lowered.unhandled === 0 && faults.length === 0;
        if (same && knownDifferences[name]) matches.push(name);
        if (!same && !knownDifferences[name]) {
            const got = text.split('\n'), expected = want.split('\n');
            let line = 0;
            while (line < got.length && got[line] === expected[line]) line++;
            differs.push(`${name}: line ${line + 1}: want '${expected[line] ?? ''}', got '${got[line] ?? ''}'` +
                [...lowered.reports, ...faults].map(r => `\n  ${r}`).join(''));
        }
    }
    expect(programs.length).toBeGreaterThan(0);
    expect(differs, differs.join('\n')).toEqual([]);
    expect(matches, 'these programs now match: remove them from knownDifferences').toEqual([]);
});
