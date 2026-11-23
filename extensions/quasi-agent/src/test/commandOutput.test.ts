/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { decodeCommandOutput, sanitizeCommandOutput, stripAnsi } from '../core/tools/commandOutput';

describe('stripAnsi', () => {
	it('removes CSI color and cursor sequences', () => {
		assert.strictEqual(stripAnsi('\u001b[31mred\u001b[0m'), 'red');
		assert.strictEqual(stripAnsi('a\u001b[2Kb\u001b[1;1Hc'), 'abc');
	});

	it('removes OSC title sequences terminated by BEL or ST', () => {
		assert.strictEqual(stripAnsi('\u001b]0;title\u0007text'), 'text');
		assert.strictEqual(stripAnsi('\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\'), 'link');
	});

	it('removes other two-character escapes', () => {
		assert.strictEqual(stripAnsi('a\u001bMb'), 'ab');
	});

	it('leaves normal text and newlines alone', () => {
		assert.strictEqual(stripAnsi('one\ntwo\tthree'), 'one\ntwo\tthree');
	});
});

describe('decodeCommandOutput', () => {
	it('decodes valid UTF-8', () => {
		const bytes = new TextEncoder().encode('caf\u00e9');
		assert.strictEqual(decodeCommandOutput(bytes, 'linux'), 'caf\u00e9');
	});

	it('uses replacement characters for invalid UTF-8 on POSIX', () => {
		const decoded = decodeCommandOutput(new Uint8Array([0xff, 0xfe]), 'linux');
		assert.ok(decoded.includes('\ufffd'));
	});

	it('falls back to windows-1252 for invalid UTF-8 on Windows', () => {
		const decoded = decodeCommandOutput(new Uint8Array([0xe9]), 'win32');
		assert.strictEqual(decoded, '\u00e9');
	});
});

describe('sanitizeCommandOutput', () => {
	it('strips ANSI before truncating', () => {
		const result = sanitizeCommandOutput('\u001b[31mhello\u001b[0m');
		assert.strictEqual(result.text, 'hello');
		assert.strictEqual(result.truncated, false);
	});

	it('keeps the head and the tail with a marker', () => {
		const input = 'HEAD-' + 'x'.repeat(500) + '-TAIL';
		const result = sanitizeCommandOutput(input, 100);
		assert.strictEqual(result.truncated, true);
		assert.ok(result.text.startsWith('HEAD-'));
		assert.ok(result.text.endsWith('-TAIL'));
		assert.ok(result.text.includes('[output truncated:'));
	});
});
