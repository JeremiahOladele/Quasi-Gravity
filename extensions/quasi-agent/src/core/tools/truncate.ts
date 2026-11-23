/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const TRUNCATION_MARKER = '\n[output truncated]';
export const HISTORY_OMITTED_MARKER = '[older result omitted]';

export interface TruncateResult {
	readonly text: string;
	readonly truncated: boolean;
}

/** Truncate to `maxChars` code units and append a clear marker. */
export function truncateText(text: string, maxChars: number): TruncateResult {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) {
		return { text, truncated: false };
	}
	return { text: text.slice(0, limit) + TRUNCATION_MARKER, truncated: true };
}

/**
 * Keep both the head and the tail of a long result, with a marker in the
 * middle. Used for command output where the end (errors, summaries) matters as
 * much as the start.
 */
export function truncateHeadTail(text: string, maxChars: number, tailRatio = 0.35): TruncateResult {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) {
		return { text, truncated: false };
	}
	if (limit === 0) {
		return { text: TRUNCATION_MARKER, truncated: true };
	}
	const tailChars = Math.min(limit, Math.max(0, Math.floor(limit * tailRatio)));
	const headChars = Math.max(0, limit - tailChars);
	const omitted = text.length - headChars - tailChars;
	const marker = `\n[output truncated: ${omitted} characters omitted]\n`;
	return {
		text: text.slice(0, headChars) + marker + text.slice(text.length - tailChars),
		truncated: true
	};
}

/** Total character count of message contents (used for the history budget). */
export function totalContentLength(messages: ReadonlyArray<{ readonly content: string }>): number {
	let total = 0;
	for (const message of messages) {
		total += message.content.length;
	}
	return total;
}
