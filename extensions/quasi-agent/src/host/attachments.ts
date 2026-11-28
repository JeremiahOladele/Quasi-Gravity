/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import {
	AttachmentSnapshot,
	AttachmentSummary,
	MAX_ATTACHMENTS,
	MAX_ATTACHMENT_FILE_CHARS,
	MAX_ATTACHMENT_TOTAL_CHARS,
	attachmentSizeBytes,
	attachmentSummary,
	capAttachmentText,
	formatBytes,
	isBinaryBytes,
	totalAttachmentSize
} from '../core/attachments';
import { isSensitivePath } from '../core/tools/secretFiles';
import { resolveWorkspaceContext } from './workspace';
import { isRealPathOutside } from './symlinks';

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const MAX_ATTACHMENT_READ_BYTES = MAX_ATTACHMENT_FILE_CHARS * 8;

class AttachmentReadError extends Error {
	constructor(readonly userMessage: string) {
		super(userMessage);
	}
}

interface ReadSnapshot {
	readonly path: string;
	readonly text: string;
	readonly size: number;
	readonly truncated: boolean;
	readonly sensitive: boolean;
	readonly startLine?: number;
	readonly endLine?: number;
}

function relativePath(rootPath: string, uri: vscode.Uri): string | undefined {
	if (uri.scheme !== 'file') {
		return undefined;
	}
	const relative = path.relative(rootPath, uri.fsPath);
	if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
		return undefined;
	}
	return relative.split(path.sep).join('/');
}

function lineRange(startLine: number | undefined, endLine: number | undefined): { startLine?: number; endLine?: number } {
	return startLine !== undefined && endLine !== undefined ? { startLine, endLine } : {};
}

export class AttachmentManager {

	private readonly snapshots: AttachmentSnapshot[] = [];
	private counter = 0;

	constructor(private readonly onChange: () => void) { }

	list(): AttachmentSummary[] {
		return this.snapshots.map(attachmentSummary);
	}

	forSend(): AttachmentSnapshot[] {
		return this.snapshots.slice();
	}

	clearAll(): void {
		this.snapshots.length = 0;
		this.onChange();
	}

	clearAfterSend(): void {
		for (let index = this.snapshots.length - 1; index >= 0; index--) {
			if (!this.snapshots[index].pinned) {
				this.snapshots.splice(index, 1);
			}
		}
		this.onChange();
	}

	remove(id: string): void {
		const index = this.snapshots.findIndex(attachment => attachment.id === id);
		if (index !== -1) {
			this.snapshots.splice(index, 1);
			this.onChange();
		}
	}

	togglePin(id: string): void {
		const attachment = this.snapshots.find(item => item.id === id);
		if (attachment) {
			const index = this.snapshots.indexOf(attachment);
			this.snapshots[index] = { ...attachment, pinned: !attachment.pinned };
			this.onChange();
		}
	}

	async addCurrentFile(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.uri.scheme !== 'file') {
			void vscode.window.showInformationMessage('Quasi: open a file on disk to attach it.');
			return;
		}
		await this.addFile(editor.document.uri);
	}

	async addSelection(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.uri.scheme !== 'file') {
			void vscode.window.showInformationMessage('Quasi: open a file on disk and select text to attach.');
			return;
		}
		const selection = editor.selection;
		if (selection.isEmpty) {
			void vscode.window.showInformationMessage('Quasi: select some text first.');
			return;
		}
		const startLine = Math.min(selection.start.line, selection.end.line) + 1;
		const endLine = Math.max(selection.start.line, selection.end.line) + 1;
		await this.addFile(editor.document.uri, { startLine, endLine, text: editor.document.getText(selection) });
	}

	async addFile(uri: vscode.Uri, selection?: { startLine: number; endLine: number; text: string }): Promise<void> {
		const workspace = resolveWorkspaceContext();
		if (!workspace.rootUri || !workspace.rootPath) {
			void vscode.window.showWarningMessage('Quasi: open a workspace folder before attaching files.');
			return;
		}
		await this.addResolvedFile(workspace.rootPath, uri, selection);
	}

	private async addResolvedFile(
		rootPath: string,
		uri: vscode.Uri,
		selection?: { startLine: number; endLine: number; text: string }
	): Promise<void> {
		const relative = relativePath(rootPath, uri);
		if (!relative) {
			void vscode.window.showWarningMessage('Quasi: attachments must be files inside the workspace folder.');
			return;
		}
		if (await isRealPathOutside(rootPath, uri.fsPath, CASE_INSENSITIVE)) {
			void vscode.window.showWarningMessage('Quasi: this file resolves outside the workspace folder and was not attached.');
			return;
		}
		const sensitive = isSensitivePath(relative);
		if (sensitive) {
			const choice = await vscode.window.showWarningMessage(
				`Attach ${relative}? Its contents will be sent to the model provider.`,
				{ modal: true },
				'Attach'
			);
			if (choice !== 'Attach') {
				return;
			}
		}
		let snapshot: ReadSnapshot;
		try {
			snapshot = selection
				? this.readSelection(relative, selection, sensitive)
				: await this.readFile(uri, relative, sensitive);
		} catch (error) {
			void vscode.window.showWarningMessage(error instanceof AttachmentReadError ? `Quasi: ${error.userMessage}` : `Quasi: could not read ${relative}.`);
			return;
		}
		if (snapshot.size === 0) {
			void vscode.window.showInformationMessage(`Quasi: ${relative} is empty.`);
			return;
		}
		if (this.snapshots.length >= MAX_ATTACHMENTS) {
			void vscode.window.showWarningMessage(`Quasi: you can attach at most ${MAX_ATTACHMENTS} files.`);
			return;
		}
		if (totalAttachmentSize(this.snapshots) + snapshot.size > MAX_ATTACHMENT_TOTAL_CHARS) {
			void vscode.window.showWarningMessage(`Quasi: attachments are limited to ${formatBytes(MAX_ATTACHMENT_TOTAL_CHARS)} in total.`);
			return;
		}

		const existing = this.snapshots.findIndex(item => item.path === snapshot.path
			&& item.startLine === snapshot.startLine && item.endLine === snapshot.endLine);
		if (existing !== -1) {
			this.snapshots.splice(existing, 1);
		}
		this.snapshots.push({
			id: `att-${++this.counter}`,
			path: snapshot.path,
			text: snapshot.text,
			size: snapshot.size,
			...lineRange(snapshot.startLine, snapshot.endLine),
			snapshotTime: new Date().toISOString(),
			sensitive: snapshot.sensitive,
			truncated: snapshot.truncated,
			pinned: false
		});
		if (snapshot.truncated) {
			void vscode.window.showInformationMessage(`Quasi: ${relative} was truncated to ${formatBytes(MAX_ATTACHMENT_FILE_CHARS)}.`);
		}
		this.onChange();
	}

	async refresh(id: string): Promise<void> {
		const attachment = this.snapshots.find(item => item.id === id);
		if (!attachment) {
			return;
		}
		const workspace = resolveWorkspaceContext();
		if (!workspace.rootUri || !workspace.rootPath) {
			void vscode.window.showWarningMessage('Quasi: open the workspace folder to refresh this attachment.');
			return;
		}
		if (attachment.sensitive) {
			const choice = await vscode.window.showWarningMessage(
				`Refresh ${attachment.path}? Its current contents will be sent to the model provider.`,
				{ modal: true },
				'Refresh'
			);
			if (choice !== 'Refresh') {
				return;
			}
		}
		const uri = vscode.Uri.joinPath(workspace.rootUri, ...attachment.path.split('/'));
		if (await isRealPathOutside(workspace.rootPath, uri.fsPath, CASE_INSENSITIVE)) {
			void vscode.window.showWarningMessage('Quasi: this file now resolves outside the workspace folder and was not refreshed.');
			return;
		}
		let snapshot: ReadSnapshot;
		try {
			snapshot = attachment.startLine !== undefined && attachment.endLine !== undefined
				? await this.readFileSelection(uri, attachment.path, attachment.startLine, attachment.endLine, attachment.sensitive)
				: await this.readFile(uri, attachment.path, attachment.sensitive);
		} catch (error) {
			void vscode.window.showWarningMessage(error instanceof AttachmentReadError ? `Quasi: ${error.userMessage}` : `Quasi: could not refresh ${attachment.path}.`);
			return;
		}
		const totalWithout = totalAttachmentSize(this.snapshots) - attachment.size;
		if (totalWithout + snapshot.size > MAX_ATTACHMENT_TOTAL_CHARS) {
			void vscode.window.showWarningMessage(`Quasi: attachments are limited to ${formatBytes(MAX_ATTACHMENT_TOTAL_CHARS)} in total.`);
			return;
		}
		const index = this.snapshots.indexOf(attachment);
		this.snapshots[index] = {
			...attachment,
			text: snapshot.text,
			size: snapshot.size,
			truncated: snapshot.truncated,
			snapshotTime: new Date().toISOString()
		};
		this.onChange();
	}

	private readSelection(relative: string, selection: { startLine: number; endLine: number; text: string }, sensitive: boolean): ReadSnapshot {
		const capped = capAttachmentText(selection.text);
		return {
			path: relative,
			text: capped.text,
			size: attachmentSizeBytes(capped.text),
			truncated: capped.truncated,
			sensitive,
			startLine: selection.startLine,
			endLine: selection.endLine
		};
	}

	private async readFileSelection(uri: vscode.Uri, relative: string, startLine: number, endLine: number, sensitive: boolean): Promise<ReadSnapshot> {
		const document = await vscode.workspace.openTextDocument(uri);
		const lastLine = Math.max(0, Math.min(document.lineCount - 1, endLine - 1));
		const start = new vscode.Position(Math.max(0, startLine - 1), 0);
		const end = document.lineAt(lastLine).range.end;
		const range = new vscode.Range(start, end);
		return this.readSelection(relative, { startLine, endLine, text: document.getText(range) }, sensitive);
	}

	private async readFile(uri: vscode.Uri, relative: string, sensitive: boolean): Promise<ReadSnapshot> {
		const stat = await vscode.workspace.fs.stat(uri);
		if (stat.type & vscode.FileType.Directory) {
			throw new AttachmentReadError(`${relative} is a folder.`);
		}
		if (stat.size > MAX_ATTACHMENT_READ_BYTES) {
			throw new AttachmentReadError(`${relative} is too large to attach (limit ${formatBytes(MAX_ATTACHMENT_FILE_CHARS)}).`);
		}
		const bytes = await vscode.workspace.fs.readFile(uri);
		if (isBinaryBytes(bytes)) {
			throw new AttachmentReadError(`${relative} appears to be binary and was not attached.`);
		}
		const text = new TextDecoder('utf-8').decode(bytes);
		const capped = capAttachmentText(text);
		return {
			path: relative,
			text: capped.text,
			size: attachmentSizeBytes(capped.text),
			truncated: capped.truncated,
			sensitive
		};
	}
}
