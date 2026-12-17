import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { findBinary, resolveRun } from './run-config.js';

const type = 'type-c';

function binarySetting(folder?: vscode.WorkspaceFolder): string | undefined {
    return vscode.workspace.getConfiguration('typeC', folder?.uri).get<string>('binaryPath');
}

export function registerRunSupport(context: vscode.ExtensionContext): void {
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(type, {
        resolveDebugConfiguration(folder, config) {
            if (!vscode.workspace.isTrusted) {
                void vscode.window.showErrorMessage('Running Type-C requires a trusted workspace.');
                return null;
            }
            if (!config.type) {
                const doc = vscode.window.activeTextEditor?.document;
                if (doc?.languageId !== type) return undefined;
                Object.assign(config, { type, request: 'launch', name: 'Type-C: Run Current File' });
            }
            if (!findBinary(binarySetting(folder))) {
                void vscode.window.showErrorMessage(
                    'Cannot find the Type-C executable. Set typeC.binaryPath in Settings or add typec to PATH.',
                    'Open Settings'
                ).then(choice => {
                    if (choice) return vscode.commands.executeCommand('workbench.action.openSettings', '@id:typeC.binaryPath');
                    return undefined;
                });
                return undefined;
            }
            config.program ??= '${file}';
            config.noDebug = true;
            return config;
        }
    }), vscode.debug.registerDebugAdapterDescriptorFactory(type, {
        createDebugAdapterDescriptor(session) {
            return new vscode.DebugAdapterInlineImplementation(new RunAdapter(session));
        }
    }));
}

interface Request {
    type: string;
    seq: number;
    command: string;
}

// A launch-only adapter lets VS Code manage Run/Stop while a process task
// owns the interactive terminal and keeps its output visible after exit.
class RunAdapter implements vscode.DebugAdapter {
    private readonly messages = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
    readonly onDidSendMessage = this.messages.event;
    private seq = 1;
    private stopProcess?: () => void;
    private listener?: vscode.Disposable;
    private stopped = false;

    constructor(private readonly session: vscode.DebugSession) {}

    async handleMessage(request: Request): Promise<void> {
        if (request.type !== 'request') return;
        const respond = (body = {}, message?: string) => this.messages.fire({
            type: 'response', seq: this.seq++, request_seq: request.seq, command: request.command,
            success: !message, body, message
        });
        switch (request.command) {
            case 'initialize':
                respond({ supportsTerminateRequest: true });
                break;
            case 'launch':
                try {
                    const folder = this.session.workspaceFolder;
                    const binary = binarySetting(folder);
                    const { program, args, cwd } = this.session.configuration;
                    const run = resolveRun({ program, args, cwd }, binary, folder?.uri.fsPath);
                    if (!folder) {
                        this.runStandalone(run);
                        respond();
                        break;
                    }
                    const task = new vscode.Task({ type: 'process', command: run.executable, args: run.args },
                        folder, this.session.name, 'Type-C',
                        new vscode.ProcessExecution(run.executable, run.args, { cwd: run.cwd }));
                    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: true, panel: vscode.TaskPanelKind.Dedicated };
                    const execution = await vscode.tasks.executeTask(task);
                    if (this.stopped) {
                        execution.terminate();
                    } else {
                        this.stopProcess = () => execution.terminate();
                        this.listener = vscode.tasks.onDidEndTask(event => {
                            if (event.execution !== execution) return;
                            this.stopProcess = undefined;
                            this.finish();
                        });
                    }
                    respond();
                } catch (error) {
                    respond({}, error instanceof Error ? error.message : String(error));
                    this.finish();
                }
                break;
            case 'terminate':
            case 'disconnect':
                respond();
                this.finish();
                break;
            case 'threads':
                respond({ threads: [] });
                break;
            default:
                respond({}, 'Type-C supports running programs without debugging.');
        }
    }

    // VS Code can report an empty task execution in a window with no folder.
    // Forward output to the Debug Console there, without invoking a shell.
    private runStandalone(run: ReturnType<typeof resolveRun>): void {
        const child = spawn(run.executable, run.args, { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        this.stopProcess = () => child.kill();
        const output = (category: string, text: string) => this.messages.fire({
            type: 'event', seq: this.seq++, event: 'output', body: { category, output: text }
        });
        child.stdout.setEncoding('utf8').on('data', text => output('stdout', text));
        child.stderr.setEncoding('utf8').on('data', text => output('stderr', text));
        child.on('error', error => output('stderr', error.message + '\n'));
        child.on('close', code => {
            this.stopProcess = undefined;
            if (this.stopped) return;
            if (code !== null) output('console', 'Type-C exited with code ' + code + '\n');
            this.finish();
        });
    }

    private finish(): void {
        if (this.stopped) return;
        this.stopped = true;
        this.listener?.dispose();
        this.stopProcess?.();
        this.messages.fire({ type: 'event', seq: this.seq++, event: 'terminated' });
    }

    dispose(): void {
        this.finish();
        this.messages.dispose();
    }
}
