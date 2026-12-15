import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

/**
 * The standard library the server bundles (`packages/language/stdlib`) is the compiler's
 * (`project/stdlib`), file for file: the same `.tc` and `.json` files with the same bytes.
 * Other files (notes in Markdown) are not part of the library and are not compared. When
 * this fails, copy the compiler's files over the bundled ones. The compiler's repository is
 * read beside this workspace (`../typec`) or from `TYPEC_ROOT`; without it the test is skipped.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.resolve(here, '..', '..', '..');
const compilerStdlib = path.join(process.env.TYPEC_ROOT ?? path.resolve(workspace, '..', 'typec'), 'project', 'stdlib');
const bundledStdlib = path.resolve(here, '..', 'stdlib');

/** The library files under `root`, as paths relative to it. */
function libraryFiles(root: string, dir = root): string[] {
    const found: string[] = [];
    for (const name of readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) found.push(...libraryFiles(root, full));
        else if (name.endsWith('.tc') || name.endsWith('.json')) found.push(path.relative(root, full).split(path.sep).join('/'));
    }
    return found;
}

test.skipIf(!existsSync(compilerStdlib))('the bundled standard library is the compiler\'s', () => {
    const compiler = libraryFiles(compilerStdlib);
    const bundled = libraryFiles(bundledStdlib);
    expect(bundled, 'the same files').toEqual(compiler);
    const differing = compiler.filter(file =>
        !readFileSync(path.join(compilerStdlib, file)).equals(readFileSync(path.join(bundledStdlib, file))));
    expect(differing, `files that differ from ${compilerStdlib}`).toEqual([]);
});
