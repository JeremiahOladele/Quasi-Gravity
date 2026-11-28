/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import {
	ConversationRecordV1,
	MAX_HISTORY_FILE_CHARS,
	isSafeConversationId,
	parseConversationText,
	planRetention,
	serializeConversation
} from '../core/history';
import { ConversationEntry } from '../core/messages';

const HISTORY_FOLDER = 'chat-history';
const HISTORY_SUFFIX = '.json';

export interface StoredConversation {
	readonly record: ConversationRecordV1;
	readonly size: number;
}

/** Applied to every string just before writing. Provided by the provider layer. */
export type RedactText = (text: string) => Promise<string>;

function workspaceKey(): string {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? 'no-workspace';
	let hash = 2166136261;
	for (let index = 0; index < root.length; index++) {
		hash ^= root.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}

function randomSuffix(): string {
	return `${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}

async function redactEntry(entry: ConversationEntry, redact: RedactText): Promise<ConversationEntry> {
	if (entry.kind === 'user') {
		return {
			kind: 'user',
			text: await redact(entry.text),
			...(entry.attachments ? { attachments: await Promise.all(entry.attachments.map(async attachment => ({ path: await redact(attachment.path), size: attachment.size }))) } : {}),
			...(entry.hadSensitiveAttachment ? { hadSensitiveAttachment: true } : {})
		};
	}
	if (entry.kind === 'assistant') {
		return {
			kind: 'assistant',
			text: await redact(entry.text),
			...(entry.usage ? { usage: entry.usage } : {})
		};
	}
	if (entry.kind === 'tool') {
		return {
			kind: 'tool',
			name: await redact(entry.name),
			args: await redact(entry.args),
			summary: await redact(entry.summary),
			isError: entry.isError,
			...(entry.sensitive ? { sensitive: true } : {})
		};
	}
	if (entry.kind === 'change') {
		return {
			kind: 'change',
			id: entry.id,
			path: await redact(entry.path),
			summary: await redact(entry.summary),
			canRevert: false,
			undoUnavailable: true
		};
	}
	return { kind: 'notice', text: await redact(entry.text) };
}

async function redactRecord(record: ConversationRecordV1, redact: RedactText): Promise<ConversationRecordV1> {
	const entries: ConversationEntry[] = [];
	for (const entry of record.entries) {
		entries.push(await redactEntry(entry, redact));
	}
	return {
		...record,
		title: await redact(record.title),
		provider: {
			...record.provider,
			providerId: await redact(record.provider.providerId),
			providerName: await redact(record.provider.providerName),
			model: await redact(record.provider.model),
			kind: await redact(record.provider.kind),
			...(record.provider.host ? { host: await redact(record.provider.host) } : {})
		},
		entries
	};
}

/**
 * One versioned JSON file per conversation in extension storage. Local only:
 * nothing here is synced, exported, or included in diagnostics.
 */
export class ConversationStore {

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly getRedact: () => Promise<RedactText | undefined>
	) { }

	async folderUri(): Promise<vscode.Uri> {
		const base = this.context.storageUri ?? vscode.Uri.joinPath(this.context.globalStorageUri, 'conversations', workspaceKey());
		const folder = vscode.Uri.joinPath(base, HISTORY_FOLDER);
		await vscode.workspace.fs.createDirectory(folder);
		return folder;
	}

	private fileUri(folder: vscode.Uri, id: string): vscode.Uri {
		return vscode.Uri.joinPath(folder, `${id}${HISTORY_SUFFIX}`);
	}

	private async readOne(folder: vscode.Uri, name: string): Promise<StoredConversation | undefined> {
		if (!name.endsWith(HISTORY_SUFFIX)) {
			return undefined;
		}
		const id = name.slice(0, -HISTORY_SUFFIX.length);
		if (!isSafeConversationId(id)) {
			return undefined;
		}
		const uri = this.fileUri(folder, id);
		try {
			const stat = await vscode.workspace.fs.stat(uri);
			if (stat.type & vscode.FileType.Directory || stat.size > MAX_HISTORY_FILE_CHARS) {
				return undefined;
			}
			const text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
			const parsed = parseConversationText(text);
			return parsed.ok ? { record: parsed.value, size: text.length } : undefined;
		} catch {
			// Corrupt or unreadable files are skipped, never deleted automatically.
			return undefined;
		}
	}

	/** All valid conversations, newest first. */
	async list(): Promise<StoredConversation[]> {
		let entries: [string, vscode.FileType][];
		try {
			const folder = await this.folderUri();
			entries = await vscode.workspace.fs.readDirectory(folder);
		} catch {
			return [];
		}
		const folder = await this.folderUri();
		const records: StoredConversation[] = [];
		for (const [name, type] of entries) {
			if (!(type & vscode.FileType.File)) {
				continue;
			}
			const stored = await this.readOne(folder, name);
			if (stored) {
				records.push(stored);
			}
		}
		records.sort((left, right) => Date.parse(right.record.updatedAt) - Date.parse(left.record.updatedAt));
		return records;
	}

	async load(id: string): Promise<ConversationRecordV1 | undefined> {
		if (!isSafeConversationId(id)) {
			return undefined;
		}
		const folder = await this.folderUri();
		const stored = await this.readOne(folder, `${id}${HISTORY_SUFFIX}`);
		return stored?.record;
	}

	async save(record: ConversationRecordV1): Promise<void> {
		if (!isSafeConversationId(record.id)) {
			return;
		}
		const redact = await this.getRedact();
		const safe = redact ? await redactRecord(record, redact) : record;
		const text = serializeConversation(safe);
		const folder = await this.folderUri();
		const target = this.fileUri(folder, record.id);
		const temporary = vscode.Uri.joinPath(folder, `${record.id}${HISTORY_SUFFIX}.tmp-${randomSuffix()}`);
		try {
			await vscode.workspace.fs.writeFile(temporary, new TextEncoder().encode(text));
			await vscode.workspace.fs.rename(temporary, target, { overwrite: true });
		} catch {
			try {
				await vscode.workspace.fs.delete(temporary);
			} catch {
				// ignore cleanup failure
			}
			throw new Error('Could not write chat history.');
		}
		await this.enforceRetention(folder);
	}

	private async enforceRetention(folder: vscode.Uri): Promise<void> {
		try {
			const entries = await vscode.workspace.fs.readDirectory(folder);
			const items: { id: string; updatedAt: string; size: number }[] = [];
			for (const [name, type] of entries) {
				if (!(type & vscode.FileType.File) || !name.endsWith(HISTORY_SUFFIX)) {
					continue;
				}
				const id = name.slice(0, -HISTORY_SUFFIX.length);
				const stored = await this.readOne(folder, name);
				if (stored) {
					items.push({ id, updatedAt: stored.record.updatedAt, size: stored.size });
				}
			}
			for (const id of planRetention(items)) {
				try {
					await vscode.workspace.fs.delete(this.fileUri(folder, id));
				} catch {
					// A concurrent window may have removed it already.
				}
			}
		} catch {
			// Retention is best effort; a failed listing must not fail a save.
		}
	}

	async delete(id: string): Promise<void> {
		if (!isSafeConversationId(id)) {
			return;
		}
		const folder = await this.folderUri();
		try {
			await vscode.workspace.fs.delete(this.fileUri(folder, id));
		} catch {
			// already gone
		}
	}

	async deleteAll(): Promise<void> {
		const folder = await this.folderUri();
		let entries: [string, vscode.FileType][];
		try {
			entries = await vscode.workspace.fs.readDirectory(folder);
		} catch {
			return;
		}
		for (const [name, type] of entries) {
			if (!(type & vscode.FileType.File) || !name.endsWith(HISTORY_SUFFIX)) {
				continue;
			}
			try {
				await vscode.workspace.fs.delete(vscode.Uri.joinPath(folder, name));
			} catch {
				// continue; another window may have removed it
			}
		}
	}

	async reveal(): Promise<void> {
		const folder = await this.folderUri();
		await vscode.commands.executeCommand('revealFileInOS', folder);
	}
}
