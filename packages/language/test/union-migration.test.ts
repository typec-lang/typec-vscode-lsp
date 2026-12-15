import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { setupLanguageServices } from './test-utils.js';

const language = setupLanguageServices();
const cases: {id:string; previousTest:string; source:string; expectedCode:string}[] = JSON.parse(
    readFileSync(new URL('./test-cases/union-context-migrations.json', import.meta.url), 'utf8'));

test.each(cases)('$id preserves the rejected source from $previousTest', async scenario => {
    const doc = await language.parseAndValidate(scenario.source);
    await language.services.shared.workspace.DocumentBuilder.build([doc], {validation:true});
    expect(doc.parseResult.lexerErrors).toEqual([]);
    expect(doc.parseResult.parserErrors).toEqual([]);
    expect((doc.diagnostics ?? []).some(d => d.severity===1 && d.code===scenario.expectedCode)).toBe(true);
});
