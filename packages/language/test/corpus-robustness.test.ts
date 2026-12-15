import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { URI } from 'langium';
import { expect, test } from 'vitest';
import { clearFileDocuments, setupLanguageServices } from './test-utils.js';
import { collectFixtures, corpusDir } from './corpus-parity.js';
import { decodeUtf8Strict, sourceDecodeFailures } from '../src/workspace/tc-source-encoding.js';

/** How an exception inside linking or validation reaches the user: as a diagnostic that carries it. */
const INTERNAL_ERROR = /An error occurred (during validation|while resolving reference)|Maximum call stack size exceeded|Cyclic reference resolution detected/;
/** A file of the corpus is a few hundred lines: one that takes this long does not finish for a user. */
const FILE_BUDGET_MS = 180000;

const root = corpusDir();

/**
 * Every file of the compiler's checker corpus, alone, through parsing, linking and validation:
 * none makes the language server throw, report an exception as a diagnostic, or run past its
 * budget. The corpus lives in the compiler's repository; without it the test is skipped.
 */
test.skipIf(!existsSync(root))('no file of the compiler corpus crashes or stalls the language server', async () => {
    const setup = setupLanguageServices();
    const failures: string[] = [];
    let slowest = { file: '', ms: 0 };
    const files = collectFixtures(root);
    for (const file of files) {
        const name = path.relative(root, file);
        const bytes = readFileSync(file);
        const uri = URI.file(file);
        const text = sourceDecodeFailures(setup.services.shared).record(uri, decodeUtf8Strict(bytes), bytes);
        const started = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await clearFileDocuments(setup.services.TypeC);
            const run = (async () => {
                const document = await setup.parse(text, { documentUri: uri.toString() });
                await setup.services.shared.workspace.DocumentBuilder.build([document], { validation: true });
                return document;
            })();
            const stalled = new Promise<'stalled'>(resolve => { timer = setTimeout(() => resolve('stalled'), FILE_BUDGET_MS); });
            const document = await Promise.race([run, stalled]);
            if (document === 'stalled') {
                failures.push(`${name}: not finished after ${FILE_BUDGET_MS} ms`);
                break;
            }
            const internal = (document.diagnostics ?? []).find(d => INTERNAL_ERROR.test(d.message));
            if (internal) failures.push(`${name}:${internal.range.start.line + 1}: ${internal.message.split('\n')[0]}`);
        } catch (error) {
            failures.push(`${name}: threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
        } finally {
            clearTimeout(timer);
        }
        const ms = Date.now() - started;
        if (ms > slowest.ms) slowest = { file: name, ms };
        if (ms > FILE_BUDGET_MS) failures.push(`${name}: took ${ms} ms`);
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    console.log(`corpus: ${root}\nfiles: ${files.length}\nslowest: ${slowest.file} (${slowest.ms} ms)`);
    expect(files.length).toBeGreaterThan(0);
    expect(failures, failures.join('\n')).toEqual([]);
}, 1800000);
