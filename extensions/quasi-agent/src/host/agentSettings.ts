/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { clampMaxIterations } from '../core/agentConfig';
import { DEFAULT_ALLOWED_COMMANDS, normalizeAllowlist } from '../core/tools/commandPolicy';

/**
 * Read `quasi.agent.allowedCommands`. The setting is application-scoped and
 * device-local: it is never exported and import ignores it. Invalid entries are
 * dropped by `normalizeAllowlist`; an explicitly empty array stays empty.
 */
export function readAllowedCommands(): ReadonlyArray<string> {
	const raw = vscode.workspace.getConfiguration('quasi').get<unknown>('agent.allowedCommands');
	if (raw === undefined || !Array.isArray(raw)) {
		return [...DEFAULT_ALLOWED_COMMANDS];
	}
	return normalizeAllowlist(raw);
}

/** Read `quasi.agent.useProjectInstructions`; invalid values fall back to true. */
export function readUseProjectInstructions(): boolean {
	const raw = vscode.workspace.getConfiguration('quasi').get<unknown>('agent.useProjectInstructions');
	return typeof raw === 'boolean' ? raw : true;
}

/** Read `quasi.agent.saveHistory`; invalid values fall back to true. */
export function readSaveHistory(): boolean {
	const raw = vscode.workspace.getConfiguration('quasi').get<unknown>('agent.saveHistory');
	return typeof raw === 'boolean' ? raw : true;
}

/** Read `quasi.agent.maxIterations`, clamped to 1-100. */
export function readMaxIterations(): number {
	return clampMaxIterations(vscode.workspace.getConfiguration('quasi').get<unknown>('agent.maxIterations'));
}
