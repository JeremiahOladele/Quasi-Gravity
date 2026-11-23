/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CommandInvocation } from '../commandRunner';
import { TerminalPermission } from '../providerApi';

/**
 * Default allowlist. These are EXACT command strings, not patterns.
 *
 * Deliberately excluded: anything that reads file contents (cat, type, head,
 * tail, grep, findstr, Get-Content, more) and anything that dumps the
 * environment (env, printenv, set, Get-ChildItem Env:). No package scripts:
 * `npm test` runs repository code and must prompt.
 *
 * Every git entry is executed hardened (see `prepareCommand`).
 */
export const DEFAULT_ALLOWED_COMMANDS: ReadonlyArray<string> = [
	'git status',
	'git status --short',
	'git diff --stat',
	'git log --oneline -n 20',
	'git branch --show-current',
];

export const MAX_COMMAND_LENGTH = 8_000;
export const MAX_ALLOWLIST_ENTRIES = 200;
export const MAX_ALLOWLIST_ENTRY_LENGTH = 500;

/**
 * Characters that make exact allowlisting unsafe. A command containing any of
 * these is never allowlisted; it prompts (or runs un-approved only under the
 * `never` permission).
 */
const FORBIDDEN_CHARACTERS = /[;&|><`$(){}[\]*?~!%^@#'"]/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const NON_ASCII = /[^\x00-\x7f]/;

export function hasForbiddenCharacters(value: string): boolean {
	return FORBIDDEN_CHARACTERS.test(value)
		|| CONTROL_CHARACTERS.test(value)
		|| NON_ASCII.test(value)
		// Redundant with control characters, kept explicit for the rule.
		|| /\\\r?\n/.test(value);
}

/** Trim only; tabs and control characters are rejected before this is used. */
export function normalizeCommand(value: string): string {
	return value.trim();
}

/**
 * Filter an untrusted setting into usable allowlist entries. Entries that
 * contain forbidden characters, tabs, newlines, non-ASCII, leading/trailing
 * whitespace, or double spaces can never be safely matched without a shell and
 * are dropped.
 */
export function normalizeAllowlist(raw: unknown): string[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const out: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== 'string') {
			continue;
		}
		const trimmed = entry.trim();
		if (trimmed.length === 0 || trimmed.length > MAX_ALLOWLIST_ENTRY_LENGTH) {
			continue;
		}
		if (entry !== trimmed || /\s{2,}/.test(entry) || /[ \t]$/.test(entry)) {
			continue;
		}
		if (hasForbiddenCharacters(trimmed)) {
			continue;
		}
		if (!canRunWithoutShell(trimmed)) {
			continue;
		}
		if (!out.includes(trimmed)) {
			out.push(trimmed);
		}
		if (out.length >= MAX_ALLOWLIST_ENTRIES) {
			break;
		}
	}
	return out;
}

/** Exact, case-sensitive match after trimming. No wildcards or patterns. */
export function isExactAllowlisted(rawCommand: string, allowlist: ReadonlyArray<string>): boolean {
	if (rawCommand.length === 0 || rawCommand.length > MAX_COMMAND_LENGTH) {
		return false;
	}
	if (hasForbiddenCharacters(rawCommand)) {
		return false;
	}
	const command = normalizeCommand(rawCommand);
	if (command.length === 0) {
		return false;
	}
	for (const entry of allowlist) {
		if (entry === command && canRunWithoutShell(entry)) {
			return true;
		}
	}
	return false;
}

export function shouldPrompt(permission: TerminalPermission, rawCommand: string, allowlist: ReadonlyArray<string>): boolean {
	if (permission === 'always') {
		return true;
	}
	if (permission === 'never') {
		return false;
	}
	return !isExactAllowlisted(rawCommand, allowlist);
}

const GIT_ENV: Readonly<Record<string, string>> = {
	GIT_PAGER: 'cat',
	PAGER: 'cat',
	GIT_TERMINAL_PROMPT: '0',
	GIT_OPTIONAL_LOCKS: '0',
	GIT_CONFIG_COUNT: '3',
	GIT_CONFIG_KEY_0: 'core.fsmonitor',
	GIT_CONFIG_VALUE_0: 'false',
	GIT_CONFIG_KEY_1: 'core.pager',
	GIT_CONFIG_VALUE_1: 'cat',
	GIT_CONFIG_KEY_2: 'log.showSignature',
	GIT_CONFIG_VALUE_2: 'false',
};

const GIT_ENV_DISPLAY: ReadonlyArray<string> = [
	'GIT_PAGER=cat',
	'PAGER=cat',
	'GIT_TERMINAL_PROMPT=0',
	'GIT_OPTIONAL_LOCKS=0',
	'GIT_CONFIG_COUNT=3',
	'GIT_CONFIG_KEY_0=core.fsmonitor',
	'GIT_CONFIG_VALUE_0=false',
	'GIT_CONFIG_KEY_1=core.pager',
	'GIT_CONFIG_VALUE_1=cat',
	'GIT_CONFIG_KEY_2=log.showSignature',
	'GIT_CONFIG_VALUE_2=false',
];

const GIT_GLOBAL_ARGS: ReadonlyArray<string> = [
	'git',
	'--no-pager',
	'-c', 'core.fsmonitor=false',
	'-c', 'core.pager=cat',
	'-c', 'log.showSignature=false',
];

/** Whether an exact allowlist entry can be executed without a shell. */
export function canRunWithoutShell(command: string): boolean {
	const argv = argvFromExactCommand(command);
	if (!argv) {
		return false;
	}
	return argv[0] !== 'git' || hardenedGitArgv(argv) !== undefined;
}

function hardenedGitArgv(argv: ReadonlyArray<string>): string[] | undefined {
	if (argv[0] !== 'git' || argv.length < 2) {
		return undefined;
	}
	const subcommand = argv[1];
	const rest = argv.slice(2);
	switch (subcommand) {
		case 'status':
			return [...GIT_GLOBAL_ARGS, 'status', ...rest];
		case 'branch':
			return [...GIT_GLOBAL_ARGS, 'branch', ...rest];
		case 'diff':
		case 'log':
			// --no-ext-diff and --no-textconv disable repository-configured
			// external diff drivers and textconv filters.
			return [...GIT_GLOBAL_ARGS, subcommand, '--no-ext-diff', '--no-textconv', ...rest];
		default:
			return undefined;
	}
}

export interface PreparedCommand extends CommandInvocation {
	/** The model's command after trimming. */
	readonly rawCommand: string;
	readonly allowlisted: boolean;
}

function argvFromExactCommand(command: string): string[] | undefined {
	if (hasForbiddenCharacters(command)) {
		return undefined;
	}
	const parts = command.split(' ');
	if (parts.length === 0 || parts.some(part => part.length === 0)) {
		return undefined;
	}
	return parts;
}

/**
 * Build the exact invocation that will run and be shown on the card. Allowlisted
 * commands run without a shell; git entries are hardened. Everything else is
 * returned as a shell invocation of the trimmed command.
 */
export function prepareCommand(rawCommand: string, allowlist: ReadonlyArray<string>): PreparedCommand | undefined {
	const command = normalizeCommand(rawCommand);
	if (command.length === 0 || command.length > MAX_COMMAND_LENGTH) {
		return undefined;
	}
	const allowlisted = isExactAllowlisted(rawCommand, allowlist);
	if (!allowlisted) {
		return {
			rawCommand: command,
			command,
			useShell: true,
			allowlisted: false,
		};
	}

	const argv = argvFromExactCommand(command);
	if (!argv) {
		return undefined;
	}
	if (argv[0] === 'git') {
		const hardened = hardenedGitArgv(argv);
		if (!hardened) {
			// Unknown git forms are not allowlistable (they are filtered out
			// before matching), so this should be unreachable.
			return undefined;
		}
		return {
			rawCommand: command,
			command: hardened.join(' '),
			argv: hardened,
			useShell: false,
			allowlisted: true,
			env: GIT_ENV,
			envDisplay: GIT_ENV_DISPLAY,
		};
	}

	return {
		rawCommand: command,
		command,
		argv,
		useShell: false,
		allowlisted: true,
	};
}
