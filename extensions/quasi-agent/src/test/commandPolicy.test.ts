/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import {
	DEFAULT_ALLOWED_COMMANDS,
	canRunWithoutShell,
	hasForbiddenCharacters,
	isExactAllowlisted,
	normalizeAllowlist,
	prepareCommand,
	shouldPrompt
} from '../core/tools/commandPolicy';

const LIST = DEFAULT_ALLOWED_COMMANDS;

describe('command allowlist defaults', () => {
	it('contains exactly the approved five read-only git commands', () => {
		assert.deepStrictEqual([...LIST], [
			'git status',
			'git status --short',
			'git diff --stat',
			'git log --oneline -n 20',
			'git branch --show-current',
		]);
	});

	it('does not contain file readers or environment dumps', () => {
		for (const forbidden of ['cat', 'type', 'head', 'tail', 'grep', 'findstr', 'Get-Content', 'more', 'env', 'printenv', 'set', 'Get-ChildItem Env:']) {
			assert.ok(!LIST.some(entry => entry === forbidden || entry.startsWith(`${forbidden} `)), `${forbidden} must not be allowlisted`);
		}
	});

	it('every default entry can run without a shell', () => {
		for (const entry of LIST) {
			assert.strictEqual(canRunWithoutShell(entry), true, entry);
		}
	});
});

describe('exact allowlist matching', () => {
	it('matches exactly', () => {
		assert.strictEqual(isExactAllowlisted('git status', LIST), true);
		assert.strictEqual(isExactAllowlisted('git status --short', LIST), true);
	});

	it('trims leading and trailing spaces only', () => {
		assert.strictEqual(isExactAllowlisted('  git status  ', LIST), true);
		assert.strictEqual(isExactAllowlisted('git status ', LIST), true);
	});

	it('rejects command separators, pipes, redirects, and substitutions', () => {
		const attempts = [
			'git status; rm x',
			'git status;rm x',
			'git status && rm x',
			'git status & rm x',
			'git status | cat',
			'git status > out',
			'git status < in',
			'git status $(touch pwned)',
			'git status `touch pwned`',
			'git status ${HOME}',
			'git status (x)',
			'git status {x}',
			'git status [x]',
		];
		for (const attempt of attempts) {
			assert.strictEqual(isExactAllowlisted(attempt, LIST), false, attempt);
		}
	});

	it('rejects newlines, carriage returns, tabs, and other controls', () => {
		for (const attempt of [
			'git status\nrm x',
			'git status\rrm x',
			'git status\trm x',
			'\tgit status',
			'git status\u0000',
			'git status\u007f',
		]) {
			assert.strictEqual(isExactAllowlisted(attempt, LIST), false, JSON.stringify(attempt));
		}
	});

	it('rejects shell and PowerShell/cmd metacharacters', () => {
		for (const attempt of [
			'git status *',
			'git status ?',
			'git status ~root',
			'git status !x',
			'git status %PATH%',
			'git status ^x',
			'git status @x',
			'git status #comment',
			'git status "quoted"',
			"git status 'quoted'",
			'git status \\\nrm x',
		]) {
			assert.strictEqual(isExactAllowlisted(attempt, LIST), false, attempt);
		}
	});

	it('rejects double spaces and case differences', () => {
		assert.strictEqual(isExactAllowlisted('git  status', LIST), false);
		assert.strictEqual(isExactAllowlisted('GIT STATUS', LIST), false);
		assert.strictEqual(isExactAllowlisted('Git status', LIST), false);
	});

	it('rejects Unicode look-alikes', () => {
		assert.strictEqual(isExactAllowlisted('g\u0456t status', LIST), false);
		assert.strictEqual(isExactAllowlisted('git status\u00a0', LIST), false);
	});

	it('rejects wildcard and pattern entries', () => {
		assert.strictEqual(isExactAllowlisted('git st*', LIST), false);
		assert.strictEqual(isExactAllowlisted('git status?', LIST), false);
	});

	it('never matches an entry with forbidden characters', () => {
		assert.strictEqual(isExactAllowlisted('echo hi', ['echo hi', 'echo hi; rm x']), true);
		assert.strictEqual(isExactAllowlisted('echo hi; rm x', ['echo hi; rm x']), false);
	});

	it('flags forbidden characters directly', () => {
		assert.strictEqual(hasForbiddenCharacters('git status'), false);
		assert.strictEqual(hasForbiddenCharacters('git status; rm'), true);
		assert.strictEqual(hasForbiddenCharacters('git status\n'), true);
		assert.strictEqual(hasForbiddenCharacters('g\u0456t status'), true);
	});
});

describe('allowlist normalization', () => {
	it('drops invalid entries instead of matching them', () => {
		const normalized = normalizeAllowlist([
			'git status',
			' git status ',
			'git  status',
			'git status; rm x',
			'g\u0456t status',
			'git status\t',
			'git show HEAD',
			'echo hello',
			42,
		]);
		assert.deepStrictEqual(normalized, ['git status', 'echo hello']);
	});

	it('deduplicates entries', () => {
		assert.deepStrictEqual(normalizeAllowlist(['git status', 'git status']), ['git status']);
	});

	it('rejects unknown git forms because they cannot be hardened', () => {
		assert.strictEqual(canRunWithoutShell('git show HEAD'), false);
		assert.strictEqual(canRunWithoutShell('echo hello'), true);
	});
});

describe('permission matrix', () => {
	it('always prompts for every command', () => {
		assert.strictEqual(shouldPrompt('always', 'git status', LIST), true);
		assert.strictEqual(shouldPrompt('always', 'rm x', LIST), true);
	});

	it('unlisted runs allowlisted commands and prompts for everything else', () => {
		assert.strictEqual(shouldPrompt('unlisted', 'git status', LIST), false);
		assert.strictEqual(shouldPrompt('unlisted', 'git status; rm x', LIST), true);
		assert.strictEqual(shouldPrompt('unlisted', 'rm x', LIST), true);
	});

	it('never prompts under the never permission', () => {
		assert.strictEqual(shouldPrompt('never', 'git status', LIST), false);
		assert.strictEqual(shouldPrompt('never', 'rm x', LIST), false);
	});
});

describe('prepareCommand', () => {
	it('runs allowlisted git status without a shell and hardened', () => {
		const prepared = prepareCommand('git status', LIST);
		assert.ok(prepared);
		assert.strictEqual(prepared.useShell, false);
		assert.strictEqual(prepared.allowlisted, true);
		assert.deepStrictEqual(prepared.argv, [
			'git', '--no-pager',
			'-c', 'core.fsmonitor=false',
			'-c', 'core.pager=cat',
			'-c', 'log.showSignature=false',
			'status',
		]);
		assert.strictEqual(prepared.command, 'git --no-pager -c core.fsmonitor=false -c core.pager=cat -c log.showSignature=false status');
		assert.strictEqual(prepared.env?.GIT_PAGER, 'cat');
		assert.strictEqual(prepared.env?.GIT_TERMINAL_PROMPT, '0');
		assert.strictEqual(prepared.env?.GIT_OPTIONAL_LOCKS, '0');
		assert.strictEqual(prepared.env?.GIT_CONFIG_KEY_0, 'core.fsmonitor');
		assert.strictEqual(prepared.env?.GIT_CONFIG_VALUE_0, 'false');
		assert.strictEqual('GIT_EXTERNAL_DIFF' in (prepared.env ?? {}), false);
	});

	it('adds --no-ext-diff and --no-textconv to diff and log', () => {
		const diff = prepareCommand('git diff --stat', LIST);
		assert.ok(diff?.argv);
		assert.ok(diff.argv.includes('--no-ext-diff'));
		assert.ok(diff.argv.includes('--no-textconv'));
		const log = prepareCommand('git log --oneline -n 20', LIST);
		assert.ok(log?.argv);
		assert.ok(log.argv.includes('--no-ext-diff'));
		assert.ok(log.argv.includes('--no-textconv'));
		assert.ok(log.argv.includes('log'));
	});

	it('runs non-allowlisted commands through the shell exactly as approved', () => {
		const prepared = prepareCommand('npm test', LIST);
		assert.ok(prepared);
		assert.strictEqual(prepared.useShell, true);
		assert.strictEqual(prepared.allowlisted, false);
		assert.strictEqual(prepared.command, 'npm test');
		assert.strictEqual(prepared.argv, undefined);
	});

	it('trims non-allowlisted commands before approval and execution', () => {
		const prepared = prepareCommand('  rm x  ', LIST);
		assert.ok(prepared);
		assert.strictEqual(prepared.command, 'rm x');
	});

	it('rejects empty and over-long commands', () => {
		assert.strictEqual(prepareCommand('', LIST), undefined);
		assert.strictEqual(prepareCommand('x'.repeat(9_000), LIST), undefined);
	});
});
