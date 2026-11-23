/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ApprovalBroker, ApprovalGate, BoundApprovalGate } from '../core/approvals';
import { ApprovalPrompt } from '../core/tools/registry';
import { CommandApprovalDecision, CommandApprovalPrompt, CommandApprover } from '../core/tools/commandTool';

/** Bridges core approval requests to the webview's approval cards. */
export class WebviewApprovalBroker implements ApprovalBroker, CommandApprover {

	private readonly gate = new ApprovalGate();
	private readonly commandGate = new BoundApprovalGate<string>();

	constructor(private readonly post: (message: unknown) => void) { }

	requestApproval(prompt: ApprovalPrompt, signal: AbortSignal): Promise<boolean> {
		const { id, promise } = this.gate.create(prompt, signal);
		this.post({ type: 'approvalRequest', id, toolName: prompt.toolName, reason: prompt.reason, detail: prompt.detail, ...(prompt.diff !== undefined ? { diff: prompt.diff } : {}) });
		return promise.then(approved => {
			this.post({ type: 'approvalResolved', id, approved });
			return approved;
		});
	}

	async approve(prompt: CommandApprovalPrompt, signal: AbortSignal): Promise<CommandApprovalDecision> {
		const { id, promise } = this.commandGate.create(prompt.command, signal);
		this.post({
			type: 'approvalRequest',
			id,
			toolName: 'run_command',
			reason: 'command',
			detail: prompt.detail,
			commandDisplay: prompt.commandDisplay,
			cwdDisplay: prompt.cwdDisplay,
			shellLabel: prompt.shellLabel,
			warnings: prompt.warnings,
			envDisplay: prompt.envDisplay
		});
		const result = await promise;
		this.post({ type: 'approvalResolved', id, approved: result.approved });
		return result.approved
			? { approved: true, command: result.subject }
			: { approved: false };
	}

	resolve(id: string, approved: boolean): void {
		if (this.gate.resolve(id, approved)) {
			return;
		}
		this.commandGate.resolve(id, approved);
	}

	cancelAll(): void {
		this.gate.cancelAll();
		this.commandGate.cancelAll();
	}

	get pendingCount(): number {
		return this.gate.pendingCount + this.commandGate.pendingCount;
	}
}
