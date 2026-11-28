/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ConversationEntry, ConversationUsage, StoredAttachment } from './messages';
import { scrubSecrets } from './scrub';

export const HISTORY_VERSION = 1;
export const MAX_HISTORY_FILE_CHARS = 8 * 1024 * 1024;
export const MAX_CONVERSATIONS = 50;
export const MAX_HISTORY_TOTAL_CHARS = 2 * 1024 * 1024;
export const MAX_CONVERSATION_ENTRIES = 5000;
export const MAX_STORED_TEXT_CHARS = 100_000;
export const MAX_STORED_ARGS_CHARS = 8_000;
export const MAX_STORED_SUMMARY_CHARS = 2_000;
export const MAX_TITLE_CHARS = 80;
export const MAX_ID_CHARS = 80;
export const MAX_STORED_ATTACHMENTS = 20;
export const SENSITIVE_TURN_MARKER = '[turn contained sensitive content, not stored]';
export const DEFAULT_HISTORY_TITLE = 'Untitled chat';

export interface StoredProviderIdentity {
	readonly providerId: string;
	readonly providerName: string;
	readonly model: string;
	readonly kind: string;
	readonly host?: string;
}

export interface ConversationRecordV1 {
	readonly version: 1;
	readonly id: string;
	readonly title: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly provider: StoredProviderIdentity;
	readonly usage?: ConversationUsage;
	readonly entries: ReadonlyArray<ConversationEntry>;
}

export interface BuildConversationInput {
	readonly id: string;
	/** Custom title from rename; derived from the first user message when absent. */
	readonly title?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly providerId: string;
	readonly providerName: string;
	readonly model: string;
	readonly kind: string;
	readonly host?: string;
	readonly entries: ReadonlyArray<ConversationEntry>;
	readonly usage?: ConversationUsage;
}

export type ConversationParseResult =
	| { readonly ok: true; readonly value: ConversationRecordV1 }
	| { readonly ok: false; readonly reason: string };

export interface RetentionItem {
	readonly id: string;
	readonly updatedAt: string;
	/** Serialized size in characters. */
	readonly size: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function safeText(value: unknown, max: number): string {
	return typeof value === 'string' ? value.slice(0, max) : '';
}

function safeNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageOf(value: unknown): ConversationUsage | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const inputTokens = safeNumber(value.inputTokens);
	const outputTokens = safeNumber(value.outputTokens);
	if (inputTokens === undefined && outputTokens === undefined) {
		return undefined;
	}
	return {
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {})
	};
}

function addUsage(total: ConversationUsage | undefined, next: ConversationUsage | undefined): ConversationUsage | undefined {
	if (!next) {
		return total;
	}
	const inputTokens = (total?.inputTokens ?? 0) + (next.inputTokens ?? 0);
	const outputTokens = (total?.outputTokens ?? 0) + (next.outputTokens ?? 0);
	return {
		...(inputTokens > 0 ? { inputTokens } : {}),
		...(outputTokens > 0 ? { outputTokens } : {})
	};
}

export function isSafeConversationId(value: string): boolean {
	return /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

export function createConversationId(now = Date.now(), random = Math.random): string {
	return `${now.toString(36)}-${Math.floor(random() * 0xffffffff).toString(36)}`;
}

export function titleFromEntries(entries: ReadonlyArray<ConversationEntry>): string {
	const first = entries.find(entry => entry.kind === 'user' && entry.text.trim().length > 0);
	if (!first || first.kind !== 'user') {
		return DEFAULT_HISTORY_TITLE;
	}
	const singleLine = first.text.replace(/\s+/g, ' ').trim();
	return singleLine.length > MAX_TITLE_CHARS ? `${singleLine.slice(0, MAX_TITLE_CHARS - 1)}…` : singleLine || DEFAULT_HISTORY_TITLE;
}

function storedAttachments(entry: Extract<ConversationEntry, { kind: 'user' }>): { attachments: StoredAttachment[]; hadSensitive: boolean } {
	const attachments: StoredAttachment[] = [];
	let hadSensitive = entry.hadSensitiveAttachment === true;
	for (const attachment of entry.attachments ?? []) {
		if (!attachment || typeof attachment.path !== 'string' || typeof attachment.size !== 'number' || !Number.isFinite(attachment.size)) {
			continue;
		}
		if ((attachment as StoredAttachment & { sensitive?: boolean }).sensitive) {
			hadSensitive = true;
			continue;
		}
		if (attachments.length >= MAX_STORED_ATTACHMENTS) {
			continue;
		}
		attachments.push({ path: attachment.path.slice(0, 500), size: Math.max(0, Math.floor(attachment.size)) });
	}
	return { attachments, hadSensitive };
}

function storedToolArgs(name: string, args: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(args.length > 0 ? args : '{}');
	} catch {
		return scrubSecrets(safeText(args, MAX_STORED_ARGS_CHARS));
	}
	if (!isObject(parsed)) {
		return scrubSecrets(safeText(args, MAX_STORED_ARGS_CHARS));
	}
	if (name === 'edit_file') {
		return JSON.stringify({
			path: scrubSecrets(safeText(parsed.path, 1000)),
			editCount: Array.isArray(parsed.edits) ? parsed.edits.length : 0
		});
	}
	if (name === 'write_file') {
		return JSON.stringify({
			path: scrubSecrets(safeText(parsed.path, 1000)),
			contentChars: typeof parsed.content === 'string' ? parsed.content.length : 0
		});
	}
	return scrubSecrets(safeText(args, MAX_STORED_ARGS_CHARS));
}

function storedToolEntry(entry: Extract<ConversationEntry, { kind: 'tool' }>): ConversationEntry {
	const name = scrubSecrets(safeText(entry.name, 200));
	return {
		kind: 'tool',
		name,
		args: storedToolArgs(name, entry.args),
		summary: scrubSecrets(safeText(entry.summary, MAX_STORED_SUMMARY_CHARS)),
		isError: entry.isError === true,
		...(entry.sensitive ? { sensitive: true } : {})
	};
}

function storedChangeEntry(entry: Extract<ConversationEntry, { kind: 'change' }>): ConversationEntry {
	return {
		kind: 'change',
		id: safeText(entry.id, MAX_ID_CHARS),
		path: scrubSecrets(safeText(entry.path, 1000)),
		summary: scrubSecrets(safeText(entry.summary, MAX_STORED_SUMMARY_CHARS)),
		canRevert: false,
		undoUnavailable: true
	};
}

/**
 * Reduce live entries to the safe, display-only shape written to disk.
 * - A turn that read a sensitive file or attached a sensitive file keeps the
 *   user's typed text but replaces assistant text with a marker.
 * - Change cards keep only path and summary (no diff).
 * - Tool entries keep name, bounded arguments, and a summary (no result body
 *   and no command output).
 * - All strings pass the best-effort scrubber.
 */
export function buildConversationRecord(input: BuildConversationInput, scrub: (text: string) => string = scrubSecrets): ConversationRecordV1 {
	const entries: ConversationEntry[] = [];
	let turnSensitive = false;
	let usage: ConversationUsage | undefined;

	for (const entry of input.entries) {
		if (entry.kind === 'user') {
			const stored = storedAttachments(entry);
			turnSensitive = stored.hadSensitive;
			entries.push({
				kind: 'user',
				text: scrub(safeText(entry.text, MAX_STORED_TEXT_CHARS)),
				...(stored.attachments.length > 0 ? { attachments: stored.attachments } : {}),
				...(stored.hadSensitive ? { hadSensitiveAttachment: true } : {})
			});
			continue;
		}
		if (entry.kind === 'assistant') {
			usage = addUsage(usage, entry.usage);
			entries.push({
				kind: 'assistant',
				text: turnSensitive
					? SENSITIVE_TURN_MARKER
					: scrub(safeText(entry.text, MAX_STORED_TEXT_CHARS)),
				...(entry.usage ? { usage: entry.usage } : {})
			});
			continue;
		}
		if (entry.kind === 'tool') {
			if (entry.sensitive) {
				turnSensitive = true;
			}
			entries.push(storedToolEntry(entry));
			continue;
		}
		if (entry.kind === 'change') {
			entries.push(storedChangeEntry(entry));
			continue;
		}
		entries.push({ kind: 'notice', text: scrub(safeText(entry.text, MAX_STORED_TEXT_CHARS)) });
	}

	const totalUsage = addUsage(usage, input.usage);
	return {
		version: HISTORY_VERSION,
		id: input.id,
		title: scrub(input.title ?? titleFromEntries(input.entries)),
		createdAt: input.createdAt,
		updatedAt: input.updatedAt,
		provider: {
			providerId: scrub(safeText(input.providerId, 200)),
			providerName: scrub(safeText(input.providerName, 200)),
			model: scrub(safeText(input.model, 200)),
			kind: scrub(safeText(input.kind, 50)),
			...(input.host ? { host: scrub(safeText(input.host, 500)) } : {})
		},
		...(totalUsage ? { usage: totalUsage } : {}),
		entries
	};
}

function parseAttachments(raw: unknown): StoredAttachment[] | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (!Array.isArray(raw) || raw.length > MAX_STORED_ATTACHMENTS) {
		return undefined;
	}
	const attachments: StoredAttachment[] = [];
	for (const item of raw) {
		if (!isObject(item) || typeof item.path !== 'string' || !boundedString(item.path, 500)
			|| typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0) {
			return undefined;
		}
		attachments.push({ path: item.path, size: item.size });
	}
	return attachments;
}

function parseEntry(raw: unknown): ConversationEntry | undefined {
	if (!isObject(raw) || typeof raw.kind !== 'string') {
		return undefined;
	}
	if (raw.kind === 'tool') {
		if (!boundedString(raw.name, 200) || typeof raw.args !== 'string' || raw.args.length > MAX_STORED_ARGS_CHARS
			|| typeof raw.summary !== 'string' || raw.summary.length > MAX_STORED_SUMMARY_CHARS
			|| typeof raw.isError !== 'boolean') {
			return undefined;
		}
		if (raw.sensitive !== undefined && typeof raw.sensitive !== 'boolean') {
			return undefined;
		}
		return {
			kind: 'tool', name: raw.name, args: raw.args, summary: raw.summary, isError: raw.isError,
			...(raw.sensitive === true ? { sensitive: true } : {})
		};
	}
	if (raw.kind === 'change') {
		if (!boundedString(raw.id, MAX_ID_CHARS) || typeof raw.path !== 'string' || raw.path.length > 1000
			|| typeof raw.summary !== 'string' || raw.summary.length > MAX_STORED_SUMMARY_CHARS) {
			return undefined;
		}
		return { kind: 'change', id: raw.id, path: raw.path, summary: raw.summary, canRevert: false, undoUnavailable: true };
	}
	if (typeof raw.text !== 'string' || raw.text.length > MAX_STORED_TEXT_CHARS) {
		return undefined;
	}
	if (raw.kind === 'assistant') {
		const usage = usageOf(raw.usage);
		return { kind: 'assistant', text: raw.text, ...(usage ? { usage } : {}) };
	}
	if (raw.kind === 'user') {
		const attachments = parseAttachments(raw.attachments);
		if (raw.attachments !== undefined && !attachments) {
			return undefined;
		}
		if (raw.hadSensitiveAttachment !== undefined && typeof raw.hadSensitiveAttachment !== 'boolean') {
			return undefined;
		}
		return {
			kind: 'user', text: raw.text,
			...(attachments && attachments.length > 0 ? { attachments } : {}),
			...(raw.hadSensitiveAttachment === true ? { hadSensitiveAttachment: true } : {})
		};
	}
	if (raw.kind === 'notice') {
		return { kind: 'notice', text: raw.text };
	}
	return undefined;
}

/** Validate an untrusted parsed history file. Unknown or malformed data is skipped. */
export function parseConversationRecord(raw: unknown): ConversationParseResult {
	if (!isObject(raw)) {
		return { ok: false, reason: 'history file must be a JSON object' };
	}
	if (raw.version !== HISTORY_VERSION) {
		return { ok: false, reason: `unsupported history version ${String(raw.version)}` };
	}
	if (!boundedString(raw.id, MAX_ID_CHARS) || !isSafeConversationId(raw.id)) {
		return { ok: false, reason: 'invalid conversation id' };
	}
	if (typeof raw.title !== 'string' || raw.title.length > MAX_TITLE_CHARS + 1) {
		return { ok: false, reason: 'invalid title' };
	}
	if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string'
		|| raw.createdAt.length > 40 || raw.updatedAt.length > 40) {
		return { ok: false, reason: 'invalid timestamps' };
	}
	const providerRaw = raw.provider;
	if (!isObject(providerRaw)
		|| !boundedString(providerRaw.providerId, 200)
		|| !boundedString(providerRaw.providerName, 200)
		|| !boundedString(providerRaw.model, 200)
		|| !boundedString(providerRaw.kind, 50)
		|| (providerRaw.host !== undefined && (typeof providerRaw.host !== 'string' || providerRaw.host.length > 500))) {
		return { ok: false, reason: 'invalid provider identity' };
	}
	if (!Array.isArray(raw.entries) || raw.entries.length > MAX_CONVERSATION_ENTRIES) {
		return { ok: false, reason: 'invalid entries' };
	}
	const entries: ConversationEntry[] = [];
	for (const item of raw.entries) {
		const entry = parseEntry(item);
		if (!entry) {
			return { ok: false, reason: 'invalid entry' };
		}
		entries.push(entry);
	}
	const usage = usageOf(raw.usage);
	return {
		ok: true,
		value: {
			version: HISTORY_VERSION,
			id: raw.id,
			title: raw.title,
			createdAt: raw.createdAt,
			updatedAt: raw.updatedAt,
			provider: {
				providerId: providerRaw.providerId,
				providerName: providerRaw.providerName,
				model: providerRaw.model,
				kind: providerRaw.kind,
				...(providerRaw.host !== undefined ? { host: providerRaw.host } : {})
			},
			...(usage ? { usage } : {}),
			entries
		}
	};
}

/** Parse untrusted file text. Oversized, invalid, or corrupt files are skipped. */
export function parseConversationText(text: string): ConversationParseResult {
	if (text.length > MAX_HISTORY_FILE_CHARS) {
		return { ok: false, reason: 'history file is too large' };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, reason: 'history file is not valid JSON' };
	}
	return parseConversationRecord(raw);
}

/** Serialize with LF line endings, regardless of platform. */
export function serializeConversation(record: ConversationRecordV1): string {
	return JSON.stringify(record, null, 2).replace(/\r\n/g, '\n');
}

/** Oldest-first retention. Returns ids to delete; always keeps at least the newest record. */
export function planRetention(items: ReadonlyArray<RetentionItem>, maxCount = MAX_CONVERSATIONS, maxTotalChars = MAX_HISTORY_TOTAL_CHARS): string[] {
	const sorted = [...items].sort((left, right) => {
		const leftTime = Date.parse(left.updatedAt);
		const rightTime = Date.parse(right.updatedAt);
		return (Number.isFinite(leftTime) ? leftTime : 0) - (Number.isFinite(rightTime) ? rightTime : 0);
	});
	let count = sorted.length;
	let total = sorted.reduce((sum, item) => sum + Math.max(0, item.size), 0);
	const remove: string[] = [];
	for (const item of sorted) {
		if (count <= maxCount && total <= maxTotalChars) {
			break;
		}
		if (count <= 1) {
			break;
		}
		remove.push(item.id);
		count--;
		total -= Math.max(0, item.size);
	}
	return remove;
}

/** True when the stored provider would send earlier messages somewhere new. */
export function providerIdentityDiffers(stored: StoredProviderIdentity, current: { readonly kind: string; readonly host?: string }): boolean {
	return stored.kind !== current.kind || (stored.host ?? '') !== (current.host ?? '');
}
