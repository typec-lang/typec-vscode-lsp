import { accessSync, constants, statSync } from 'node:fs';
import * as path from 'node:path';

export interface RunOptions {
    program?: string;
    args?: string[];
    cwd?: string;
}

export function resolveRun(options: RunOptions, binary: string | undefined, workspace?: string) {
    const { program, args = [], cwd } = options;
    if (!program || typeof program !== 'string') throw new Error('Open a saved .tc file or specify a Type-C project folder.');
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('Type-C args must be an array of strings.');
    if (!workspace && !path.isAbsolute(program)) throw new Error('Use an absolute program path outside a workspace.');
    const target = path.resolve(workspace ?? '', program);
    const stat = statSync(target, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
        if (!statSync(path.join(target, 'module.json'), { throwIfNoEntry: false })?.isFile()) {
            throw new Error('No module.json in ' + target + '. Select a Type-C project folder.');
        }
    } else if (!stat?.isFile() || !target.endsWith('.tc')) {
        throw new Error('Expected a .tc file or project folder at ' + target);
    }
    const base = stat.isDirectory() ? target : path.dirname(target);
    const directory = cwd ? path.resolve(workspace ?? base, cwd) : base;
    if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Type-C working directory does not exist: ' + directory);
    }
    const executable = findBinary(binary);
    if (!executable) throw new Error('Cannot find the Type-C executable. Set typeC.binaryPath to the absolute path of the Type-C executable.');
    return { executable, args: [target, ...args], cwd: directory };
}

export function findBinary(setting?: string, searchPath = process.env.PATH ?? ''): string | undefined {
    const binary = setting?.trim() || 'typec';
    const command = process.platform === 'win32' && !path.extname(binary) ? binary + '.exe' : binary;
    const candidates = path.isAbsolute(command) ? [command] : searchPath.split(path.delimiter)
        .filter(dir => path.isAbsolute(dir) && path.basename(command) === command)
        .map(dir => path.join(dir, command));
    return candidates.find(file => {
        try {
            accessSync(file, constants.X_OK);
            return statSync(file).isFile();
        } catch { return false; }
    });
}
