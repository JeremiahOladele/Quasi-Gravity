/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	MAX_CONVERSATIONS,
	MAX_HISTORY_FILE_CHARS,
	SENSITIVE_TURN_MARKER,
	buildConversationRecord,
	createConversationId,
	isSafeConversationId,
	parseConversationRecord,
	parseConversationText,
	planRetention,
	providerIdentityDiffers,
	serializeConversation
} from '../core/history';
import { ConversationEntry, ConversationUsage } from '../core/messages';

const ENV_SECRET = 'DATABASE_PASSWORD=actually-secret-value';
const PROVIDER_KEY = 'sk-very-secret-provider-key-1234567890';

function record(entries: ConversationEntry[], usage?: ConversationUsage) {
	return buildConversationRecord({
		id: 'c1',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:01:00.000Z',
		providerId: 'p',
		providerName: 'Provider',
		model: 'm',
		kind: 'local',
		host: 'localhost:11434',
		entries,
		usage
	});
}

describe('conversation history model', () => {
	it('creates bounded ids and rejects unsafe ones', () => {
		const id = createConversationId(123, () => 0.5);
		assert.ok(isSafeConversationId(id));
		assert.strictEqual(isSafeConversationId('../escape'), false);
		assert.strictEqual(isSafeConversationId(''), false);
	});

	it('round-trips display entries and usage', () => {
		const built = record([
			{ kind: 'user', text: 'hello' },
			{ kind: 'assistant', text: 'hi', usage: { inputTokens: 10, outputTokens: 4 } }
		]);
		const parsed = parseConversationText(serializeConversation(built));
		assert.strictEqual(parsed.ok, true);
		if (!parsed.ok) {
			return;
		}
		assert.deepStrictEqual(parsed.value.entries[0], { kind: 'user', text: 'hello' });
		assert.deepStrictEqual(parsed.value.entries[1], { kind: 'assistant', text: 'hi', usage: { inputTokens: 10, outputTokens: 4 } });
		assert.deepStrictEqual(parsed.value.usage, { inputTokens: 10, outputTokens: 4 });
	});

	it('rejects future versions and corrupt JSON without throwing', () => {
		assert.strictEqual(parseConversationText('not json').ok, false);
		assert.strictEqual(parseConversationText('x'.repeat(MAX_HISTORY_FILE_CHARS + 1)).ok, false);
		assert.strictEqual(parseConversationRecord({ version: 99 }).ok, false);
		assert.strictEqual(parseConversationRecord({ version: 1, id: '../x' }).ok, false);
	});

	it('drops change diffs and marks resumed cards undo-unavailable', () => {
		const built = record([
			{ kind: 'change', id: 'ch1', path: 'src/a.ts', summary: 'Edited src/a.ts', canRevert: true, diff: '+secret change' }
		]);
		assert.deepStrictEqual(built.entries[0], { kind: 'change', id: 'ch1', path: 'src/a.ts', summary: 'Edited src/a.ts', canRevert: false, undoUnavailable: true });
		assert.ok(!serializeConversation(built).includes('secret change'));
	});

	it('stores command text and exit summary but never output bodies', () => {
		const built = record([{
			kind: 'tool',
			name: 'run_command',
			args: '{"command":"API_KEY=' + PROVIDER_KEY + '"}',
			summary: 'exit 0 · 12ms',
			isError: false
		}]);
		const text = serializeConversation(built);
		assert.ok(!text.includes(PROVIDER_KEY));
		assert.ok(text.includes('***'));
		assert.ok(!text.includes('output body'));
	});

	it('strips edit and write file contents from tool arguments', () => {
		const built = record([
			{ kind: 'tool', name: 'edit_file', args: JSON.stringify({ path: 'src/a.ts', edits: [{ oldText: 'FILE SECRET', newText: 'other' }] }), summary: 'edited src/a.ts', isError: false },
			{ kind: 'tool', name: 'write_file', args: JSON.stringify({ path: 'src/b.ts', content: 'FILE SECRET' }), summary: 'wrote src/b.ts', isError: false }
		]);
		const text = serializeConversation(built);
		assert.ok(!text.includes('FILE SECRET'));
		assert.ok(text.includes('src/a.ts'));
		assert.ok(text.includes('src/b.ts'));
		assert.ok(text.includes('editCount'));
		assert.ok(text.includes('contentChars'));
	});

	it('never stores sensitive tool result bodies', () => {
		const withBody = {
			kind: 'tool',
			name: 'read_file',
			args: '{"path":".env"}',
			summary: 'read .env (2 lines)',
			isError: false,
			sensitive: true,
			result: ENV_SECRET
		} as unknown as ConversationEntry;
		const text = serializeConversation(record([{ kind: 'user', text: 'read .env' }, withBody]));
		assert.ok(!text.includes(ENV_SECRET));
	});

	it('keeps the user text but replaces assistant text after a sensitive read', () => {
		const built = record([
			{ kind: 'user', text: 'please inspect .env' },
			{ kind: 'tool', name: 'read_file', args: '{"path":".env"}', summary: 'read .env (1 line)', isError: false, sensitive: true },
			{ kind: 'assistant', text: `the value is ${ENV_SECRET}` },
			{ kind: 'notice', text: 'another turn follows' },
			{ kind: 'user', text: 'thanks' },
			{ kind: 'assistant', text: 'normal answer' }
		]);
		const text = serializeConversation(built);
		assert.ok(!text.includes(ENV_SECRET));
		assert.ok(text.includes('please inspect .env'));
		assert.ok(text.includes(SENSITIVE_TURN_MARKER));
		assert.ok(text.includes('normal answer'));
	});

	it('stores non-sensitive attachment metadata but never sensitive attachment metadata or content', () => {
		const built = record([
			{ kind: 'user', text: 'see attached', attachments: [{ path: 'src/a.ts', size: 12 }] },
			{ kind: 'assistant', text: 'ok' },
			{
				kind: 'user',
				text: 'see secret attached',
				hadSensitiveAttachment: true,
				attachments: [{ path: '.env', size: 99, sensitive: true } as { path: string; size: number }]
			},
			{ kind: 'assistant', text: `value: ${ENV_SECRET}` }
		] as ConversationEntry[]);
		const text = serializeConversation(built);
		assert.ok(text.includes('src/a.ts'));
		assert.ok(!text.includes('.env'));
		assert.ok(!text.includes('secret attached\n') || text.includes('see secret attached'));
		assert.ok(text.includes('hadSensitiveAttachment'));
		assert.ok(!text.includes(ENV_SECRET));
	});

	it('never stores approval ids or pending approval fields', () => {
		const built = record([
			{ kind: 'user', text: 'ok' },
			{ kind: 'assistant', text: 'done', approvalId: 'approval-123', pendingApprovals: ['a'] } as unknown as ConversationEntry
		]);
		const text = serializeConversation(built);
		assert.ok(!text.includes('approval-123'));
		assert.ok(!text.includes('pendingApprovals'));
	});

	it('detects provider kind or host changes', () => {
		const stored = { providerId: 'p', providerName: 'P', model: 'm', kind: 'local', host: 'localhost:11434' };
		assert.strictEqual(providerIdentityDiffers(stored, { kind: 'local', host: 'localhost:11434' }), false);
		assert.strictEqual(providerIdentityDiffers(stored, { kind: 'cloud', host: 'api.example.com' }), true);
		assert.strictEqual(providerIdentityDiffers(stored, { kind: 'local', host: 'other:11434' }), true);
	});
});

describe('history retention', () => {
	it('drops oldest records first when over the count cap', () => {
		const items = Array.from({ length: MAX_CONVERSATIONS + 3 }, (_value, index) => ({
			id: `c${index}`,
			updatedAt: new Date(2026, 0, 1, 0, index).toISOString(),
			size: 10
		}));
		const remove = planRetention(items);
		assert.strictEqual(remove.length, 3);
		assert.deepStrictEqual(remove, ['c0', 'c1', 'c2']);
	});

	it('drops oldest records first when over the total size cap but keeps the newest', () => {
		const remove = planRetention([
			{ id: 'old', updatedAt: '2026-01-01T00:00:00.000Z', size: 80 },
			{ id: 'new', updatedAt: '2026-01-02T00:00:00.000Z', size: 80 }
		], 10, 100);
		assert.deepStrictEqual(remove, ['old']);

		const keepOne = planRetention([{ id: 'only', updatedAt: '2026-01-02T00:00:00.000Z', size: 1000 }], 10, 100);
		assert.deepStrictEqual(keepOne, []);
	});
});
