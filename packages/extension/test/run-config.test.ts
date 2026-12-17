import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { findBinary, nearestProject, projectArgs } from '../src/extension/run-config.js';

const project = mkdtempSync(join(tmpdir(), 'typec run '));
const program = join(project, 'my file.tc');
writeFileSync(program, 'fn main() -> int = 0');
writeFileSync(join(project, 'module.json'), '{}');
afterAll(() => rmSync(project, { recursive: true, force: true }));

test('a helper selects the closest project without crossing the workspace boundary', () => {
    const nested = join(project, 'nested');
    mkdirSync(nested);
    const helper = join(nested, 'src', 'helper.tc');
    expect(nearestProject(helper, nested)).toBeUndefined();
    expect(nearestProject(helper, project)).toBe(project);
    writeFileSync(join(nested, 'module.json'), '{}');
    expect(nearestProject(helper, project)).toBe(nested);
    expect(nearestProject(program, nested)).toBeUndefined();
});

test('a file is never a launch target, even if it declares main', () => {
    expect(() => projectArgs(program)).toThrow('module.json');
});

test('the compiler gets the project folder and separate arguments', () => {
    const args = ['two words', 'a;b', '$HOME', ''];
    expect(projectArgs(project, args)).toEqual([project, ...args]);
    expect(() => projectArgs(project, [1] as unknown as string[])).toThrow('array');
});

test('empty settings use PATH without assuming a local install location', () => {
    const compiler = join(project, process.platform === 'win32' ? 'typec.exe' : 'typec');
    writeFileSync(compiler, '', { mode: 0o755 });
    expect(findBinary(undefined, '')).toBeUndefined();
    expect(findBinary(undefined, project)).toBe(compiler);
    expect(findBinary('  ', project)).toBe(compiler);
    expect(findBinary(process.execPath, project)).toBe(process.execPath);
    expect(findBinary(join(project, 'missing'), project)).toBeUndefined();
});
