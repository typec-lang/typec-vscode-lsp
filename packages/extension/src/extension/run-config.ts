import { accessSync, constants, statSync } from 'node:fs';
import * as path from 'node:path';

export function isProject(directory: string): boolean {
    try {
        return statSync(path.join(directory, 'module.json')).isFile();
    } catch {
        return false;
    }
}

export function nearestProject(file: string, workspace: string): string | undefined {
    let dir = path.dirname(file);
    const relative = path.relative(workspace, dir);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
    while (true) {
        if (isProject(dir)) return dir;
        if (dir === workspace || path.dirname(dir) === dir) return undefined;
        dir = path.dirname(dir);
    }
}

export function projectArgs(project: string, args: string[] = []): string[] {
    if (!isProject(project)) throw new Error('Expected a project folder containing module.json at ' + project);
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('Type-C args must be an array of strings.');
    return [project, ...args];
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
