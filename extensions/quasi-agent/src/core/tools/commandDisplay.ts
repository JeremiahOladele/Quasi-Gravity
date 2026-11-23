/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Make command text safe and unambiguous to display. The approval card must
 * never hide a newline, tab, control character, look-alike Unicode character,
 * bidi control, or zero-width character.
 */

const BIDI_CONTROLS: ReadonlySet<number> = new Set([
	0x061c,
	0x200e, 0x200f,
	0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
	0x2066, 0x2067, 0x2068, 0x2069,
]);

const ZERO_WIDTH: ReadonlySet<number> = new Set([
	0x200b, 0x200c, 0x200d,
	0x2060,
	0xfeff,
]);

export type CommandWarning = 'control' | 'newline' | 'tab' | 'non-ascii' | 'bidi' | 'zero-width';

export interface CommandTextAnalysis {
	readonly warnings: ReadonlyArray<CommandWarning>;
	/** A single-line, fully escaped representation (never truncated). */
	readonly display: string;
}

function hex(codePoint: number, width: number): string {
	return codePoint.toString(16).toUpperCase().padStart(width, '0');
}

function escapeCodePoint(codePoint: number, char: string): string {
	if (char === '\n') {
		return '\\n';
	}
	if (char === '\r') {
		return '\\r';
	}
	if (char === '\t') {
		return '\\t';
	}
	if (BIDI_CONTROLS.has(codePoint) || ZERO_WIDTH.has(codePoint)) {
		return codePoint <= 0xffff ? `\\u${hex(codePoint, 4)}` : `\\u{${hex(codePoint, 6)}}`;
	}
	if (codePoint < 0x20 || codePoint === 0x7f) {
		return `\\u${hex(codePoint, 4)}`;
	}
	if (codePoint > 0x7e) {
		return codePoint <= 0xffff ? `\\u${hex(codePoint, 4)}` : `\\u{${hex(codePoint, 6)}}`;
	}
	return char;
}

export function analyzeCommandText(value: string): CommandTextAnalysis {
	const warnings = new Set<CommandWarning>();
	let display = '';
	for (const char of value) {
		const codePoint = char.codePointAt(0) as number;
		if (char === '\n') {
			warnings.add('newline');
		} else if (char === '\r') {
			warnings.add('control');
			warnings.add('newline');
		} else if (char === '\t') {
			warnings.add('tab');
		} else if (codePoint < 0x20 || codePoint === 0x7f) {
			warnings.add('control');
		} else if (BIDI_CONTROLS.has(codePoint)) {
			warnings.add('bidi');
		} else if (ZERO_WIDTH.has(codePoint)) {
			warnings.add('zero-width');
		} else if (codePoint > 0x7e) {
			warnings.add('non-ascii');
		}
		display += escapeCodePoint(codePoint, char);
	}
	const order: ReadonlyArray<CommandWarning> = ['control', 'newline', 'tab', 'non-ascii', 'bidi', 'zero-width'];
	return { warnings: order.filter(warning => warnings.has(warning)), display };
}

/** Escape control, newline, tab, non-ASCII, bidi, and zero-width characters. */
export function toVisibleText(value: string): string {
	return analyzeCommandText(value).display;
}

/**
 * Escape only invisible or direction-changing characters. Used for command
 * output, where printable Unicode should stay readable.
 */
export function toVisibleOutput(value: string): string {
	let display = '';
	for (const char of value) {
		const codePoint = char.codePointAt(0) as number;
		if (char === '\n' || char === '\t') {
			display += char;
		} else if (BIDI_CONTROLS.has(codePoint) || ZERO_WIDTH.has(codePoint)) {
			display += codePoint <= 0xffff ? `\\u${hex(codePoint, 4)}` : `\\u{${hex(codePoint, 6)}}`;
		} else if (codePoint < 0x20 || codePoint === 0x7f) {
			display += `\\u${hex(codePoint, 4)}`;
		} else {
			display += char;
		}
	}
	return display;
}
