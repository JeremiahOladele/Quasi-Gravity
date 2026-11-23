/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Command execution interface. The desktop implementation lives in
 * `host/commandRunner.ts`; the web version has none. This file stays pure so
 * the same types can be used in a browser or on a server later.
 */

export type ShellId = 'pwsh' | 'powershell' | 'cmd' | 'sh' | 'bash';

export interface ShellDescription {
	readonly id: ShellId;
	/** Shown to the model and on approval/result cards. */
	readonly label: string;
	readonly isPosix: boolean;
}

/**
 * What to execute.
 *
 * - `useShell: false` is used for allowlisted commands. `argv` is built from
 *   the exact allowlist string and the executable is resolved to an absolute
 *   path by the host.
 * - `useShell: true` is used only for user-approved, non-allowlisted commands.
 *   `command` is passed to the shell exactly as approved.
 */
export interface CommandInvocation {
	readonly command: string;
	readonly argv?: ReadonlyArray<string>;
	readonly useShell: boolean;
	/** Extra environment overrides for this command (e.g. git hardening). */
	readonly env?: Readonly<Record<string, string>>;
	/** Human-readable `KEY=value` lines for the approval card. */
	readonly envDisplay?: ReadonlyArray<string>;
}

export interface CommandRunOptions {
	/** Absolute sandbox root. The model can never choose another cwd. */
	readonly cwd: string;
	/** Already clamped with `clampTimeout`. */
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
	/** Maximum bytes kept while capturing (head + tail). */
	readonly maxOutputBytes?: number;
}

export interface CommandResult {
	readonly exitCode: number | null;
	readonly signalName: string | null;
	readonly durationMs: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly timedOut: boolean;
	readonly cancelled: boolean;
}

export interface CommandRunner {
	readonly shell: ShellDescription;
	run(invocation: CommandInvocation, opts: CommandRunOptions): Promise<CommandResult>;
	/** Kill any running process tree (used by Stop/New Chat/view disposal). */
	cancelAll(): void;
	/** Kill any running process tree and release resources (extension deactivate). */
	dispose(): void;
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const MIN_COMMAND_TIMEOUT_MS = 1_000;
export const MAX_COMMAND_TIMEOUT_MS = 300_000;
export const MAX_COMMAND_CAPTURE_BYTES = 256 * 1024;
export const MAX_COMMAND_OUTPUT_CHARS = 20_000;

/** Default 60 s; model-requested values are clamped to [1 s, 300 s]. */
export function clampTimeout(requested: unknown): number {
	if (typeof requested !== 'number' || !Number.isFinite(requested)) {
		return DEFAULT_COMMAND_TIMEOUT_MS;
	}
	const value = Math.floor(requested);
	if (value < MIN_COMMAND_TIMEOUT_MS) {
		return MIN_COMMAND_TIMEOUT_MS;
	}
	if (value > MAX_COMMAND_TIMEOUT_MS) {
		return MAX_COMMAND_TIMEOUT_MS;
	}
	return value;
}
