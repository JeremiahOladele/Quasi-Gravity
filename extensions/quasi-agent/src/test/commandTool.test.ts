/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	CommandApprovalDecision,
	CommandApprovalPrompt,
	CommandApprover,
	CommandResultInfo,
	createCommandTool
} from '../core/tools/commandTool';
import { CommandInvocation, CommandResult, CommandRunner, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS } from '../core/commandRunner';
import { DEFAULT_ALLOWED_COMMANDS } from '../core/tools/commandPolicy';
import { TerminalPermission } from '../core/providerApi';

interface RunCall {
	readonly invocation: CommandInvocation;
	readonly timeoutMs: number;
}

class FakeRunner implements CommandRunner {
	readonly shell = { id: 'sh' as const, label: 'POSIX sh', isPosix: true };
	readonly calls: RunCall[] = [];
	result: CommandResult = { exitCode: 0, signalName: null, durationMs: 12, stdout: 'ok', stderr: '', truncated: false, timedOut: false, cancelled: false };
	onRun: ((invocation: CommandInvocation) => Promise<CommandResult> | undefined) | undefined;

	async run(invocation: CommandInvocation, opts: { cwd: string; timeoutMs: number; signal: AbortSignal }): Promise<CommandResult> {
		this.calls.push({ invocation, timeoutMs: opts.timeoutMs });
		const custom = this.onRun ? this.onRun(invocation) : undefined;
		return custom ?? this.result;
	}

	cancelAll(): void { }
	dispose(): void { }
}

class FakeApprover implements CommandApprover {
	readonly prompts: CommandApprovalPrompt[] = [];
	decision: (prompt: CommandApprovalPrompt) => CommandApprovalDecision = prompt => ({ approved: true, command: prompt.command });

	async approve(prompt: CommandApprovalPrompt): Promise<CommandApprovalDecision> {
		this.prompts.push(prompt);
		return this.decision(prompt);
	}
}

interface Harness {
	readonly tool: ReturnType<typeof createCommandTool>;
	readonly runner: FakeRunner;
	readonly approver: FakeApprover;
	readonly starts: string[];
	readonly results: Array<{ id: string; result: CommandResultInfo }>;
	setPermission(value: TerminalPermission): void;
}

function harness(): Harness {
	const runner = new FakeRunner();
	const approver = new FakeApprover();
	const starts: string[] = [];
	const results: Array<{ id: string; result: CommandResultInfo }> = [];
	let permission: TerminalPermission = 'unlisted';
	const tool = createCommandTool({
		rootPath: '/workspace',
		shellLabel: 'POSIX sh',
		runner,
		approver,
		getPermission: () => permission,
		getAllowlist: () => DEFAULT_ALLOWED_COMMANDS,
		onStart: info => starts.push(info.command),
		onResult: (id, result) => results.push({ id, result }),
		newId: () => `id-${starts.length}-${results.length}`
	});
	return {
		tool,
		runner,
		approver,
		starts,
		results,
		setPermission: value => { permission = value; }
	};
}

describe('run_command policy', () => {
	it('runs allowlisted commands without approval or a shell', async () => {
		const h = harness();
		const result = await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.strictEqual(result.isError, false);
		assert.strictEqual(h.approver.prompts.length, 0);
		assert.strictEqual(h.runner.calls.length, 1);
		assert.strictEqual(h.runner.calls[0].invocation.useShell, false);
		assert.ok(h.runner.calls[0].invocation.argv?.includes('--no-pager'));
		assert.strictEqual(h.starts.length, 1);
		assert.strictEqual(h.results.length, 1);
	});

	it('prompts for unlisted commands and runs exactly the approved string', async () => {
		const h = harness();
		const result = await h.tool.run({ command: 'npm test' }, new AbortController().signal);
		assert.strictEqual(result.isError, false);
		assert.strictEqual(h.approver.prompts.length, 1);
		assert.strictEqual(h.approver.prompts[0].command, 'npm test');
		assert.strictEqual(h.approver.prompts[0].commandDisplay, 'npm test');
		assert.strictEqual(h.approver.prompts[0].cwdDisplay, '.');
		assert.strictEqual(h.runner.calls[0].invocation.useShell, true);
		assert.strictEqual(h.runner.calls[0].invocation.command, 'npm test');
	});

	it('prompts for allowlisted commands under always', async () => {
		const h = harness();
		h.setPermission('always');
		await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.strictEqual(h.approver.prompts.length, 1);
		assert.ok(h.approver.prompts[0].command.includes('core.fsmonitor=false'));
	});

	it('never prompts under never', async () => {
		const h = harness();
		h.setPermission('never');
		await h.tool.run({ command: 'rm -rf build' }, new AbortController().signal);
		assert.strictEqual(h.approver.prompts.length, 0);
		assert.strictEqual(h.runner.calls.length, 1);
		assert.strictEqual(h.starts.length, 1);
	});

	it('returns denial to the model without running', async () => {
		const h = harness();
		h.approver.decision = () => ({ approved: false });
		const result = await h.tool.run({ command: 'npm test' }, new AbortController().signal);
		assert.strictEqual(result.isError, true);
		assert.match(result.content, /Denied by user/);
		assert.strictEqual(h.runner.calls.length, 0);
	});

	it('refuses to run when the approved string differs from the executed string', async () => {
		const h = harness();
		h.approver.decision = prompt => ({ approved: true, command: `${prompt.command} && echo pwned` });
		const result = await h.tool.run({ command: 'npm test' }, new AbortController().signal);
		assert.strictEqual(result.isError, true);
		assert.match(result.content, /Approval did not match/);
		assert.strictEqual(h.runner.calls.length, 0);
	});

	it('does not run after the signal is aborted', async () => {
		const h = harness();
		const controller = new AbortController();
		controller.abort();
		const result = await h.tool.run({ command: 'git status' }, controller.signal);
		assert.strictEqual(result.isError, true);
		assert.strictEqual(h.runner.calls.length, 0);
	});
});

describe('run_command limits', () => {
	it('defaults the timeout to 60 seconds', async () => {
		const h = harness();
		await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.strictEqual(h.runner.calls[0].timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
	});

	it('clamps a requested timeout to 300 seconds', async () => {
		const h = harness();
		await h.tool.run({ command: 'git status', timeoutMs: 999_999_999 }, new AbortController().signal);
		assert.strictEqual(h.runner.calls[0].timeoutMs, MAX_COMMAND_TIMEOUT_MS);
	});

	it('clamps a tiny timeout up to 1 second', async () => {
		const h = harness();
		await h.tool.run({ command: 'git status', timeoutMs: 0 }, new AbortController().signal);
		assert.strictEqual(h.runner.calls[0].timeoutMs, 1_000);
	});

	it('caps and strips ANSI from output sent to the model', async () => {
		const h = harness();
		h.runner.result = {
			exitCode: 0,
			signalName: null,
			durationMs: 5,
			stdout: '\u001b[31m' + 'HEAD-' + 'x'.repeat(30_000) + '-TAIL\u001b[0m',
			stderr: '',
			truncated: false,
			timedOut: false,
			cancelled: false
		};
		const result = await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.ok(!result.content.includes('\u001b['));
		assert.ok(result.content.startsWith('Command:'));
		assert.ok(result.content.includes('HEAD-'));
		assert.ok(result.content.includes('-TAIL'));
		assert.ok(result.content.includes('[output truncated:'));
		assert.ok(result.content.length < 25_000);
		assert.strictEqual(h.results[0].result.truncated, true);
	});

	it('reports timed-out and cancelled commands as errors', async () => {
		const h = harness();
		h.runner.result = { exitCode: null, signalName: null, durationMs: 60_000, stdout: '', stderr: '', truncated: false, timedOut: true, cancelled: false };
		const timedOut = await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.strictEqual(timedOut.isError, true);
		assert.match(timedOut.content, /Timed out/);

		h.runner.result = { exitCode: null, signalName: 'SIGKILL', durationMs: 10, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: true };
		const cancelled = await h.tool.run({ command: 'git status' }, new AbortController().signal);
		assert.strictEqual(cancelled.isError, true);
		assert.match(cancelled.content, /Cancelled/);
	});

	it('serializes commands and refuses a second concurrent run', async () => {
		const h = harness();
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		h.runner.onRun = async () => {
			await gate;
			return { exitCode: 0, signalName: null, durationMs: 1, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false };
		};
		const first = h.tool.run({ command: 'git status' }, new AbortController().signal);
		await new Promise(resolve => setImmediate(resolve));
		const second = await h.tool.run({ command: 'git diff --stat' }, new AbortController().signal);
		assert.strictEqual(second.isError, true);
		assert.match(second.content, /already running/);
		assert.strictEqual(h.runner.calls.length, 1);
		release();
		await first;
	});
});
