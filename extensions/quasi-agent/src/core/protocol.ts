/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { AttachmentSummary, MAX_ATTACHMENTS } from './attachments';
import { InstructionNoticeFile } from './instructions';
import { MarkdownBlock, isAllowedLink, validateMarkdownBlocks } from './markdown';
import { ConversationEntry } from './messages';

const MAX_TEXT_LENGTH = 100_000;
const MAX_ID_LENGTH = 200;
const MAX_BLOCK_INDEX = 100_000;
const MAX_DIFF_LENGTH = 20_000;

export type HostErrorKind = 'no-model' | 'key-rejected' | 'offline' | 'rate-limited' | 'provider-error';

/** Frames the webview may send to the host. No ids, URLs, or keys. */
export type WebviewToHost =
	| { readonly type: 'ready' }
	| { readonly type: 'send'; readonly text: string }
	| { readonly type: 'stop' }
	| { readonly type: 'newChat' }
	| { readonly type: 'addProvider' }
	| { readonly type: 'setApiKey' }
	| { readonly type: 'approvalResponse'; readonly id: string; readonly approved: boolean }
	| { readonly type: 'copy'; readonly messageId: string; readonly blockIndex: number }
	| { readonly type: 'openLink'; readonly url: string }
	| { readonly type: 'openDiff'; readonly id: string }
	| { readonly type: 'revertChange'; readonly id: string }
	| { readonly type: 'revertAll' }
	| { readonly type: 'addCurrentFile' }
	| { readonly type: 'addSelection' }
	| { readonly type: 'removeAttachment'; readonly id: string }
	| { readonly type: 'togglePinAttachment'; readonly id: string }
	| { readonly type: 'refreshAttachment'; readonly id: string }
	| { readonly type: 'openHistory' }
	| { readonly type: 'continue' }
	| { readonly type: 'previewInstructions' };

/** Frames the host may send to the webview. Never carries raw errors or secrets. */
export type HostToWebview =
	| { readonly type: 'history'; readonly entries: ReadonlyArray<ConversationEntry> }
	| { readonly type: 'state'; readonly active?: { readonly providerName: string; readonly model: string }; readonly streaming: boolean }
	| { readonly type: 'assistantMarkdown'; readonly messageId: string; readonly blocks: ReadonlyArray<MarkdownBlock> }
	| { readonly type: 'assistantDone'; readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number } }
	| { readonly type: 'assistantError'; readonly kind: HostErrorKind; readonly message: string }
	| { readonly type: 'toolCall'; readonly name: string; readonly arguments: string }
	| { readonly type: 'toolResult'; readonly name: string; readonly summary: string; readonly isError: boolean }
	| { readonly type: 'approvalRequest'; readonly id: string; readonly toolName: string; readonly reason: ApprovalReason; readonly detail: string; readonly diff?: string; readonly commandDisplay?: string; readonly cwdDisplay?: string; readonly shellLabel?: string; readonly warnings?: ReadonlyArray<string>; readonly envDisplay?: ReadonlyArray<string> }
	| { readonly type: 'commandStart'; readonly id: string; readonly commandDisplay: string; readonly cwdDisplay: string; readonly shellLabel: string; readonly warnings: ReadonlyArray<string>; readonly envDisplay: ReadonlyArray<string> }
	| { readonly type: 'commandResult'; readonly id: string; readonly exitCode: number | null; readonly durationMs: number; readonly output: string; readonly truncated: boolean; readonly timedOut: boolean; readonly cancelled: boolean }
	| { readonly type: 'approvalResolved'; readonly id: string; readonly approved: boolean }
	| { readonly type: 'change'; readonly id: string; readonly path: string; readonly summary: string; readonly diff: string; readonly diffTruncated: boolean; readonly canRevert: boolean }
	| { readonly type: 'changeReverted'; readonly id: string }
	| { readonly type: 'changesReverted' }
	| { readonly type: 'undoState'; readonly canRevertAll: boolean }
	| { readonly type: 'notice'; readonly text: string }
	| { readonly type: 'attachments'; readonly attachments: ReadonlyArray<AttachmentSummary> }
	| { readonly type: 'projectInstructions'; readonly files: ReadonlyArray<InstructionNoticeFile> }
	| { readonly type: 'usage'; readonly reply?: { readonly inputTokens?: number; readonly outputTokens?: number }; readonly total?: { readonly inputTokens?: number; readonly outputTokens?: number }; readonly contextLength?: number; readonly contextFill?: number }
	| { readonly type: 'capReached'; readonly maxIterations: number }
	| { readonly type: 'cleared' }
	| { readonly type: 'busy'; readonly value: boolean };

export type ApprovalReason = 'sensitive-file' | 'outside-workspace' | 'protected-path' | 'delete' | 'bulk-change' | 'destructive-write' | 'command';

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH;
}

const COMMAND_WARNINGS: ReadonlySet<string> = new Set(['control', 'newline', 'tab', 'non-ascii', 'bidi', 'zero-width']);

function parseWarnings(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== 'string' || !COMMAND_WARNINGS.has(entry)) {
			return undefined;
		}
		out.push(entry);
	}
	return out;
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const out: string[] = [];
	for (const entry of value) {
		if (!isBoundedString(entry)) {
			return undefined;
		}
		out.push(entry);
	}
	return out;
}

export function parseWebviewToHost(raw: unknown): WebviewToHost | undefined {
	if (!isObject(raw) || typeof raw.type !== 'string') {
		return undefined;
	}
	switch (raw.type) {
		case 'ready':
		case 'stop':
		case 'newChat':
		case 'addProvider':
		case 'setApiKey':
		case 'addCurrentFile':
		case 'addSelection':
		case 'openHistory':
		case 'continue':
		case 'previewInstructions':
			return { type: raw.type };
		case 'send':
			if (typeof raw.text !== 'string' || raw.text.length === 0 || raw.text.length > MAX_TEXT_LENGTH) {
				return undefined;
			}
			return { type: 'send', text: raw.text };
		case 'approvalResponse':
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH && typeof raw.approved === 'boolean') {
				return { type: 'approvalResponse', id: raw.id, approved: raw.approved };
			}
			return undefined;
		case 'copy':
			if (typeof raw.messageId === 'string' && raw.messageId.length > 0 && raw.messageId.length <= MAX_ID_LENGTH
				&& typeof raw.blockIndex === 'number' && Number.isInteger(raw.blockIndex) && raw.blockIndex >= 0 && raw.blockIndex <= MAX_BLOCK_INDEX) {
				return { type: 'copy', messageId: raw.messageId, blockIndex: raw.blockIndex };
			}
			return undefined;
		case 'openLink':
			if (typeof raw.url === 'string' && isAllowedLink(raw.url)) {
				return { type: 'openLink', url: raw.url.trim() };
			}
			return undefined;
		case 'removeAttachment':
		case 'togglePinAttachment':
		case 'refreshAttachment':
		case 'openDiff':
		case 'revertChange':
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH) {
				return { type: raw.type, id: raw.id };
			}
			return undefined;
		case 'revertAll':
			return { type: 'revertAll' };
		default:
			return undefined;
	}
}

function parseStoredAttachments(raw: unknown): Array<{ path: string; size: number }> | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (!Array.isArray(raw) || raw.length > 20) {
		return undefined;
	}
	const attachments: Array<{ path: string; size: number }> = [];
	for (const item of raw) {
		if (!isObject(item) || typeof item.path !== 'string' || item.path.length === 0 || item.path.length > 500
			|| typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0) {
			return undefined;
		}
		attachments.push({ path: item.path, size: item.size });
	}
	return attachments;
}

function parseUsage(raw: unknown): { inputTokens?: number; outputTokens?: number } | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (!isObject(raw)) {
		return undefined;
	}
	const inputTokens = typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens) && raw.inputTokens >= 0 ? raw.inputTokens : undefined;
	const outputTokens = typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens) && raw.outputTokens >= 0 ? raw.outputTokens : undefined;
	if (inputTokens === undefined && outputTokens === undefined) {
		return undefined;
	}
	return {
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {})
	};
}

function parseEntry(raw: unknown): ConversationEntry | undefined {
	if (!isObject(raw)) {
		return undefined;
	}
	if (raw.kind === 'tool') {
		if (isBoundedString(raw.name) && isBoundedString(raw.args) && isBoundedString(raw.summary) && typeof raw.isError === 'boolean') {
			return { kind: 'tool', name: raw.name, args: raw.args, summary: raw.summary, isError: raw.isError };
		}
		return undefined;
	}
	if (raw.kind === 'change') {
		if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH
			&& typeof raw.path === 'string' && raw.path.length > 0 && raw.path.length <= 1000
			&& isBoundedString(raw.summary)
			&& typeof raw.canRevert === 'boolean') {
			let diff: string | undefined;
			if (raw.diff !== undefined) {
				if (typeof raw.diff !== 'string' || raw.diff.length > MAX_DIFF_LENGTH) {
					return undefined;
				}
				diff = raw.diff;
			}
			return {
				kind: 'change', id: raw.id, path: raw.path, summary: raw.summary, canRevert: raw.canRevert,
				...(diff !== undefined ? { diff } : {}),
				...(typeof raw.diffTruncated === 'boolean' ? { diffTruncated: raw.diffTruncated } : {}),
				...(raw.undoUnavailable === true ? { undoUnavailable: true } : {})
			};
		}
		return undefined;
	}
	if (!isBoundedString(raw.text)) {
		return undefined;
	}
	if (raw.kind === 'assistant') {
		let blocks: MarkdownBlock[] | undefined;
		if (raw.blocks !== undefined) {
			blocks = validateMarkdownBlocks(raw.blocks);
			if (!blocks) {
				return undefined;
			}
		}
		const id = typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH ? raw.id : undefined;
		const usage = parseUsage(raw.usage);
		return { kind: 'assistant', text: raw.text, ...(id ? { id } : {}), ...(blocks ? { blocks } : {}), ...(usage ? { usage } : {}) };
	}
	if (raw.kind === 'user') {
		const attachments = parseStoredAttachments(raw.attachments);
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

function parseEntries(raw: unknown): ConversationEntry[] | undefined {
	if (!Array.isArray(raw)) {
		return undefined;
	}
	const entries: ConversationEntry[] = [];
	for (const item of raw) {
		const entry = parseEntry(item);
		if (!entry) {
			return undefined;
		}
		entries.push(entry);
	}
	return entries;
}

function parseAttachments(raw: unknown): AttachmentSummary[] | undefined {
	if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) {
		return undefined;
	}
	const attachments: AttachmentSummary[] = [];
	for (const item of raw) {
		if (!isObject(item)
			|| typeof item.id !== 'string' || item.id.length === 0 || item.id.length > MAX_ID_LENGTH
			|| typeof item.path !== 'string' || item.path.length === 0 || item.path.length > 500
			|| typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0
			|| typeof item.snapshotTime !== 'string' || item.snapshotTime.length > 50
			|| typeof item.sensitive !== 'boolean'
			|| typeof item.truncated !== 'boolean'
			|| typeof item.pinned !== 'boolean') {
			return undefined;
		}
		const startLine = item.startLine === undefined ? undefined : item.startLine;
		const endLine = item.endLine === undefined ? undefined : item.endLine;
		if ((startLine !== undefined && (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1))
			|| (endLine !== undefined && (typeof endLine !== 'number' || !Number.isInteger(endLine) || endLine < 1))
			|| ((startLine === undefined) !== (endLine === undefined))) {
			return undefined;
		}
		attachments.push({
			id: item.id, path: item.path, size: item.size,
			...(startLine !== undefined ? { startLine, endLine } : {}),
			snapshotTime: item.snapshotTime,
			sensitive: item.sensitive, truncated: item.truncated, pinned: item.pinned
		});
	}
	return attachments;
}

function parseInstructionFiles(raw: unknown): InstructionNoticeFile[] | undefined {
	if (!Array.isArray(raw) || raw.length > 2) {
		return undefined;
	}
	const files: InstructionNoticeFile[] = [];
	for (const item of raw) {
		if (!isObject(item)
			|| typeof item.name !== 'string' || item.name.length === 0 || item.name.length > 200
			|| typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0
			|| typeof item.truncated !== 'boolean') {
			return undefined;
		}
		files.push({ name: item.name, size: item.size, truncated: item.truncated });
	}
	return files;
}

export function parseHostToWebview(raw: unknown): HostToWebview | undefined {
	if (!isObject(raw) || typeof raw.type !== 'string') {
		return undefined;
	}
	switch (raw.type) {
		case 'history': {
			const entries = parseEntries(raw.entries);
			return entries ? { type: 'history', entries } : undefined;
		}
		case 'state': {
			if (typeof raw.streaming !== 'boolean') {
				return undefined;
			}
			if (raw.active === undefined) {
				return { type: 'state', streaming: raw.streaming };
			}
			if (isObject(raw.active) && isBoundedString(raw.active.providerName) && isBoundedString(raw.active.model)) {
				return { type: 'state', streaming: raw.streaming, active: { providerName: raw.active.providerName, model: raw.active.model } };
			}
			return undefined;
		}
		case 'assistantMarkdown': {
			if (typeof raw.messageId !== 'string' || raw.messageId.length === 0 || raw.messageId.length > MAX_ID_LENGTH) {
				return undefined;
			}
			const blocks = validateMarkdownBlocks(raw.blocks);
			return blocks ? { type: 'assistantMarkdown', messageId: raw.messageId, blocks } : undefined;
		}
		case 'assistantDone': {
			if (raw.usage === undefined) {
				return { type: 'assistantDone' };
			}
			if (!isObject(raw.usage)) {
				return undefined;
			}
			const inputTokens = typeof raw.usage.inputTokens === 'number' ? raw.usage.inputTokens : undefined;
			const outputTokens = typeof raw.usage.outputTokens === 'number' ? raw.usage.outputTokens : undefined;
			return { type: 'assistantDone', usage: { inputTokens, outputTokens } };
		}
		case 'assistantError': {
			const kinds: ReadonlyArray<HostErrorKind> = ['no-model', 'key-rejected', 'offline', 'rate-limited', 'provider-error'];
			if (typeof raw.kind === 'string' && (kinds as ReadonlyArray<string>).includes(raw.kind) && isBoundedString(raw.message)) {
				return { type: 'assistantError', kind: raw.kind as HostErrorKind, message: raw.message };
			}
			return undefined;
		}
		case 'toolCall':
			if (typeof raw.name === 'string' && raw.name.length > 0 && isBoundedString(raw.name) && isBoundedString(raw.arguments)) {
				return { type: 'toolCall', name: raw.name, arguments: raw.arguments };
			}
			return undefined;
		case 'toolResult':
			if (isBoundedString(raw.name) && isBoundedString(raw.summary) && typeof raw.isError === 'boolean') {
				return { type: 'toolResult', name: raw.name, summary: raw.summary, isError: raw.isError };
			}
			return undefined;
		case 'approvalRequest': {
			const reasons: ReadonlyArray<ApprovalReason> = ['sensitive-file', 'outside-workspace', 'protected-path', 'delete', 'bulk-change', 'destructive-write', 'command'];
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 200
				&& isBoundedString(raw.toolName)
				&& typeof raw.reason === 'string' && (reasons as ReadonlyArray<string>).includes(raw.reason)
				&& isBoundedString(raw.detail)) {
				let diff: string | undefined;
				if (raw.diff !== undefined) {
					if (typeof raw.diff !== 'string' || raw.diff.length > MAX_DIFF_LENGTH) {
						return undefined;
					}
					diff = raw.diff;
				}
				const commandDisplay = raw.commandDisplay === undefined ? undefined : (isBoundedString(raw.commandDisplay) ? raw.commandDisplay : undefined);
				const cwdDisplay = raw.cwdDisplay === undefined ? undefined : (isBoundedString(raw.cwdDisplay) ? raw.cwdDisplay : undefined);
				const shellLabel = raw.shellLabel === undefined ? undefined : (isBoundedString(raw.shellLabel) ? raw.shellLabel : undefined);
				const warnings = raw.warnings === undefined ? undefined : parseWarnings(raw.warnings);
				const envDisplay = raw.envDisplay === undefined ? undefined : parseStringArray(raw.envDisplay);
				if ((raw.commandDisplay !== undefined && commandDisplay === undefined)
					|| (raw.warnings !== undefined && warnings === undefined)
					|| (raw.envDisplay !== undefined && envDisplay === undefined)) {
					return undefined;
				}
				return {
					type: 'approvalRequest', id: raw.id, toolName: raw.toolName, reason: raw.reason as ApprovalReason, detail: raw.detail,
					...(diff !== undefined ? { diff } : {}),
					...(commandDisplay !== undefined ? { commandDisplay } : {}),
					...(cwdDisplay !== undefined ? { cwdDisplay } : {}),
					...(shellLabel !== undefined ? { shellLabel } : {}),
					...(warnings !== undefined ? { warnings } : {}),
					...(envDisplay !== undefined ? { envDisplay } : {})
				};
			}
			return undefined;
		}
		case 'commandStart': {
			const warnings = parseWarnings(raw.warnings);
			const envDisplay = parseStringArray(raw.envDisplay);
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH
				&& isBoundedString(raw.commandDisplay)
				&& isBoundedString(raw.cwdDisplay)
				&& isBoundedString(raw.shellLabel)
				&& warnings !== undefined && envDisplay !== undefined) {
				return { type: 'commandStart', id: raw.id, commandDisplay: raw.commandDisplay, cwdDisplay: raw.cwdDisplay, shellLabel: raw.shellLabel, warnings, envDisplay };
			}
			return undefined;
		}
		case 'commandResult': {
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH
				&& (raw.exitCode === null || (typeof raw.exitCode === 'number' && Number.isInteger(raw.exitCode)))
				&& typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
				&& isBoundedString(raw.output)
				&& typeof raw.truncated === 'boolean'
				&& typeof raw.timedOut === 'boolean'
				&& typeof raw.cancelled === 'boolean') {
				return { type: 'commandResult', id: raw.id, exitCode: raw.exitCode as number | null, durationMs: raw.durationMs, output: raw.output, truncated: raw.truncated, timedOut: raw.timedOut, cancelled: raw.cancelled };
			}
			return undefined;
		}
		case 'change': {
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH
				&& isBoundedString(raw.path)
				&& isBoundedString(raw.summary)
				&& typeof raw.diff === 'string' && raw.diff.length <= MAX_DIFF_LENGTH
				&& typeof raw.diffTruncated === 'boolean'
				&& typeof raw.canRevert === 'boolean') {
				return { type: 'change', id: raw.id, path: raw.path, summary: raw.summary, diff: raw.diff, diffTruncated: raw.diffTruncated, canRevert: raw.canRevert };
			}
			return undefined;
		}
		case 'changeReverted':
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_LENGTH) {
				return { type: 'changeReverted', id: raw.id };
			}
			return undefined;
		case 'changesReverted':
			return { type: 'changesReverted' };
		case 'undoState':
			return typeof raw.canRevertAll === 'boolean' ? { type: 'undoState', canRevertAll: raw.canRevertAll } : undefined;
		case 'approvalResolved':
			if (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 200 && typeof raw.approved === 'boolean') {
				return { type: 'approvalResolved', id: raw.id, approved: raw.approved };
			}
			return undefined;
		case 'notice':
			return isBoundedString(raw.text) ? { type: 'notice', text: raw.text } : undefined;
		case 'attachments': {
			const attachments = parseAttachments(raw.attachments);
			return attachments ? { type: 'attachments', attachments } : undefined;
		}
		case 'projectInstructions': {
			const files = parseInstructionFiles(raw.files);
			return files ? { type: 'projectInstructions', files } : undefined;
		}
		case 'usage': {
			const reply = parseUsage(raw.reply);
			const total = parseUsage(raw.total);
			if ((raw.reply !== undefined && !reply) || (raw.total !== undefined && !total)) {
				return undefined;
			}
			const contextLength = typeof raw.contextLength === 'number' && Number.isFinite(raw.contextLength) && raw.contextLength > 0 ? raw.contextLength : undefined;
			const contextFill = typeof raw.contextFill === 'number' && Number.isFinite(raw.contextFill) && raw.contextFill >= 0 ? raw.contextFill : undefined;
			if ((raw.contextLength !== undefined && contextLength === undefined) || (raw.contextFill !== undefined && contextFill === undefined)) {
				return undefined;
			}
			return {
				type: 'usage',
				...(reply ? { reply } : {}),
				...(total ? { total } : {}),
				...(contextLength !== undefined ? { contextLength } : {}),
				...(contextFill !== undefined ? { contextFill } : {})
			};
		}
		case 'capReached':
			return typeof raw.maxIterations === 'number' && Number.isInteger(raw.maxIterations) && raw.maxIterations >= 1 && raw.maxIterations <= 100
				? { type: 'capReached', maxIterations: raw.maxIterations }
				: undefined;
		case 'cleared':
			return { type: 'cleared' };
		case 'busy':
			return typeof raw.value === 'boolean' ? { type: 'busy', value: raw.value } : undefined;
		default:
			return undefined;
	}
}
