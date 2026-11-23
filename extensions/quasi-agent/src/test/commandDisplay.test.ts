/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { analyzeCommandText, toVisibleOutput, toVisibleText } from '../core/tools/commandDisplay';

describe('command display escaping', () => {
	it('leaves plain ASCII readable', () => {
		assert.strictEqual(toVisibleText('git status'), 'git status');
	});

	it('makes newlines, returns, and tabs visible', () => {
		assert.strictEqual(toVisibleText('git status\nrm x'), 'git status\\nrm x');
		assert.strictEqual(toVisibleText('git status\rrm x'), 'git status\\rrm x');
		assert.strictEqual(toVisibleText('git\tstatus'), 'git\\tstatus');
	});

	it('escapes controls and non-ASCII, including look-alikes', () => {
		assert.strictEqual(toVisibleText('a\u0000b'), 'a\\u0000b');
		assert.strictEqual(toVisibleText('a\u007fb'), 'a\\u007Fb');
		assert.strictEqual(toVisibleText('g\u0456t'), 'g\\u0456t');
		assert.strictEqual(toVisibleText('caf\u00e9'), 'caf\\u00E9');
	});

	it('escapes bidi controls and zero-width characters', () => {
		assert.strictEqual(toVisibleText('a\u202eb'), 'a\\u202Eb');
		assert.strictEqual(toVisibleText('a\u200bb'), 'a\\u200Bb');
		assert.strictEqual(toVisibleText('a\ufeffb'), 'a\\uFEFFb');
	});

	it('never truncates', () => {
		const value = 'x'.repeat(50_000);
		assert.strictEqual(toVisibleText(value).length, 50_000);
	});

	it('reports warnings', () => {
		assert.deepStrictEqual(analyzeCommandText('git status').warnings, []);
		assert.deepStrictEqual(analyzeCommandText('a\nb').warnings, ['newline']);
		assert.deepStrictEqual(analyzeCommandText('a\tb').warnings, ['tab']);
		assert.deepStrictEqual(analyzeCommandText('a\u0456b').warnings, ['non-ascii']);
		assert.deepStrictEqual(analyzeCommandText('a\u202eb').warnings, ['bidi']);
		assert.deepStrictEqual(analyzeCommandText('a\u200bb').warnings, ['zero-width']);
	});
});

describe('output display escaping', () => {
	it('keeps printable Unicode and newlines/tabs', () => {
		assert.strictEqual(toVisibleOutput('caf\u00e9\nline\tend'), 'caf\u00e9\nline\tend');
	});

	it('escapes invisible direction and zero-width characters', () => {
		assert.strictEqual(toVisibleOutput('a\u202eb\u200bc'), 'a\\u202Eb\\u200Bc');
	});
});
