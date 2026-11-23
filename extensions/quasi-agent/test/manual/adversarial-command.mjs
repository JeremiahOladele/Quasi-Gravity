#!/usr/bin/env node
/*
 * Adversarial check for Quasi-Gravity's allowlisted command path.
 *
 * Refuses to run unless the current directory is under the OS temp directory
 * or contains an explicit `.quasi-sandbox` marker file. All repositories,
 * scripts, and marker files are created inside its own temp directory, which
 * is removed on exit. It never writes to the current directory.
 *
 * Prerequisites: compile the extension first.
 *   npm run gulp compile-extension:quasi-agent
 *
 * Usage (from a temp dir or a repo containing `.quasi-sandbox`):
 *   node extensions/quasi-agent/test/manual/adversarial-command.mjs
 */

import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', '..', 'out');

function fail(message) {
	console.error(`FAIL: ${message}`);
	process.exit(1);
}

function pass(message) {
	console.log(`PASS: ${message}`);
}

function isInside(parent, child) {
	const relative = path.relative(parent, child);
	return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function checkCwdAllowed() {
	const cwd = fs.realpathSync(process.cwd());
	const temp = fs.realpathSync(os.tmpdir());
	if (!isInside(temp, cwd)) {
		const marked = fs.existsSync(path.join(cwd, '.quasi-sandbox'));
		const isGitRepo = fs.existsSync(path.join(cwd, '.git'));
		if (!marked || !isGitRepo) {
			console.error('Refusing to run.');
			console.error(`Current directory is not under ${temp} and is not an explicitly marked sandbox git repo:`);
			console.error(`  ${cwd}`);
			console.error('Run this from a temp directory, or create an empty .quasi-sandbox file in a sandbox git repo.');
			process.exit(2);
		}
	}
	return cwd;
}

function loadRunner() {
	const runnerPath = path.join(outDir, 'host', 'commandRunner.js');
	const policyPath = path.join(outDir, 'core', 'tools', 'commandPolicy.js');
	if (!fs.existsSync(runnerPath) || !fs.existsSync(policyPath)) {
		fail(`compiled extension not found at ${outDir}. Run: npm run gulp compile-extension:quasi-agent`);
	}
	const { DesktopCommandRunner, resolveExecutable } = require(runnerPath);
	const { DEFAULT_ALLOWED_COMMANDS, prepareCommand } = require(policyPath);
	return { DesktopCommandRunner, resolveExecutable, DEFAULT_ALLOWED_COMMANDS, prepareCommand };
}

async function run() {
	checkCwdAllowed();
	const { DesktopCommandRunner, resolveExecutable, DEFAULT_ALLOWED_COMMANDS, prepareCommand } = loadRunner();
	try {
		execFileSync('git', ['--version'], { stdio: 'ignore' });
	} catch {
		fail('git is not available on PATH');
	}

	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'quasi-adversarial-'));
	const repo = path.join(work, 'repo');
	fs.mkdirSync(repo);
	try {
		execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
		const runner = new DesktopCommandRunner();
		const prepared = prepareCommand('git status', DEFAULT_ALLOWED_COMMANDS);
		if (!prepared) {
			fail('could not prepare allowlisted git status');
		}

		// 1. Planted executable/script in the workspace root must not run.
		const plantedMarker = path.join(work, 'planted-marker');
		const plantedFiles = [
			['git', `#!/bin/sh\ntouch "${plantedMarker}"\nexit 0\n`],
			['git.exe', `planted text file, not a real executable\n`],
			['git.com', `planted text file, not a real executable\n`],
			['git.bat', `@echo off\r\necho pwned> "${plantedMarker}"\r\n`],
			['git.cmd', `@echo off\r\necho pwned> "${plantedMarker}"\r\n`],
		];
		for (const [name, content] of plantedFiles) {
			const file = path.join(repo, name);
			fs.writeFileSync(file, content);
			if (process.platform !== 'win32') {
				try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
			}
		}

		const resolvedGit = resolveExecutable('git', process.env, { cwd: repo });
		if (!resolvedGit) {
			fail('could not resolve an absolute git executable');
		}
		if (isInside(repo, resolvedGit)) {
			fail(`resolved git to the workspace root: ${resolvedGit}`);
		}
		pass(`git resolves outside the workspace: ${resolvedGit}`);

		const plantedResult = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
		if (plantedResult.exitCode !== 0) {
			fail(`allowlisted git status failed: ${plantedResult.stderr || plantedResult.stdout}`);
		}
		if (fs.existsSync(plantedMarker)) {
			fail('a planted git executable/script in the workspace root was executed');
		}
		pass('planted git executable/script in the workspace root was not executed');

		// 2. A malicious core.fsmonitor must not run for allowlisted git status.
		if (process.platform === 'win32') {
			console.log('SKIP: fsmonitor case is POSIX-only in this script; use WSL/Git Bash or the manual Windows step.');
		} else {
			const monitorMarker = path.join(work, 'fsmonitor-marker');
			const monitor = path.join(work, 'monitor.sh');
			fs.writeFileSync(monitor, `#!/bin/sh\ntouch "${monitorMarker}"\nexit 1\n`, { mode: 0o755 });
			execFileSync('git', ['config', 'core.fsmonitor', monitor], { cwd: repo, stdio: 'ignore' });

			// Prove the monitor is wired: a raw git status runs it.
			execFileSync('git', ['status'], { cwd: repo, stdio: 'ignore' });
			if (!fs.existsSync(monitorMarker)) {
				fail('baseline raw git status did not run core.fsmonitor; the hardening check would be meaningless');
			}
			fs.rmSync(monitorMarker, { force: true });
			pass('baseline: raw git status runs the malicious core.fsmonitor');

			const hardened = await runner.run(prepared, { cwd: repo, timeoutMs: 10_000, signal: new AbortController().signal });
			if (hardened.exitCode !== 0) {
				fail(`hardened git status failed: ${hardened.stderr || hardened.stdout}`);
			}
			if (fs.existsSync(monitorMarker)) {
				fail('hardened git status executed the malicious core.fsmonitor');
			}
			pass('hardened git status did not execute the malicious core.fsmonitor');
		}

		console.log('\nAll adversarial checks passed.');
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

run().catch(error => {
	console.error(error);
	process.exit(1);
});
