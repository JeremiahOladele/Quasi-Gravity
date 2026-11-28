/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

const SCHEME = 'quasi-preview';

/** Read-only virtual documents for previews (e.g. project notes that were sent). */
export class PreviewProvider implements vscode.Disposable {

	private readonly documents = new Map<string, string>();
	private readonly registration: vscode.Disposable;
	private counter = 0;

	constructor() {
		this.registration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
			provideTextDocumentContent: uri => this.documents.get(uri.query) ?? ''
		});
	}

	async open(title: string, content: string): Promise<void> {
		const key = `${Date.now().toString(36)}-${++this.counter}`;
		this.documents.set(key, content);
		while (this.documents.size > 20) {
			const oldest = this.documents.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.documents.delete(oldest);
		}
		const safeTitle = title.replace(/[^A-Za-z0-9_.-]/g, '-');
		const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${safeTitle}.md`, query: key });
		await vscode.window.showTextDocument(uri, { preview: true });
	}

	dispose(): void {
		this.registration.dispose();
		this.documents.clear();
	}
}
