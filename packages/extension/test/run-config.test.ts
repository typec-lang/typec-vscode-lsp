import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { findBinary, resolveRun } from '../src/extension/run-config.js';

const project = mkdtempSync(join(tmpdir(), 'typec run '));
const program = join(project, 'my file.tc');
writeFileSync(program, 'fn main() -> int = 0');
writeFileSync(join(project, 'module.json'), '{}');
afterAll(() => rmSync(project, { recursive: true, force: true }));

test('standalone files keep arguments separate and default to their directory', () => {
    const args = ['two words', 'a;b', '$HOME', ''];
    expect(resolveRun({ program, args }, process.execPath)).toEqual({
        executable: process.execPath, args: [program, ...args], cwd: project
    });
});

test('project launch resolves paths against the workspace', () => {
    expect(resolveRun({ program: '.', cwd: '..' }, process.execPath, project)).toMatchObject({
        args: [project], cwd: join(project, '..')
    });
});

test('invalid targets, arguments and executables produce actionable errors', () => {
    expect(() => resolveRun({ program: join(project, 'module.json') }, process.execPath)).toThrow('.tc file');
    expect(() => resolveRun({ program: 'foo.tc' }, process.execPath)).toThrow('absolute');
    expect(() => resolveRun({ program, args: [1] as unknown as string[] }, process.execPath)).toThrow('array');
    expect(() => resolveRun({ program }, join(project, 'missing'))).toThrow('typeC.binaryPath');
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
