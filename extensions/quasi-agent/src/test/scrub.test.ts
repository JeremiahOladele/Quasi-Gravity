/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { scrubSecrets } from '../core/scrub';

describe('scrubSecrets', () => {
	it('redacts common token shapes', () => {
		const text = [
			'openai sk-abcdefghijklmnopqrstuvwxyz',
			'github ghp_abcdefghijklmnopqrstuvwxyz',
			'pat github_pat_abcdefghijklmnopqrstuvwxyz',
			'aws AKIAABCDEFGHIJKLMNOP',
			'jwt eyJabcdefghijk.abcdefghijk.abcdefghijk'
		].join('\n');
		const scrubbed = scrubSecrets(text);
		for (const value of ['sk-abcdefghijklmnopqrstuvwxyz', 'ghp_abcdefghijklmnopqrstuvwxyz', 'github_pat_abcdefghijklmnopqrstuvwxyz', 'AKIAABCDEFGHIJKLMNOP', 'eyJabcdefghijk.abcdefghijk.abcdefghijk']) {
			assert.ok(!scrubbed.includes(value), value);
		}
		assert.ok(scrubbed.includes('***'));
	});

	it('redacts PEM private-key blocks', () => {
		const text = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----\nafter';
		const scrubbed = scrubSecrets(text);
		assert.ok(!scrubbed.includes('MIIEsecret'));
		assert.ok(scrubbed.startsWith('before\n'));
		assert.ok(scrubbed.endsWith('after'));
	});

	it('redacts KEY/SECRET/TOKEN/PASSWORD assignment values', () => {
		const text = [
			'API_KEY=sk-live-value',
			'CLIENT_SECRET=shhh',
			'export ACCESS_TOKEN="abc"',
			'DB_PASSWORD=hunter2',
			'normalValue=keep-me'
		].join('\n');
		const scrubbed = scrubSecrets(text);
		assert.ok(!scrubbed.includes('sk-live-value'));
		assert.ok(!scrubbed.includes('shhh'));
		assert.ok(!scrubbed.includes('abc'));
		assert.ok(!scrubbed.includes('hunter2'));
		assert.ok(scrubbed.includes('normalValue=keep-me'));
		assert.ok(scrubbed.includes('API_KEY=***'));
	});

	it('leaves ordinary text alone and is idempotent', () => {
		const text = 'The quick brown fox jumps over the lazy dog.';
		assert.strictEqual(scrubSecrets(text), text);
		const once = scrubSecrets('API_KEY=secret-value');
		assert.strictEqual(scrubSecrets(once), once);
	});
});
