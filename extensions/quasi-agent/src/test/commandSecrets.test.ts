/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { buildSystemPrompt } from '../core/prompt';
import { CommandInvocation, CommandResult, CommandRunner } from '../core/commandRunner';
import { DEFAULT_ALLOWED_COMMANDS, normalizeAllowlist } from '../core/tools/commandPolicy';
import { CommandApprovalPrompt, CommandResultInfo, createCommandTool } from '../core/tools/commandTool';

const SECRET = 'sk-very-secret-provider-key-1234567890';

class FakeRunner implements CommandRunner {
	readonly shell = { id: 'sh' as const, label: 'POSIX sh', isPosix: true };
	async run(_invocation: CommandInvocation, _opts: { cwd: string; timeoutMs: number; signal: AbortSignal }): Promise<CommandResult> {
		return { exitCode: 0, signalName: null, durationMs: 1, stdout: 'ok', stderr: '', truncated: false, timedOut: false, cancelled: false };
	}
	cancelAll(): void { }
	dispose(): void { }
}

describe('provider secrets stay out of command prompts and results', () => {
	it('never reads or echoes non-allowlist settings', async () => {
		const settings = {
			allowedCommands: ['git status', 'npm test'],
			apiKey: SECRET,
			providers: [{ id: 'p', apiKey: SECRET, baseUrl: `https://user:${SECRET}@example.com` }]
		};
		const prompts: CommandApprovalPrompt[] = [];
		const starts: string[] = [];
		const results: CommandResultInfo[] = [];
		const tool = createCommandTool({
			rootPath: '/workspace',
			shellLabel: 'POSIX sh',
			runner: new FakeRunner(),
			approver: {
				approve: async prompt => {
					prompts.push(prompt);
					return { approved: true, command: prompt.command };
				}
			},
			getPermission: () => 'unlisted',
			getAllowlist: () => normalizeAllowlist(settings.allowedCommands),
			onStart: info => starts.push(JSON.stringify(info)),
			onResult: (_id, result) => results.push(result)
		});

		const allowed = await tool.run({ command: 'git status' }, new AbortController().signal);
		const unlisted = await tool.run({ command: 'npm test' }, new AbortController().signal);

		const serialized = JSON.stringify({ allowed, unlisted, prompts, starts, results });
		assert.ok(!serialized.includes(SECRET), 'provider secret leaked into command flow');
		assert.ok(!serialized.includes('apiKey'));
	});

	it('does not put unknown context fields into the system prompt', () => {
		const context = {
			date: 'd', os: 'linux', shell: 'POSIX sh', workspaceName: 'w', tools: [] as string[],
			apiKey: SECRET, providers: [{ apiKey: SECRET }]
		};
		const text = buildSystemPrompt(context);
		assert.ok(!text.includes(SECRET));
		assert.ok(!text.includes('apiKey'));
	});

	it('the default allowlist has no environment or file-reading commands', () => {
		const text = DEFAULT_ALLOWED_COMMANDS.join(' ');
		for (const command of ['cat', 'type', 'head', 'tail', 'grep', 'findstr', 'Get-Content', 'more', 'env', 'printenv', 'set', 'Get-ChildItem']) {
			assert.ok(!text.split(/\s+/).includes(command), command);
		}
	});
});
