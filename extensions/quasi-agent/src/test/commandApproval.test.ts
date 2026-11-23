/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BoundApprovalGate } from '../core/approvals';

describe('BoundApprovalGate', () => {
	it('returns the exact subject that was approved', async () => {
		const gate = new BoundApprovalGate<string>(() => 'id-1');
		const controller = new AbortController();
		const { id, promise } = gate.create('git status --short', controller.signal);
		assert.strictEqual(id, 'id-1');
		assert.strictEqual(gate.pendingCount, 1);
		assert.strictEqual(gate.resolve('id-1', true), true);
		assert.deepStrictEqual(await promise, { approved: true, subject: 'git status --short' });
		assert.strictEqual(gate.pendingCount, 0);
	});

	it('is single-use and pending-only', async () => {
		const gate = new BoundApprovalGate<string>(() => 'id');
		const controller = new AbortController();
		const { promise } = gate.create('cmd', controller.signal);
		assert.strictEqual(gate.resolve('id', true), true);
		assert.strictEqual(gate.resolve('id', false), false);
		assert.deepStrictEqual(await promise, { approved: true, subject: 'cmd' });
	});

	it('rejects unknown ids', () => {
		const gate = new BoundApprovalGate<string>();
		assert.strictEqual(gate.resolve('nope', true), false);
	});

	it('denies without a subject when cancelled or aborted', async () => {
		const gate = new BoundApprovalGate<string>(() => 'id');
		const controller = new AbortController();
		const { promise } = gate.create('cmd', controller.signal);
		controller.abort();
		assert.deepStrictEqual(await promise, { approved: false });
		assert.strictEqual(gate.pendingCount, 0);
	});

	it('cancelAll denies every pending request', async () => {
		const gate = new BoundApprovalGate<string>();
		const controller = new AbortController();
		const first = gate.create('a', controller.signal);
		const second = gate.create('b', controller.signal);
		gate.cancelAll();
		assert.deepStrictEqual(await first.promise, { approved: false });
		assert.deepStrictEqual(await second.promise, { approved: false });
		assert.strictEqual(gate.pendingCount, 0);
	});
});
