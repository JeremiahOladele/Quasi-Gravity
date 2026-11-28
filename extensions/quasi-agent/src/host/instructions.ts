/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { isBinaryBytes } from '../core/attachments';
import {
	InstructionFile,
	MAX_INSTRUCTION_FILE_CHARS,
	MAX_INSTRUCTIONS_TOTAL_CHARS,
	capInstructionText
} from '../core/instructions';
import { isRealPathOutside } from './symlinks';

const INSTRUCTION_FILES: ReadonlyArray<{ readonly name: string; readonly segments: string[] }> = [
	{ name: 'AGENTS.md', segments: ['AGENTS.md'] },
	{ name: '.quasi/instructions.md', segments: ['.quasi', 'instructions.md'] }
];

const MAX_INSTRUCTION_READ_BYTES = MAX_INSTRUCTION_FILE_CHARS * 8;

export interface LoadedInstructions {
	readonly files: InstructionFile[];
}

/**
 * Read project notes only from a trusted workspace. Files whose real path
 * resolves outside the sandbox root are refused.
 */
export async function loadProjectInstructions(
	rootUri: vscode.Uri,
	rootPath: string,
	trusted: boolean,
	enabled: boolean
): Promise<LoadedInstructions> {
	if (!trusted || !enabled) {
		return { files: [] };
	}
	const files: InstructionFile[] = [];
	for (const candidate of INSTRUCTION_FILES) {
		const uri = vscode.Uri.joinPath(rootUri, ...candidate.segments);
		try {
			const stat = await vscode.workspace.fs.stat(uri);
			if (stat.type & vscode.FileType.Directory || stat.size > MAX_INSTRUCTION_READ_BYTES) {
				continue;
			}
			if (await isRealPathOutside(rootPath, uri.fsPath, process.platform === 'win32' || process.platform === 'darwin')) {
				continue;
			}
			const bytes = await vscode.workspace.fs.readFile(uri);
			if (isBinaryBytes(bytes)) {
				continue;
			}
			const text = new TextDecoder('utf-8').decode(bytes);
			const capped = capInstructionText(text);
			files.push({
				name: candidate.name,
				size: new TextEncoder().encode(capped.text).length,
				text: capped.text,
				truncated: capped.truncated
			});
		} catch {
			// Missing or unreadable instructions are simply absent.
		}
	}

	const limited: InstructionFile[] = [];
	let total = 0;
	for (const file of files) {
		const remaining = MAX_INSTRUCTIONS_TOTAL_CHARS - total;
		if (remaining <= 0) {
			break;
		}
		const capped = capInstructionText(file.text, remaining);
		const text = capped.text;
		limited.push({
			name: file.name,
			size: new TextEncoder().encode(text).length,
			text,
			truncated: file.truncated || capped.truncated
		});
		total += text.length;
		if (total >= MAX_INSTRUCTIONS_TOTAL_CHARS) {
			break;
		}
	}
	return { files: limited };
}
