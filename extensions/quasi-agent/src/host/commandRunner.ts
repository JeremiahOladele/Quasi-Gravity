/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
	CommandInvocation,
	CommandResult,
	CommandRunner,
	CommandRunOptions,
	MAX_COMMAND_CAPTURE_BYTES,
	ShellDescription,
	ShellId
} from '../core/commandRunner';
import { decodeCommandOutput, stripAnsi } from '../core/tools/commandOutput';

const WINDOWS_EXECUTABLE_EXTENSIONS = ['.com', '.exe'];

function pathImpl(platform: NodeJS.Platform): path.PlatformPath {
	return platform === 'win32' ? path.win32 : path.posix;
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
	const impl = pathImpl(platform);
	const left = impl.normalize(a);
	const right = impl.normalize(b);
	return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Split PATH, dropping empty, relative, `.`/`..`, and the cwd. Windows PATH
 * entries may be quoted; quotes are stripped. Only absolute entries are kept.
 */
export function splitPathEntries(value: string | undefined, platform: NodeJS.Platform, cwd?: string): string[] {
	const impl = pathImpl(platform);
	const delimiter = platform === 'win32' ? ';' : ':';
	const out: string[] = [];
	for (const raw of (value ?? '').split(delimiter)) {
		let entry = raw.trim();
		if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
			entry = entry.slice(1, -1);
		}
		if (entry.length === 0 || entry === '.' || entry === '..') {
			continue;
		}
		if (!impl.isAbsolute(entry)) {
			continue;
		}
		if (cwd !== undefined && samePath(entry, cwd, platform)) {
			continue;
		}
		out.push(impl.normalize(entry));
	}
	return out;
}

function systemDirectories(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
	if (platform !== 'win32') {
		return ['/usr/local/bin', '/usr/bin', '/bin'];
	}
	const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? 'C:\\Windows';
	const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
	const programFilesX86 = env['ProgramFiles(x86)'] ?? env.PROGRAMFILES_X86 ?? 'C:\\Program Files (x86)';
	const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;
	const dirs = [
		path.win32.join(systemRoot, 'System32'),
		systemRoot,
		path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
		path.win32.join(systemRoot, 'System32', 'Wbem'),
		path.win32.join(programFiles, 'PowerShell', '7'),
		path.win32.join(programFiles, 'Git', 'cmd'),
		path.win32.join(programFiles, 'Git', 'bin'),
		path.win32.join(programFilesX86, 'Git', 'cmd'),
		path.win32.join(programFilesX86, 'Git', 'bin'),
	];
	if (localAppData) {
		dirs.push(path.win32.join(localAppData, 'Programs', 'Git', 'cmd'));
		dirs.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps'));
	}
	return dirs;
}

function executableNames(name: string, platform: NodeJS.Platform): string[] {
	if (platform !== 'win32') {
		return [name];
	}
	const lower = name.toLowerCase();
	const hasExtension = lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.bat') || lower.endsWith('.cmd');
	const names: string[] = [];
	if (hasExtension) {
		names.push(name);
	} else {
		for (const extension of WINDOWS_EXECUTABLE_EXTENSIONS) {
			names.push(`${name}${extension}`);
		}
	}
	return names;
}

export interface ResolveExecutableOptions {
	readonly platform?: NodeJS.Platform;
	readonly cwd?: string;
	readonly extraDirectories?: ReadonlyArray<string>;
	readonly fileExists?: (candidate: string) => boolean;
}

/**
 * Resolve a bare executable name to an absolute path from trusted system
 * directories and absolute PATH entries only. The current directory is never
 * searched, and relative PATH entries are ignored.
 */
export function resolveExecutable(name: string, env: NodeJS.ProcessEnv, options: ResolveExecutableOptions = {}): string | undefined {
	const platform = options.platform ?? process.platform;
	const impl = pathImpl(platform);
	if (name.length === 0 || name.includes('/') || name.includes('\\')) {
		if (impl.isAbsolute(name) && (options.fileExists ?? fs.existsSync)(name)) {
			return impl.normalize(name);
		}
		return undefined;
	}
	const exists = options.fileExists ?? fs.existsSync;
	const directories = [
		...(options.extraDirectories ?? []),
		...systemDirectories(platform, env),
		...splitPathEntries(env.PATH ?? env.Path, platform, options.cwd)
	];
	const seen = new Set<string>();
	for (const directory of directories) {
		if (!impl.isAbsolute(directory)) {
			continue;
		}
		for (const candidateName of executableNames(name, platform)) {
			const candidate = impl.join(directory, candidateName);
			const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			if (exists(candidate)) {
				return impl.normalize(candidate);
			}
		}
	}
	return undefined;
}

/**
 * Build the child environment: keep the user's environment, remove VS Code /
 * Electron host internals and GIT_EXTERNAL_DIFF, then add the command's
 * hardening overrides. Provider keys/settings are never added here.
 */
export function buildChildEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform, overrides?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) {
			continue;
		}
		const upper = key.toUpperCase();
		if (upper.startsWith('VSCODE_') || upper.startsWith('ELECTRON_') || upper.startsWith('CHROME_') || upper === 'GIT_EXTERNAL_DIFF') {
			continue;
		}
		env[key] = value;
	}
	if (platform === 'win32') {
		// libuv calls NeedCurrentDirectoryForExePathW, which honours this. It
		// stops CreateProcess/libuv from searching the cwd for bare executables.
		env.NoDefaultCurrentDirectoryInExePath = '1';
	}
	for (const [key, value] of Object.entries(overrides ?? {})) {
		env[key] = value;
	}
	return env;
}

export class ByteCapture {
	private readonly headChunks: Buffer[] = [];
	private headBytes = 0;
	private tail = Buffer.alloc(0);
	private totalBytes = 0;

	constructor(private readonly headLimit: number, private readonly tailLimit: number) { }

	push(chunk: Buffer): void {
		this.totalBytes += chunk.length;
		let remaining = chunk;
		if (this.headBytes < this.headLimit) {
			const take = Math.min(this.headLimit - this.headBytes, remaining.length);
			this.headChunks.push(remaining.subarray(0, take));
			this.headBytes += take;
			remaining = remaining.subarray(take);
		}
		if (remaining.length > 0) {
			this.tail = Buffer.concat([this.tail, remaining]);
			if (this.tail.length > this.tailLimit) {
				this.tail = this.tail.subarray(this.tail.length - this.tailLimit);
			}
		}
	}

	get total(): number {
		return this.totalBytes;
	}

	get head(): Buffer {
		return Buffer.concat(this.headChunks);
	}

	get tailBytes(): Buffer {
		return this.tail;
	}

	get truncated(): boolean {
		return this.totalBytes > this.headBytes + this.tail.length;
	}
}

function clampCaptureBytes(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return MAX_COMMAND_CAPTURE_BYTES;
	}
	return Math.max(1_024, Math.min(Math.floor(value), 1024 * 1024));
}

function decodeCapture(capture: ByteCapture, platform: NodeJS.Platform): { text: string; truncated: boolean } {
	if (!capture.truncated) {
		return { text: stripAnsi(decodeCommandOutput(Buffer.concat([capture.head, capture.tailBytes]), platform)), truncated: false };
	}
	const head = stripAnsi(decodeCommandOutput(capture.head, platform));
	const tail = stripAnsi(decodeCommandOutput(capture.tailBytes, platform));
	const omitted = Math.max(0, capture.total - capture.head.length - capture.tailBytes.length);
	return {
		text: `${head}\n[output capture truncated: ${omitted} bytes omitted]\n${tail}`,
		truncated: true
	};
}

export interface DesktopCommandRunnerOptions {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly shellId?: ShellId;
	readonly cwd?: string;
	readonly fileExists?: (candidate: string) => boolean;
}

interface ShellResolution {
	readonly description: ShellDescription;
	readonly executable: string;
	readonly args: (command: string) => string[];
	readonly verbatimArguments: boolean;
}

function shellLabel(id: ShellId): string {
	switch (id) {
		case 'pwsh': return 'PowerShell 7 (pwsh)';
		case 'powershell': return 'Windows PowerShell (powershell.exe)';
		case 'cmd': return 'Command Prompt (cmd.exe)';
		case 'bash': return 'bash';
		default: return 'POSIX sh';
	}
}

function resolveShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, cwd: string | undefined, fileExists?: (candidate: string) => boolean): ShellResolution {
	if (platform !== 'win32') {
		const bash = fileExists ? fileExists('/bin/bash') : fs.existsSync('/bin/bash');
		const id: ShellId = bash ? 'bash' : 'sh';
		const executable = bash ? '/bin/bash' : '/bin/sh';
		return {
			description: { id, label: shellLabel(id), isPosix: true },
			executable,
			args: command => ['-c', command],
			verbatimArguments: false
		};
	}
	const pwsh = resolveExecutable('pwsh.exe', env, { platform, cwd, fileExists });
	if (pwsh) {
		return {
			description: { id: 'pwsh', label: shellLabel('pwsh'), isPosix: false },
			executable: pwsh,
			args: command => ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
			verbatimArguments: false
		};
	}
	const powershell = resolveExecutable('powershell.exe', env, { platform, cwd, fileExists });
	if (powershell) {
		return {
			description: { id: 'powershell', label: shellLabel('powershell'), isPosix: false },
			executable: powershell,
			args: command => ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
			verbatimArguments: false
		};
	}
	const cmd = resolveExecutable('cmd.exe', env, { platform, cwd, fileExists })
		?? path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
	return {
		description: { id: 'cmd', label: shellLabel('cmd'), isPosix: false },
		executable: cmd,
		args: command => ['/d', '/s', '/c', command],
		verbatimArguments: true
	};
}

interface SpawnSpec {
	readonly executable: string;
	readonly args: ReadonlyArray<string>;
	readonly verbatimArguments: boolean;
}

export class DesktopCommandRunner implements CommandRunner {
	readonly shell: ShellDescription;
	private readonly platform: NodeJS.Platform;
	private readonly env: NodeJS.ProcessEnv;
	private readonly baseCwd: string;
	private readonly shellResolution: ShellResolution;
	private readonly taskkill: string | undefined;
	private readonly fileExists: ((candidate: string) => boolean) | undefined;
	private activeKill: (() => void) | undefined;
	private disposed = false;

	constructor(options: DesktopCommandRunnerOptions = {}) {
		this.platform = options.platform ?? process.platform;
		this.env = options.env ?? process.env;
		this.baseCwd = options.cwd ?? process.cwd();
		this.fileExists = options.fileExists;
		this.shellResolution = options.shellId
			? this.forcedShell(options.shellId)
			: resolveShell(this.platform, this.env, this.baseCwd, options.fileExists);
		this.shell = this.shellResolution.description;
		this.taskkill = this.platform === 'win32'
			? resolveExecutable('taskkill.exe', this.env, { platform: this.platform, cwd: this.baseCwd, fileExists: options.fileExists })
			: undefined;
	}

	private forcedShell(id: ShellId, cwd?: string): ShellResolution {
		if (this.platform === 'win32') {
			if (id === 'cmd') {
				return {
					description: { id, label: shellLabel(id), isPosix: false },
					executable: resolveExecutable('cmd.exe', this.env, { platform: this.platform, cwd, fileExists: this.fileExists })
						?? path.win32.join(this.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
					args: command => ['/d', '/s', '/c', command],
					verbatimArguments: true
				};
			}
			const name = id === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
			return {
				description: { id, label: shellLabel(id), isPosix: false },
				executable: resolveExecutable(name, this.env, { platform: this.platform, cwd, fileExists: this.fileExists }) ?? name,
				args: command => ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
				verbatimArguments: false
			};
		}
		const bash = id === 'bash';
		return {
			description: { id: bash ? 'bash' : 'sh', label: shellLabel(bash ? 'bash' : 'sh'), isPosix: true },
			executable: bash ? '/bin/bash' : '/bin/sh',
			args: command => ['-c', command],
			verbatimArguments: false
		};
	}

	private invocationToSpawn(invocation: CommandInvocation, cwd: string): SpawnSpec {
		if (invocation.useShell) {
			return {
				executable: this.shellResolution.executable,
				args: this.shellResolution.args(invocation.command),
				verbatimArguments: this.shellResolution.verbatimArguments
			};
		}
		const argv = invocation.argv;
		if (!argv || argv.length === 0) {
			throw new Error('Missing argv for a non-shell command.');
		}
		const executable = resolveExecutable(argv[0], this.env, {
			platform: this.platform,
			cwd,
			fileExists: this.fileExists
		});
		if (!executable) {
			throw new Error(`Executable not found: ${argv[0]}`);
		}
		return {
			executable,
			args: argv.slice(1),
			verbatimArguments: false
		};
	}

	run(invocation: CommandInvocation, opts: CommandRunOptions): Promise<CommandResult> {
		if (this.disposed) {
			return Promise.reject(new Error('The command runner has been disposed.'));
		}
		if (opts.signal.aborted) {
			return Promise.resolve({
				exitCode: null,
				signalName: null,
				durationMs: 0,
				stdout: '',
				stderr: '',
				truncated: false,
				timedOut: false,
				cancelled: true
			});
		}
		const spec = this.invocationToSpawn(invocation, opts.cwd);
		const captureBytes = clampCaptureBytes(opts.maxOutputBytes);
		const headLimit = Math.floor(captureBytes / 2);
		const tailLimit = captureBytes - headLimit;
		const stdoutCapture = new ByteCapture(headLimit, tailLimit);
		const stderrCapture = new ByteCapture(headLimit, tailLimit);
		const env = buildChildEnv(this.env, this.platform, invocation.env);
		const start = Date.now();

		return new Promise<CommandResult>((resolve, reject) => {
			let child: ChildProcess;
			try {
				child = spawn(spec.executable, spec.args as string[], {
					cwd: opts.cwd,
					env,
					stdio: ['ignore', 'pipe', 'pipe'],
					windowsHide: true,
					shell: false,
					detached: this.platform !== 'win32',
					windowsVerbatimArguments: spec.verbatimArguments
				});
			} catch (error) {
				reject(error);
				return;
			}

			let settled = false;
			let killReason: 'timeout' | 'cancel' | undefined;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let forceTimer: ReturnType<typeof setTimeout> | undefined;
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

			const cleanup = (): void => {
				if (timeoutTimer !== undefined) {
					clearTimeout(timeoutTimer);
				}
				if (killTimer !== undefined) {
					clearTimeout(killTimer);
				}
				if (forceTimer !== undefined) {
					clearTimeout(forceTimer);
				}
				opts.signal.removeEventListener('abort', onAbort);
				this.activeKill = undefined;
			};

			const finish = (exitCode: number | null, signalName: string | null): void => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				const stdout = decodeCapture(stdoutCapture, this.platform);
				const stderr = decodeCapture(stderrCapture, this.platform);
				resolve({
					exitCode,
					signalName,
					durationMs: Date.now() - start,
					stdout: stdout.text,
					stderr: stderr.text,
					truncated: stdout.truncated || stderr.truncated,
					timedOut: killReason === 'timeout',
					cancelled: killReason === 'cancel'
				});
			};

			const killWindows = (pid: number): void => {
				if (this.taskkill) {
					try {
						const killer = spawn(this.taskkill, ['/PID', String(pid), '/T', '/F'], {
							windowsHide: true,
							stdio: 'ignore',
							shell: false
						});
						killer.on('error', () => {
							try { child.kill(); } catch { /* ignore */ }
						});
						return;
					} catch {
						// fall through
					}
				}
				try { child.kill(); } catch { /* ignore */ }
			};

			const killTree = (reason: 'timeout' | 'cancel'): void => {
				if (settled || !child.pid) {
					return;
				}
				if (!killReason) {
					killReason = reason;
				}
				const pid = child.pid;
				if (this.platform === 'win32') {
					killWindows(pid);
				} else {
					try {
						process.kill(-pid, 'SIGTERM');
					} catch {
						try { child.kill('SIGTERM'); } catch { /* ignore */ }
					}
					killTimer = setTimeout(() => {
						try {
							process.kill(-pid, 'SIGKILL');
						} catch {
							try { child.kill('SIGKILL'); } catch { /* ignore */ }
						}
					}, 2_000);
				}
				// Do not let a stuck tree hang the agent forever.
				forceTimer = setTimeout(() => finish(null, null), 5_000);
			};

			const onAbort = (): void => killTree('cancel');
			opts.signal.addEventListener('abort', onAbort, { once: true });

			child.stdout?.on('data', (chunk: Buffer) => stdoutCapture.push(chunk));
			child.stderr?.on('data', (chunk: Buffer) => stderrCapture.push(chunk));
			child.on('error', error => {
				if (!settled) {
					settled = true;
					cleanup();
					reject(error);
				}
			});
			child.on('close', (code, signal) => finish(code, signal));
			this.activeKill = () => killTree('cancel');
			timeoutTimer = setTimeout(() => killTree('timeout'), opts.timeoutMs);
			if (opts.signal.aborted) {
				killTree('cancel');
			}
		});
	}

	cancelAll(): void {
		this.activeKill?.();
	}

	dispose(): void {
		this.disposed = true;
		this.cancelAll();
	}
}
