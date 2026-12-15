import { parentPort } from 'node:worker_threads';
import { ServerChecker } from './corpus-compare-server.js';
import type { Program, ServerResult } from './corpus-compare.js';

/**
 * A worker of the comparison run: it receives one program at a time, checks it with the server
 * and sends back the result; `null` ends it. A folder without `module.json` is a
 * normal case here: the server's note about it is not printed.
 */
const print = console.error;
console.error = (...args: unknown[]) => {
    if (args[0] !== 'No module.json file found') print(...args);
};

const checker = new ServerChecker();
parentPort!.on('message', async (message: { program: Program } | null) => {
    if (message === null) {
        parentPort!.close();
        return;
    }
    const { program } = message;
    let result: ServerResult;
    try {
        result = await checker.check(program);
    } catch (e) {
        result = { program: program.name, files: [], diagnostics: [], ms: 0, failure: String((e as Error)?.stack ?? e) };
    }
    parentPort!.postMessage(result);
});
