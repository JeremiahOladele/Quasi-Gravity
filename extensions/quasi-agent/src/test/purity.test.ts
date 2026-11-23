/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const FORBIDDEN_BARE = new Set(['vscode', 'fs', 'path', 'os', 'child_process']);

function coreSourceDir(): string {
	return path.join(__dirname, '..', '..', 'src', 'core');
}

function collectSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectSourceFiles(full));
		} else if (entry.name.endsWith('.ts')) {
			out.push(full);
		}
	}
	return out;
}

function isForbidden(specifier: string): boolean {
	return specifier === 'vscode'
		|| specifier.startsWith('node:')
		|| FORBIDDEN_BARE.has(specifier)
		|| FORBIDDEN_BARE.has(specifier.split('/')[0]);
}

function collectProductSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'test') {
				continue;
			}
			out.push(...collectProductSourceFiles(full));
		} else if (entry.name.endsWith('.ts')) {
			out.push(full);
		}
	}
	return out;
}

describe('core purity', () => {
	it('contains no vscode or Node imports', () => {
		const root = coreSourceDir();
		const files = collectSourceFiles(root);
		assert.ok(files.length > 0, 'expected core source files to exist');
		for (const file of files) {
			const lines = fs.readFileSync(file, 'utf8').split('\n');
			for (let i = 0; i < lines.length; i++) {
				const match = /(?:from|require|import)\s*\(?\s*['"]([^'"]+)['"]/.exec(lines[i]);
				if (match && isForbidden(match[1])) {
					assert.fail(`Forbidden import '${match[1]}' in core/${path.relative(root, file)}:${i + 1}`);
				}
			}
		}
	});
});

describe('host process isolation', () => {
	it('only host/commandRunner.ts may import child_process in product code', () => {
		const srcDir = path.join(__dirname, '..', '..', 'src');
		const files = collectProductSourceFiles(srcDir);
		assert.ok(files.length > 0, 'expected product source files to exist');
		const allowed = path.join('host', 'commandRunner.ts');
		for (const file of files) {
			const relative = path.relative(srcDir, file);
			const lines = fs.readFileSync(file, 'utf8').split('\n');
			for (let i = 0; i < lines.length; i++) {
				const match = /(?:from|require|import)\s*\(?\s*['"]([^'"]+)['"]/.exec(lines[i]);
				if (!match) {
					continue;
				}
				const specifier = match[1];
				if ((specifier === 'child_process' || specifier === 'node:child_process') && relative !== allowed) {
					assert.fail(`child_process imported in src/${relative}:${i + 1}; only ${allowed} may import it`);
				}
			}
		}
	});
});
