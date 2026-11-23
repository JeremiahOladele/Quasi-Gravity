/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { clampTimeout, CommandRunner } from '../commandRunner';
import { TerminalPermission } from '../providerApi';
import { CommandWarning, analyzeCommandText } from './commandDisplay';
import { prepareCommand, shouldPrompt } from './commandPolicy';
import { JsonSchema, ToolDef, ToolResult } from './registry';
import { sanitizeCommandOutput } from './commandOutput';

const MAX_COMMAND_OUTPUT_CHARS = 20_000;

export interface CommandDisplayInfo {
	readonly id: string;
	/** The exact string that will run. */
	readonly command: string;
	/** Escaped, single-line, never truncated. */
	readonly commandDisplay: string;
	/** Workspace-relative cwd; always `.` because the model cannot choose one. */
	readonly cwdDisplay: string;
	readonly shellLabel: string;
	readonly warnings: ReadonlyArray<CommandWarning>;
	readonly envDisplay: ReadonlyArray<string>;
}

export interface CommandApprovalPrompt extends CommandDisplayInfo {
	readonly reason: 'command';
	readonly detail: string;
}

export interface CommandApprovalDecision {
	readonly approved: boolean;
	/** The exact command the user approved. Must equal the executed string. */
	readonly command?: string;
}

export interface CommandApprover {
	approve(prompt: CommandApprovalPrompt, signal: AbortSignal): Promise<CommandApprovalDecision>;
}

export interface CommandResultInfo {
	readonly exitCode: number | null;
	readonly durationMs: number;
	readonly output: string;
	readonly truncated: boolean;
	readonly timedOut: boolean;
	readonly cancelled: boolean;
}

export interface CommandToolOptions {
	readonly rootPath: string;
	readonly shellLabel: string;
	readonly runner: CommandRunner;
	readonly approver: CommandApprover;
	readonly getPermission: () => TerminalPermission;
	readonly getAllowlist: () => ReadonlyArray<string>;
	readonly onStart?: (info: CommandDisplayInfo) => void;
	readonly onResult?: (id: string, result: CommandResultInfo) => void;
	readonly newId?: () => string;
}

const parameters: JsonSchema = {
	type: 'object',
	properties: {
		command: { type: 'string' },
		timeoutMs: { type: 'integer' }
	},
	required: ['command'],
	additionalProperties: false
};

const DESCRIPTION = [
	'Run one command in the workspace root. The working directory cannot be changed.',
	'Use edit_file or write_file for file changes; do not use shell redirects or in-place editors.',
	'Commands are non-interactive, one at a time, with no stdin, and background or long-running servers are not supported.',
	'Default timeout 60 seconds (max 300). Output is capped and ANSI escapes are stripped.',
	'Output will be sent to the model provider.',
	'Terminal changes cannot be undone by Revert all; commit first if the change matters.'
].join(' ');

function errorResult(message: string): ToolResult {
	return { content: message, summary: message, isError: true };
}

function combineOutput(stdout: string, stderr: string): string {
	const parts: string[] = [];
	if (stdout.length > 0) {
		parts.push(stdout);
	}
	if (stderr.length > 0) {
		parts.push(`[stderr]\n${stderr}`);
	}
	return parts.join('\n');
}

function summaryFor(result: { exitCode: number | null; durationMs: number; timedOut: boolean; cancelled: boolean }): string {
	if (result.cancelled) {
		return 'command cancelled';
	}
	if (result.timedOut) {
		return `command timed out after ${Math.round(result.durationMs / 1000)}s`;
	}
	return `exit ${result.exitCode ?? '?'} · ${Math.round(result.durationMs)}ms`;
}

/**
 * Pure command tool. Policy, approval binding, limits, and the result shape
 * live here so they can be tested without VS Code. The host supplies the
 * runner, settings getters, UI callbacks, and the command-bound approver.
 */
export function createCommandTool(options: CommandToolOptions): ToolDef {
	let active = false;
	let counter = 0;
	const nextId = (): string => options.newId ? options.newId() : `cmd-${++counter}`;

	const runCommand: ToolDef = {
		name: 'run_command',
		description: DESCRIPTION,
		parameters,
		requires: ['exec'],
		risk: 'exec',
		run: async (args, signal) => {
			const raw = typeof args.command === 'string' ? args.command : '';
			const allowlist = options.getAllowlist();
			const prepared = prepareCommand(raw, allowlist);
			if (!prepared) {
				return errorResult('Command is empty, too long, or uses an unsupported allowlisted git form.');
			}
			if (signal.aborted) {
				return errorResult('Cancelled.');
			}

			const permission = options.getPermission();
			const promptRequired = shouldPrompt(permission, raw, allowlist);
			const analysis = analyzeCommandText(prepared.command);
			const display: CommandDisplayInfo = {
				id: nextId(),
				command: prepared.command,
				commandDisplay: analysis.display,
				cwdDisplay: '.',
				shellLabel: options.shellLabel,
				warnings: analysis.warnings,
				envDisplay: prepared.envDisplay ?? []
			};

			if (promptRequired) {
				let decision: CommandApprovalDecision;
				try {
					decision = await options.approver.approve({ ...display, reason: 'command', detail: 'Run this command in the workspace root.' }, signal);
				} catch {
					return errorResult('Approval could not be requested.');
				}
				if (signal.aborted) {
					return errorResult('Cancelled.');
				}
				if (!decision.approved) {
					return errorResult('Denied by user.');
				}
				if (decision.command !== prepared.command) {
					return errorResult('Approval did not match the command; refusing to run.');
				}
			}

			if (active) {
				return errorResult('Another command is already running.');
			}
			active = true;
			options.onStart?.(display);

			try {
				const timeoutMs = clampTimeout(args.timeoutMs);
				const result = await options.runner.run(prepared, {
					cwd: options.rootPath,
					timeoutMs,
					signal
				});
				const combined = combineOutput(result.stdout, result.stderr);
				const sanitized = sanitizeCommandOutput(combined, MAX_COMMAND_OUTPUT_CHARS);
				const truncated = sanitized.truncated || result.truncated;
				const output = sanitized.text;
				options.onResult?.(display.id, {
					exitCode: result.exitCode,
					durationMs: result.durationMs,
					output,
					truncated,
					timedOut: result.timedOut,
					cancelled: result.cancelled
				});

				const lines: string[] = [
					`Command: ${prepared.command}`,
					`Exit code: ${result.exitCode === null ? 'none' : result.exitCode}`,
					`Duration: ${Math.round(result.durationMs)}ms`
				];
				if (result.timedOut) {
					lines.push(`Timed out after ${timeoutMs}ms; the process tree was killed.`);
				}
				if (result.cancelled) {
					lines.push('Cancelled; the process tree was killed.');
				}
				if (result.truncated) {
					lines.push('Captured output was truncated.');
				}
				lines.push('Output:', output.length > 0 ? output : '[no output]');

				return {
					content: lines.join('\n'),
					summary: summaryFor(result),
					isError: result.timedOut || result.cancelled || result.exitCode !== 0
				};
			} catch {
				return errorResult('Command failed to start.');
			} finally {
				active = false;
			}
		}
	};

	return runCommand;
}
