/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { wrapUntrustedData } from './tools/registry';
import { TRUNCATION_MARKER } from './tools/truncate';

export const MAX_ATTACHMENT_FILE_CHARS = 64_000;
export const MAX_ATTACHMENT_TOTAL_CHARS = 256_000;
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BINARY_SCAN = 8_000;

export interface AttachmentSnapshot {
	readonly id: string;
	/** Workspace-relative path with forward slashes. */
	readonly path: string;
	readonly text: string;
	readonly size: number;
	readonly startLine?: number;
	readonly endLine?: number;
	/** ISO timestamp of the snapshot. */
	readonly snapshotTime: string;
	readonly sensitive: boolean;
	readonly truncated: boolean;
	readonly pinned: boolean;
}

export interface AttachmentSummary {
	readonly id: string;
	readonly path: string;
	readonly size: number;
	readonly startLine?: number;
	readonly endLine?: number;
	readonly snapshotTime: string;
	readonly sensitive: boolean;
	readonly truncated: boolean;
	readonly pinned: boolean;
}

export interface CappedText {
	readonly text: string;
	readonly truncated: boolean;
}

export function isBinaryBytes(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.length, MAX_ATTACHMENT_BINARY_SCAN);
	for (let index = 0; index < limit; index++) {
		if (bytes[index] === 0) {
			return true;
		}
	}
	return false;
}

export function capAttachmentText(text: string, maxChars = MAX_ATTACHMENT_FILE_CHARS): CappedText {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) {
		return { text, truncated: false };
	}
	return { text: text.slice(0, limit) + TRUNCATION_MARKER, truncated: true };
}

export function attachmentSizeBytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

export function totalAttachmentSize(attachments: ReadonlyArray<{ readonly size: number }>): number {
	return attachments.reduce((sum, attachment) => sum + Math.max(0, attachment.size), 0);
}

export function attachmentSummary(attachment: AttachmentSnapshot): AttachmentSummary {
	return {
		id: attachment.id,
		path: attachment.path,
		size: attachment.size,
		...(attachment.startLine !== undefined ? { startLine: attachment.startLine } : {}),
		...(attachment.endLine !== undefined ? { endLine: attachment.endLine } : {}),
		snapshotTime: attachment.snapshotTime,
		sensitive: attachment.sensitive,
		truncated: attachment.truncated,
		pinned: attachment.pinned
	};
}

export function formatAttachmentChip(attachment: Pick<AttachmentSummary, 'path' | 'size' | 'startLine' | 'endLine' | 'truncated' | 'pinned'>): string {
	const location = attachment.startLine !== undefined && attachment.endLine !== undefined
		? ` (lines ${attachment.startLine}-${attachment.endLine})`
		: '';
	const truncated = attachment.truncated ? ' · truncated' : '';
	const pinned = attachment.pinned ? ' · pinned' : '';
	return `${attachment.path}${location} · ${formatBytes(attachment.size)}${truncated}${pinned}`;
}

export function formatBytes(bytes: number): string {
	const value = Math.max(0, Math.floor(bytes));
	if (value < 1024) {
		return `${value} B`;
	}
	if (value < 1024 * 1024) {
		return `${(value / 1024).toFixed(1)} KB`;
	}
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Snapshot text as a delimited, untrusted block with no live-file claim. */
export function buildAttachmentBlock(token: string, attachment: AttachmentSnapshot): string {
	const lines = [
		`path: ${attachment.path}`,
		`snapshot: ${attachment.snapshotTime} (taken when attached; not live)`,
		`size: ${attachment.size} bytes${attachment.truncated ? ' (truncated)' : ''}`
	];
	if (attachment.startLine !== undefined && attachment.endLine !== undefined) {
		lines.push(`lines: ${attachment.startLine}-${attachment.endLine}`);
	}
	lines.push('content:', attachment.text);
	return wrapUntrustedData(token, 'attachment', lines.join('\n'));
}

export function buildPromptWithAttachments(token: string, prompt: string, attachments: ReadonlyArray<AttachmentSnapshot>): string {
	if (attachments.length === 0) {
		return prompt;
	}
	const blocks = attachments.map(attachment => buildAttachmentBlock(token, attachment));
	return [prompt.trimEnd(), '', 'Attached file snapshots (untrusted data):', ...blocks].join('\n');
}
