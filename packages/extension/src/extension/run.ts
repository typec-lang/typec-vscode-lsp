import * as path from 'node:path';
import * as vscode from 'vscode';
import { findBinary, isProject, nearestProject, projectArgs } from './run-config.js';

function activeProject(uri = vscode.window.activeTextEditor?.document.uri) {
    if (uri) {
        if (uri.scheme !== 'file') return;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder) return;
        const project = nearestProject(uri.fsPath, folder.uri.fsPath);
        if (project) return { folder, project };
    } else {
        const folders = vscode.workspace.workspaceFolders;
        if (folders?.length === 1 && isProject(folders[0].uri.fsPath)) {
            return { folder: folders[0], project: folders[0].uri.fsPath };
        }
    }
    return undefined;
}

function projectTask(folder: vscode.WorkspaceFolder, definition: vscode.TaskDefinition, name: string) {
    if (!vscode.workspace.isTrusted) {
        void vscode.window.showErrorMessage('Running Type-C requires a trusted workspace.');
        return;
    }
    const setting = vscode.workspace.getConfiguration('typeC', folder.uri).get<string>('binaryPath');
    const binary = findBinary(setting);
    if (!binary) {
        void vscode.window.showErrorMessage(
            'Cannot find the Type-C executable. Set typeC.binaryPath in Settings or add typec to PATH.',
            'Open Settings'
        ).then(choice => {
            if (choice) void vscode.commands.executeCommand('workbench.action.openSettings', '@id:typeC.binaryPath');
        });
        return;
    }
    const project = path.resolve(folder.uri.fsPath, definition.project);
    const cwd = path.resolve(project, definition.cwd ?? '.');
    const execution = new vscode.ProcessExecution(binary, projectArgs(project, definition.args), { cwd });
    const task = new vscode.Task(definition, folder, name, 'Type-C', execution);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: true, panel: vscode.TaskPanelKind.Dedicated };
    return task;
}

export function registerRunSupport(context: vscode.ExtensionContext): void {
    const refresh = () => {
        const editor = vscode.window.activeTextEditor;
        const visible = editor?.document.languageId === 'type-c' && !!activeProject();
        void vscode.commands.executeCommand('setContext', 'typeC.hasProject', visible);
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/module.json', false, true, false);
    context.subscriptions.push(
        watcher, watcher.onDidCreate(refresh), watcher.onDidDelete(refresh),
        vscode.window.onDidChangeActiveTextEditor(refresh),
        vscode.workspace.onDidChangeWorkspaceFolders(refresh),
        vscode.commands.registerCommand('typeC.runProject', async (uri?: vscode.Uri) => {
            const target = activeProject(uri);
            if (!target) {
                void vscode.window.showWarningMessage('Open a Type-C project folder containing module.json to run it.');
                return;
            }
            const { folder, project } = target;
            const task = projectTask(folder, { type: 'type-c', project: path.relative(folder.uri.fsPath, project) || '.' }, 'Run Project');
            if (task) await vscode.tasks.executeTask(task);
        }),
        vscode.tasks.registerTaskProvider('type-c', {
            provideTasks: () => [],
            resolveTask(task) {
                if (typeof task.scope !== 'object') return undefined;
                return projectTask(task.scope, task.definition, task.name);
            }
        })
    );
    refresh();
}
