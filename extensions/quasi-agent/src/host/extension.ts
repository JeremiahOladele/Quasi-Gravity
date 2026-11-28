/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ChatViewProvider } from './chatView';

async function openChat(): Promise<void> {
	await vscode.commands.executeCommand('workbench.view.extension.quasiChat');
}

export function activate(context: vscode.ExtensionContext): void {
	const provider = new ChatViewProvider(context);
	context.subscriptions.push(
		provider,
		vscode.window.registerWebviewViewProvider('quasi.chat.view', provider, {
			webviewOptions: { retainContextWhenHidden: false }
		}),
		vscode.commands.registerCommand('quasi.chat.open', () => openChat()),
		vscode.commands.registerCommand('quasi.chat.newChat', () => provider.newChat()),
		vscode.commands.registerCommand('quasi.chat.addCurrentFile', async () => {
			await openChat();
			await provider.addCurrentFile();
		}),
		vscode.commands.registerCommand('quasi.chat.addSelection', async () => {
			await openChat();
			await provider.addSelection();
		}),
		vscode.commands.registerCommand('quasi.chat.addFile', async (uri?: vscode.Uri) => {
			await openChat();
			if (uri) {
				await provider.addFile(uri);
			} else {
				await provider.addCurrentFile();
			}
		}),
		vscode.commands.registerCommand('quasi.chat.history', async () => {
			await openChat();
			await provider.showHistory();
		}),
		vscode.commands.registerCommand('quasi.chat.deleteAllHistory', () => provider.deleteAllHistory()),
		vscode.commands.registerCommand('quasi.chat.revealHistory', () => provider.revealHistory()),
		vscode.workspace.onDidGrantWorkspaceTrust(() => provider.notifyWorkspaceChanged()),
		vscode.workspace.onDidChangeWorkspaceFolders(() => provider.notifyWorkspaceChanged())
	);
}
