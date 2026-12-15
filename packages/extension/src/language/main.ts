import { startLanguageServer } from 'langium/lsp';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import {
    createConnection, IPCMessageReader, IPCMessageWriter, PortMessageReader, PortMessageWriter, ProposedFeatures,
    StreamMessageReader, StreamMessageWriter, type MessageReader, type MessageWriter
} from 'vscode-languageserver/node.js';
import { createTypeCServices, SERVER_STACK_MB, TypeCNodeFileSystem } from 'type-c-language';

/** The client's channel, when it is one the main thread can pass on (`--node-ipc` or `--stdio`). */
function clientChannel(): { reader: MessageReader; writer: MessageWriter } | undefined {
    if (process.argv.includes('--node-ipc')) return { reader: new IPCMessageReader(process), writer: new IPCMessageWriter(process) };
    if (process.argv.includes('--stdio')) return { reader: new StreamMessageReader(process.stdin), writer: new StreamMessageWriter(process.stdout) };
    return undefined;
}

function startServer(): void {
    const connection = parentPort
        ? createConnection(ProposedFeatures.all, new PortMessageReader(parentPort), new PortMessageWriter(parentPort))
        : createConnection(ProposedFeatures.all);
    const { shared } = createTypeCServices({ connection, ...TypeCNodeFileSystem });
    startLanguageServer(shared);
}

// The server runs on a worker thread with a SERVER_STACK_MB stack, so that deeply nested
// declarations parse and check; the main thread passes the messages on. Bun, and channels
// other than IPC and stdio, run the server on the main thread.
const channel = isMainThread && !process.versions.bun ? clientChannel() : undefined;
if (channel) {
    const worker = new Worker(__filename, { argv: process.argv.slice(2), resourceLimits: { stackSizeMb: SERVER_STACK_MB } });
    const toWorker = new PortMessageWriter(worker);
    const writer = channel.writer;
    channel.reader.listen(message => { void toWorker.write(message); });
    new PortMessageReader(worker).listen(message => { void writer.write(message); });
    worker.on('error', error => {
        console.error(error);
        process.exit(1);
    });
    worker.on('exit', code => process.exit(code));
} else {
    startServer();
}
