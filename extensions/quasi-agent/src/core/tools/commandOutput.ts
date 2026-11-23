/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MAX_COMMAND_OUTPUT_CHARS } from '../commandRunner';
import { truncateHeadTail, TruncateResult } from './truncate';

/** Strip CSI, OSC, and other common terminal escape sequences. */
export function stripAnsi(text: string): string {
	return text
		// OSC: ESC ] ... BEL or ESC \
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
		// CSI: ESC [ parameters final
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
		// Other two-character escapes: ESC @ through ESC _
		.replace(/\u001b[@-_]/g, '')
		// C1 CSI
		.replace(/\u009b[0-?]*[ -/]*[@-~]/g, '');
}

/**
 * Decode captured bytes. UTF-8 with replacement is the default. On Windows,
 * an invalid UTF-8 stream is retried as windows-1252 because many console
 * programs still emit an OEM/ANSI code page. CP437/CP850/CP932 are not
 * representable with TextDecoder; output from those pages may be lossy, but a
 * command never fails because of encoding.
 */
export function decodeCommandOutput(bytes: Uint8Array, platform: string): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		if (platform === 'win32') {
			try {
				return new TextDecoder('windows-1252').decode(bytes);
			} catch {
				// fall through to replacement decoding
			}
		}
		return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
	}
}

export function sanitizeCommandOutput(text: string, maxChars = MAX_COMMAND_OUTPUT_CHARS): TruncateResult {
	return truncateHeadTail(stripAnsi(text), maxChars);
}
