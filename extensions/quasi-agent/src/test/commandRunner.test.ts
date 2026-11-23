/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ByteCapture, DesktopCommandRunner, buildChildEnv, resolveExecutable, splitPathEntries } from '../host/commandRunner';
import { CommandInvocation } from '../core/commandRunner';
import { DEFAULT_ALLOWED_COMMANDS, prepareCommand } from '../core/tools/commandPolicy';

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function shellCommand(command: string): CommandInvocation {
	const prepared = prepareCommand(command, []);
	assert.ok(prepared, `expected '${command}' to be preparable`);
	return prepared;
}

describe('splitPathEntries', () => {
	it('drops empty, relative, dot, and cwd entries', () => {
		assert.deepStrictEqual(
			splitPathEntries('/usr/bin::relative:.:/bin:/workspace', 'linux', '/workspace'),
			['/usr/bin', '/bin']
		);
	});

	it('handles Windows separators, quotes, and drive-relative entries', () => {
		const entries = splitPathEntries('C:\\Windows;"C:\\Program Files\\Git";;.;relative;D:\\Tools', 'win32', 'C:\\repo');
		assert.deepStrictEqual(entries, ['C:\\Windows', 'C:\\Program Files\\Git', 'D:\\Tools']);
	});
});

describe('buildChildEnv', () => {
	it('removes VS Code and Electron host internals and GIT_EXTERNAL_DIFF', () => {
		const env = buildChildEnv({
			KEEP_ME: 'yes',
			HOME: '/home/me',
			VSCODE_IPC_HOOK: 'x',
			VSCODE_PID: '1',
			ELECTRON_RUN_AS_NODE: '1',
			ELECTRON_NO_ATTACH_CONSOLE: '1',
			CHROME_CRASHPAD_PIPE_NAME: 'x',
			GIT_EXTERNAL_DIFF: '/tmp/evil',
		}, 'linux');
		assert.strictEqual(env.KEEP_ME, 'yes');
		assert.strictEqual(env.HOME, '/home/me');
		assert.strictEqual(env.VSCODE_IPC_HOOK, undefined);
		assert.strictEqual(env.VSCODE_PID, undefined);
		assert.strictEqual(env.ELECTRON_RUN_AS_NODE, undefined);
		assert.strictEqual(env.ELECTRON_NO_ATTACH_CONSOLE, undefined);
		assert.strictEqual(env.CHROME_CRASHPAD_PIPE_NAME, undefined);
		assert.strictEqual(env.GIT_EXTERNAL_DIFF, undefined);
		assert.strictEqual(env.NoDefaultCurrentDirectoryInExePath, undefined);
	});

	it('sets NoDefaultCurrentDirectoryInExePath on Windows and applies overrides', () => {
		const env = buildChildEnv({ KEEP_ME: 'yes' }, 'win32', { GIT_PAGER: 'cat' });
		assert.strictEqual(env.KEEP_ME, 'yes');
		assert.strictEqual(env.NoDefaultCurrentDirectoryInExePath, '1');
		assert.strictEqual(env.GIT_PAGER, 'cat');
	});
});

describe('resolveExecutable', () => {
	it('uses absolute PATH entries and never the cwd', () => {
		const cwd = '/workspace';
		const existing = new Set([
			path.posix.join(cwd, 'git'),
			'/trusted/bin/git',
		]);
		const resolved = resolveExecutable('git', {
			PATH: `.:relative:${cwd}:/trusted/bin`
		}, {
			platform: 'linux',
			cwd,
			fileExists: candidate => existing.has(candidate)
		});
		assert.strictEqual(resolved, '/trusted/bin/git');
	});

	it('ignores a planted executable in the Windows cwd', () => {
		const cwd = 'C:\\repo';
		const existing = new Set([
			'C:\\repo\\git.exe',
			'C:\\Tools\\git.exe',
		]);
		const resolved = resolveExecutable('git', {
			SystemRoot: 'C:\\Windows',
			PATH: '.;C:\\Tools',
		}, {
			platform: 'win32',
			cwd,
			fileExists: candidate => existing.has(candidate)
		});
		assert.strictEqual(resolved, 'C:\\Tools\\git.exe');
	});

	it('returns undefined for relative names with a path', () => {
		assert.strictEqual(resolveExecutable('./git', { PATH: '/usr/bin' }, { platform: 'linux', fileExists: () => true }), undefined);
	});
});

describe('ByteCapture', () => {
	it('keeps the head and tail and reports truncation', () => {
		const capture = new ByteCapture(4, 4);
		capture.push(Buffer.from('abcdefghij'));
		assert.strictEqual(capture.total, 10);
		assert.strictEqual(capture.head.toString(), 'abcd');
		assert.strictEqual(capture.tailBytes.toString(), 'ghij');
		assert.strictEqual(capture.truncated, true);
	});

	it('does not mark a fully captured stream as truncated', () => {
		const capture = new ByteCapture(4, 4);
		capture.push(Buffer.from('abcdef'));
		assert.strictEqual(capture.total, 6);
		assert.strictEqual(capture.head.toString(), 'abcd');
		assert.strictEqual(capture.tailBytes.toString(), 'ef');
		assert.strictEqual(capture.truncated, false);
	});
});

describe('DesktopCommandRunner integration', function () {
	this.timeout(30_000);
	let dirs: string[] = [];
	function makeDir(prefix: string): string {
		const dir = tempDir(prefix);
		dirs.push(dir);
		return dir;
	}
	afterEach(() => {
		for (const dir of dirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		dirs = [];
	});

	it('runs allowlisted git status without a shell', async function () {
		const repo = makeDir('quasi-cmd-repo-');
		execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
		const runner = new DesktopCommandRunner();
		const prepared = prepareCommand('git status', DEFAULT_ALLOWED_COMMANDS);
		assert.ok(prepared);
		const result = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
		assert.strictEqual(result.cancelled, false);
		assert.strictEqual(result.exitCode, 0, result.stderr);
		assert.match(result.stdout, /branch/i);
	});

	it('does not run a planted git script in the workspace root', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const repo = makeDir('quasi-cmd-planted-');
		execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
		const marker = path.join(repo, 'planted-marker');
		const planted = path.join(repo, 'git');
		fs.writeFileSync(planted, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
		const runner = new DesktopCommandRunner();
		const prepared = prepareCommand('git status', DEFAULT_ALLOWED_COMMANDS);
		assert.ok(prepared);
		const result = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
		assert.strictEqual(result.exitCode, 0, result.stderr);
		assert.strictEqual(fs.existsSync(marker), false, 'planted git script must not run');
	});

	it('disables a malicious core.fsmonitor for allowlisted git status', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const repo = makeDir('quasi-cmd-fsmonitor-');
		const scripts = makeDir('quasi-cmd-scripts-');
		execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
		const marker = path.join(scripts, 'fsmonitor-marker');
		const monitor = path.join(scripts, 'monitor.sh');
		fs.writeFileSync(monitor, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
		execFileSync('git', ['config', 'core.fsmonitor', monitor], { cwd: repo, stdio: 'ignore' });

		// Baseline: a raw git status does invoke the configured monitor.
		execFileSync('git', ['status'], { cwd: repo, stdio: 'ignore' });
		assert.strictEqual(fs.existsSync(marker), true, 'expected the malicious monitor to run without hardening');
		fs.rmSync(marker, { force: true });

		const runner = new DesktopCommandRunner();
		const prepared = prepareCommand('git status', DEFAULT_ALLOWED_COMMANDS);
		assert.ok(prepared);
		const result = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
		assert.strictEqual(result.exitCode, 0, result.stderr);
		assert.strictEqual(fs.existsSync(marker), false, 'hardened git status must not run core.fsmonitor');
	});

	it('removes GIT_EXTERNAL_DIFF and disables diff.external for allowlisted git diff', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const repo = makeDir('quasi-cmd-extdiff-');
		execFileSync('git', ['init', '-q'], { cwd: repo });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
		execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
		fs.writeFileSync(path.join(repo, 'file.txt'), 'one\n');
		execFileSync('git', ['add', 'file.txt'], { cwd: repo });
		execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
		fs.appendFileSync(path.join(repo, 'file.txt'), 'two\n');
		const marker = path.join(repo, 'extdiff-marker');
		const external = path.join(repo, 'external.sh');
		fs.writeFileSync(external, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });

		// Baseline: an inherited GIT_EXTERNAL_DIFF runs.
		execFileSync('git', ['diff'], { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_EXTERNAL_DIFF: external } });
		assert.strictEqual(fs.existsSync(marker), true, 'expected the external diff to run without hardening');
		fs.rmSync(marker, { force: true });

		// Also configure it in the repo; --no-ext-diff must disable it.
		execFileSync('git', ['config', 'diff.external', external], { cwd: repo });
		const runner = new DesktopCommandRunner({ env: { ...process.env, GIT_EXTERNAL_DIFF: external } });
		const allowlist = [...DEFAULT_ALLOWED_COMMANDS, 'git diff'];
		const prepared = prepareCommand('git diff', allowlist);
		assert.ok(prepared);
		const result = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
		assert.strictEqual(result.exitCode, 0, result.stderr);
		assert.strictEqual(fs.existsSync(marker), false, 'hardened git diff must not run external diff helpers');
	});

	it('kills a child and grandchild on timeout', async function () {
		const dir = makeDir('quasi-cmd-timeout-');
		const marker = path.join(dir, 'grandchild-marker');
		const script = path.join(dir, 'tree.js');
		fs.writeFileSync(script, `
const { spawn } = require('child_process');
const marker = process.argv[2];
spawn(process.execPath, ['-e', \`setTimeout(() => { require('fs').writeFileSync(\${JSON.stringify(marker)}, 'x'); }, 1500);\`], { stdio: 'ignore' });
setTimeout(() => {}, 10000);
`);
		const command = `"${process.execPath}" "${script}" "${marker}"`;
		const runner = new DesktopCommandRunner();
		const result = await runner.run(shellCommand(command), { cwd: dir, timeoutMs: 1_000, signal: new AbortController().signal });
		assert.strictEqual(result.timedOut, true);
		await new Promise(resolve => setTimeout(resolve, 2_500));
		assert.strictEqual(fs.existsSync(marker), false, 'grandchild must be killed with the process tree');
	});

	it('kills a child and grandchild on abort', async function () {
		const dir = makeDir('quasi-cmd-abort-');
		const marker = path.join(dir, 'grandchild-marker');
		const script = path.join(dir, 'tree.js');
		fs.writeFileSync(script, `
const { spawn } = require('child_process');
const marker = process.argv[2];
spawn(process.execPath, ['-e', \`setTimeout(() => { require('fs').writeFileSync(\${JSON.stringify(marker)}, 'x'); }, 1500);\`], { stdio: 'ignore' });
setTimeout(() => {}, 10000);
`);
		const command = `"${process.execPath}" "${script}" "${marker}"`;
		const runner = new DesktopCommandRunner();
		const controller = new AbortController();
		const running = runner.run(shellCommand(command), { cwd: dir, timeoutMs: 10_000, signal: controller.signal });
		setTimeout(() => controller.abort(), 200);
		const result = await running;
		assert.strictEqual(result.cancelled, true);
		await new Promise(resolve => setTimeout(resolve, 2_500));
		assert.strictEqual(fs.existsSync(marker), false, 'grandchild must be killed with the process tree');
	});

	it('ignores stdin so interactive commands fail fast', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const dir = makeDir('quasi-cmd-stdin-');
		const runner = new DesktopCommandRunner();
		const result = await runner.run(shellCommand('cat'), { cwd: dir, timeoutMs: 5_000, signal: new AbortController().signal });
		assert.strictEqual(result.timedOut, false);
		assert.strictEqual(result.exitCode, 0);
	});
});

describe('DesktopCommandRunner Windows shell quoting', function () {
	this.timeout(30_000);
	function makeDir(prefix: string): string {
		return tempDir(prefix);
	}

	it('passes quotes and & through cmd.exe verbatim', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const dir = makeDir('quasi-cmd-quoting-');
		try {
			const runner = new DesktopCommandRunner({ shellId: 'cmd', cwd: dir });
			const result = await runner.run(shellCommand('echo "a b" & echo c'), { cwd: dir, timeoutMs: 10_000, signal: new AbortController().signal });
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.match(result.stdout, /a b/);
			assert.match(result.stdout, /c/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('passes quotes and & through PowerShell', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const dir = makeDir('quasi-cmd-pwsh-');
		try {
			const runner = new DesktopCommandRunner({ shellId: 'powershell', cwd: dir });
			const result = await runner.run(shellCommand('Write-Output "a b"; Write-Output c'), { cwd: dir, timeoutMs: 10_000, signal: new AbortController().signal });
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.match(result.stdout, /a b/);
			assert.match(result.stdout, /c/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
