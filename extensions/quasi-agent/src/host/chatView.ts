/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { runAgentLoop } from '../core/agentLoop';
import { buildPromptWithAttachments } from '../core/attachments';
import {
	ConversationRecordV1,
	StoredProviderIdentity,
	buildConversationRecord,
	createConversationId
} from '../core/history';
import { InstructionFile, buildProjectNotesContext, instructionNotices } from '../core/instructions';
import { MarkdownBlock, isAllowedLink, parseMarkdown } from '../core/markdown';
import { ConversationUsage, StoredAttachment, dropEmptyAssistant, toProviderMessages } from '../core/messages';
import { ActiveProviderInfo, ChatMessage, ProvidersApiV1 } from '../core/providerApi';
import { buildSystemPrompt } from '../core/prompt';
import { parseWebviewToHost } from '../core/protocol';
import { toVisibleOutput } from '../core/tools/commandDisplay';
import { CommandDisplayInfo, CommandResultInfo, createCommandTool } from '../core/tools/commandTool';
import { BulkChangeGuard } from '../core/tools/bulkGuard';
import { resolveSandboxPath } from '../core/tools/pathPolicy';
import { ToolDef, createBoundary } from '../core/tools/registry';
import { isSensitivePath } from '../core/tools/secretFiles';
import { UndoBook, planRevert } from '../core/tools/undo';
import { readAllowedCommands, readMaxIterations, readSaveHistory, readUseProjectInstructions } from './agentSettings';
import { AttachmentManager } from './attachments';
import { WebviewApprovalBroker } from './approvals';
import { DesktopCommandRunner } from './commandRunner';
import { DiffContentProvider } from './diffProvider';
import { AppliedChange, createEditTools } from './editTools';
import { FileWriter, readCurrentText } from './fileWriter';
import { loadProjectInstructions } from './instructions';
import { PreviewProvider } from './preview';
import { ConversationStore } from './storage';
import { getProvidersApi } from './providerApi';
import { createReadTools } from './toolsFs';
import { osName, resolveWorkspaceContext, today } from './workspace';

type DisplayEntry =
	| { kind: 'user'; text: string; attachments?: ReadonlyArray<StoredAttachment>; hadSensitiveAttachment?: boolean }
	| { kind: 'assistant'; text: string; id: string; blocks: MarkdownBlock[]; usage?: ConversationUsage }
	| { kind: 'notice'; text: string }
	| { kind: 'tool'; name: string; args: string; summary: string; isError: boolean; sensitive?: boolean }
	| { kind: 'change'; id: string; path: string; summary: string; canRevert: boolean; diff?: string; diffTruncated?: boolean; undoUnavailable?: boolean };

type AssistantEntry = Extract<DisplayEntry, { kind: 'assistant' }>;
type ToolEntry = Extract<DisplayEntry, { kind: 'tool' }>;

interface ProviderIdentity {
	readonly kind: string;
	readonly host?: string;
}

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {

	private view: vscode.WebviewView | undefined;
	private viewDisposables: vscode.Disposable[] = [];
	private api: ProvidersApiV1 | undefined;
	private apiResolved = false;
	private apiDisposable: vscode.Disposable | undefined;

	private entries: DisplayEntry[] = [];
	private providerHistory: ChatMessage[] = [];
	private streaming = false;
	private abort: AbortController | undefined;
	private generation = 0;
	private lastIdentity: ProviderIdentity | undefined;
	private pendingSwitchCheck = false;
	private currentAssistant: AssistantEntry | undefined;
	private lastToolEntry: ToolEntry | undefined;
	private markdownTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingMarkdownEntry: AssistantEntry | undefined;
	private messageCounter = 0;
	private readonly refusedModels = new Set<string>();
	private readonly shownNotices = new Set<string>();
	private readonly approvals: WebviewApprovalBroker;
	private readonly undo = new UndoBook();
	private readonly guard = new BulkChangeGuard();
	private readonly diffProvider = new DiffContentProvider();
	private readonly writer = new FileWriter();
	private readonly commandRunner = new DesktopCommandRunner();
	private readonly attachments = new AttachmentManager(() => this.postAttachments());
	private readonly previews = new PreviewProvider();
	private readonly store: ConversationStore;
	private lastProjectContext: string | undefined;
	private conversationId = createConversationId();
	private conversationCreatedAt = new Date().toISOString();
	private conversationTitle: string | undefined;
	private lastStoredProvider: StoredProviderIdentity | undefined;
	private usageWarned = false;
	private firstWriteNoticed = false;
	private firstCommandNoticed = false;
	private lastRootPath: string | undefined;

	constructor(context: vscode.ExtensionContext) {
		this.extensionUri = context.extensionUri;
		this.approvals = new WebviewApprovalBroker(message => this.post(message));
		this.store = new ConversationStore(context, async () => {
			await this.ensureApi();
			const api = this.api;
			return api ? (text: string) => api.redactForStorage(text) : undefined;
		});
	}

	private readonly extensionUri: vscode.Uri;

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.clearViewDisposables();
		view.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
		view.webview.html = this.getHtml(view.webview);
		this.viewDisposables.push(view.webview.onDidReceiveMessage(raw => this.onMessage(raw)));
		this.viewDisposables.push(view.onDidChangeVisibility(() => {
			if (!view.visible) {
				this.approvals.cancelAll();
			}
		}));
		this.viewDisposables.push(view.onDidDispose(() => this.handleViewDisposed()));
		void this.ensureApi();
	}

	newChat(): void {
		this.generation++;
		this.stopInternal();
		this.clearMarkdownTimer();
		this.entries = [];
		this.providerHistory = [];
		this.currentAssistant = undefined;
		this.lastToolEntry = undefined;
		this.lastIdentity = undefined;
		this.conversationId = createConversationId();
		this.conversationCreatedAt = new Date().toISOString();
		this.conversationTitle = undefined;
		this.lastStoredProvider = undefined;
		this.usageWarned = false;
		this.undo.clear();
		this.guard.reset();
		this.diffProvider.clear();
		this.attachments.clearAll();
		this.lastProjectContext = undefined;
		this.firstCommandNoticed = false;
		this.post({ type: 'cleared' });
		this.postProjectInstructions([]);
		this.post({ type: 'undoState', canRevertAll: false });
		this.postState();
		this.postUsage();
	}

	async addCurrentFile(): Promise<void> {
		await this.attachments.addCurrentFile();
	}

	async addSelection(): Promise<void> {
		await this.attachments.addSelection();
	}

	async addFile(uri: vscode.Uri): Promise<void> {
		await this.attachments.addFile(uri);
	}

	private postAttachments(): void {
		this.post({ type: 'attachments', attachments: this.attachments.list() });
	}

	private continueAfterCap(): void {
		if (this.streaming) {
			return;
		}
		void this.send('Continue');
	}

	private totalUsage(): ConversationUsage | undefined {
		let inputTokens = 0;
		let outputTokens = 0;
		for (const entry of this.entries) {
			if (entry.kind !== 'assistant' || !entry.usage) {
				continue;
			}
			inputTokens += entry.usage.inputTokens ?? 0;
			outputTokens += entry.usage.outputTokens ?? 0;
		}
		if (inputTokens === 0 && outputTokens === 0) {
			return undefined;
		}
		return {
			...(inputTokens > 0 ? { inputTokens } : {}),
			...(outputTokens > 0 ? { outputTokens } : {})
		};
	}

	private onUsage(usage: ConversationUsage | undefined): void {
		if (!usage || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
			return;
		}
		if (this.currentAssistant) {
			this.currentAssistant.usage = usage;
		}
		this.postUsage(usage);
		const contextLength = this.api?.getActive()?.capabilities.contextLength;
		if (contextLength && usage.inputTokens !== undefined && usage.inputTokens / contextLength >= 0.9 && !this.usageWarned) {
			this.usageWarned = true;
			this.onNotice('Approaching the model context limit. Older tool results may be compacted; start a new chat for more room.');
		}
	}

	private postUsage(reply?: ConversationUsage): void {
		const total = this.totalUsage();
		const contextLength = this.api?.getActive()?.capabilities.contextLength;
		const contextFill = reply?.inputTokens !== undefined && contextLength ? reply.inputTokens / contextLength : undefined;
		this.post({
			type: 'usage',
			...(reply ? { reply } : {}),
			...(total ? { total } : {}),
			...(contextLength ? { contextLength } : {}),
			...(contextFill !== undefined ? { contextFill } : {})
		});
	}

	private postProjectInstructions(files: ReadonlyArray<InstructionFile>): void {
		this.post({ type: 'projectInstructions', files: instructionNotices(files) });
	}

	private async previewInstructions(): Promise<void> {
		if (!this.lastProjectContext) {
			this.post({ type: 'notice', text: 'Project notes have not been loaded yet.' });
			return;
		}
		await this.previews.open('Project-notes-sent', this.lastProjectContext);
	}

	async revealHistory(): Promise<void> {
		await this.store.reveal();
	}

	async deleteAllHistory(): Promise<void> {
		const confirmed = await vscode.window.showWarningMessage(
			'Delete all saved chat history for this workspace? This cannot be undone.',
			{ modal: true },
			'Delete all'
		);
		if (confirmed !== 'Delete all') {
			return;
		}
		await this.store.deleteAll();
		this.newChat();
		void vscode.window.showInformationMessage('Quasi: deleted all saved chat history for this workspace.');
	}

	async showHistory(): Promise<void> {
		if (this.streaming) {
			void vscode.window.showInformationMessage('Quasi: stop the current reply before opening history.');
			return;
		}
		const records = await this.store.list();
		if (records.length === 0) {
			void vscode.window.showInformationMessage('Quasi: no saved chat history for this workspace. History is stored locally and is never synced or exported. Use "Quasi: Reveal Chat History Folder" to open it.');
			return;
		}
		type HistoryItem = vscode.QuickPickItem & { historyId?: string; deleteAll?: boolean };
		const items: HistoryItem[] = records.map(stored => ({
			label: stored.record.title || 'Untitled chat',
			description: `${stored.record.provider.providerName} · ${stored.record.provider.model}`,
			detail: new Date(stored.record.updatedAt).toLocaleString(),
			historyId: stored.record.id
		}));
		items.unshift({ label: 'Delete all chat history…', description: 'Stored locally in this workspace', deleteAll: true });
		const picked = await vscode.window.showQuickPick(items, {
			title: 'Quasi Chat History',
			placeHolder: 'Stored locally in this workspace. Never synced or exported. Use Quasi: Reveal Chat History Folder to open it.'
		});
		if (!picked) {
			return;
		}
		if (picked.deleteAll) {
			await this.deleteAllHistory();
			return;
		}
		if (!picked.historyId) {
			return;
		}
		const record = await this.store.load(picked.historyId);
		if (!record) {
			void vscode.window.showWarningMessage('Quasi: that conversation could not be loaded.');
			return;
		}
		const action = await vscode.window.showQuickPick(['Resume', 'Rename', 'Delete'], {
			title: record.title,
			placeHolder: 'Choose an action for this saved conversation.'
		});
		if (action === 'Resume') {
			this.resumeConversation(record);
		} else if (action === 'Rename') {
			await this.renameConversation(record);
		} else if (action === 'Delete') {
			await this.deleteConversation(record);
		}
	}

	private async renameConversation(record: ConversationRecordV1): Promise<void> {
		const title = await vscode.window.showInputBox({
			prompt: 'New conversation title',
			value: record.title,
			validateInput: value => {
				const trimmed = value.trim();
				if (trimmed.length === 0) {
					return 'Enter a title.';
				}
				return trimmed.length > 80 ? 'Use 80 characters or fewer.' : undefined;
			}
		});
		if (title === undefined) {
			return;
		}
		const updated: ConversationRecordV1 = {
			...record,
			title: title.trim().slice(0, 80),
			updatedAt: new Date().toISOString()
		};
		try {
			await this.store.save(updated);
		} catch {
			void vscode.window.showWarningMessage('Quasi: could not rename the conversation.');
			return;
		}
		if (record.id === this.conversationId) {
			this.conversationTitle = updated.title;
			this.postHistory();
		}
	}

	private async deleteConversation(record: ConversationRecordV1): Promise<void> {
		const confirmed = await vscode.window.showWarningMessage(
			`Delete "${record.title}"? This cannot be undone.`,
			{ modal: true },
			'Delete'
		);
		if (confirmed !== 'Delete') {
			return;
		}
		await this.store.delete(record.id);
		if (record.id === this.conversationId) {
			this.newChat();
		}
		void vscode.window.showInformationMessage('Quasi: deleted one saved conversation.');
	}

	private resumeConversation(record: ConversationRecordV1): void {
		this.generation++;
		this.stopInternal();
		this.clearMarkdownTimer();
		this.entries = record.entries.map(entry => {
			if (entry.kind === 'assistant') {
				return { ...entry, id: entry.id ?? `m-${++this.messageCounter}`, blocks: [...(entry.blocks ?? [])] };
			}
			return { ...entry };
		});
		this.providerHistory = toProviderMessages(record.entries);
		this.currentAssistant = undefined;
		this.lastToolEntry = undefined;
		this.undo.clear();
		this.guard.reset();
		this.diffProvider.clear();
		this.attachments.clearAll();
		this.lastProjectContext = undefined;
		this.lastIdentity = { kind: record.provider.kind, host: record.provider.host };
		this.lastStoredProvider = record.provider;
		this.usageWarned = false;
		this.conversationId = record.id;
		this.conversationCreatedAt = record.createdAt;
		this.conversationTitle = record.title;
		const hasAttachments = record.entries.some(entry => entry.kind === 'user'
			&& ((entry.attachments?.length ?? 0) > 0 || entry.hadSensitiveAttachment === true));
		if (hasAttachments) {
			this.entries.push({ kind: 'notice', text: 'Attachments from this saved conversation are not restored.' });
		}
		this.post({ type: 'cleared' });
		this.postProjectInstructions([]);
		this.post({ type: 'undoState', canRevertAll: false });
		this.postHistory();
		this.postState();
		this.postUsage();
		this.postAttachments();
	}

	private async persistConversation(): Promise<void> {
		if (!readSaveHistory() || this.entries.length === 0) {
			return;
		}
		let provider = this.lastStoredProvider;
		if (!provider) {
			const active = this.api?.getActive();
			if (!active) {
				return;
			}
			provider = storedProviderIdentity(active);
		}
		const record = buildConversationRecord({
			id: this.conversationId,
			...(this.conversationTitle !== undefined ? { title: this.conversationTitle } : {}),
			createdAt: this.conversationCreatedAt,
			updatedAt: new Date().toISOString(),
			providerId: provider.providerId,
			providerName: provider.providerName,
			model: provider.model,
			kind: provider.kind,
			...(provider.host ? { host: provider.host } : {}),
			entries: this.entries
		});
		try {
			await this.store.save(record);
		} catch {
			this.post({ type: 'notice', text: 'Could not save chat history for this workspace.' });
		}
	}

	private handleViewDisposed(): void {
		this.clearMarkdownTimer();
		this.abort?.abort();
		this.abort = undefined;
		this.approvals.cancelAll();
		this.commandRunner.cancelAll();
		this.clearViewDisposables();
	}

	private clearMarkdownTimer(): void {
		if (this.markdownTimer !== undefined) {
			clearTimeout(this.markdownTimer);
			this.markdownTimer = undefined;
		}
		this.pendingMarkdownEntry = undefined;
	}

	private clearViewDisposables(): void {
		for (const disposable of this.viewDisposables) {
			try {
				disposable.dispose();
			} catch {
				// ignore
			}
		}
		this.viewDisposables = [];
	}

	private async ensureApi(): Promise<void> {
		if (!this.apiResolved) {
			this.apiResolved = true;
			this.api = await getProvidersApi();
		}
		if (this.api && !this.apiDisposable) {
			this.apiDisposable = this.api.onDidChangeActive(() => this.handleActiveChanged());
		}
	}

	private onMessage(raw: unknown): void {
		const message = parseWebviewToHost(raw);
		if (!message) {
			return;
		}
		switch (message.type) {
			case 'ready':
				void this.sendInitial();
				break;
			case 'send':
				void this.send(message.text);
				break;
			case 'stop':
				this.stopInternal();
				break;
			case 'newChat':
				this.newChat();
				break;
			case 'addCurrentFile':
				void this.addCurrentFile();
				break;
			case 'addSelection':
				void this.addSelection();
				break;
			case 'removeAttachment':
				this.attachments.remove(message.id);
				break;
			case 'togglePinAttachment':
				this.attachments.togglePin(message.id);
				break;
			case 'refreshAttachment':
				void this.attachments.refresh(message.id);
				break;
			case 'previewInstructions':
				void this.previewInstructions();
				break;
			case 'openHistory':
				void this.showHistory();
				break;
			case 'continue':
				this.continueAfterCap();
				break;
			case 'approvalResponse':
				this.approvals.resolve(message.id, message.approved);
				break;
			case 'copy':
				this.copyCodeBlock(message.messageId, message.blockIndex);
				break;
			case 'openLink':
				if (isAllowedLink(message.url)) {
					void vscode.env.openExternal(vscode.Uri.parse(message.url));
				}
				break;
			case 'openDiff':
				void this.openDiff(message.id);
				break;
			case 'revertChange':
				void this.revertChange(message.id);
				break;
			case 'revertAll':
				void this.revertAll();
				break;
			case 'addProvider':
				void vscode.commands.executeCommand('quasi.provider.quickAdd');
				break;
			case 'setApiKey':
				void vscode.commands.executeCommand('quasi.provider.setKey');
				break;
		}
	}

	private async sendInitial(): Promise<void> {
		await this.ensureApi();
		if (this.lastIdentity === undefined) {
			const active = this.api?.getActive();
			if (active) {
				this.lastIdentity = providerIdentity(active);
			}
		}
		this.postHistory();
		this.postState();
		this.postAttachments();
		this.postProjectInstructions([]);
		this.postUsage();
		this.post({ type: 'undoState', canRevertAll: !this.undo.empty });
		this.notifyWorkspaceChanged();
	}

	/** Called when trust or workspace folders change. */
	notifyWorkspaceChanged(): void {
		const workspace = resolveWorkspaceContext();
		if (workspace.disabledReason) {
			this.maybeNotice(`Tools unavailable: ${workspace.disabledReason}. Chatting without tools.`);
		} else if (workspace.multiRoot) {
			this.maybeNotice(`More than one folder is open. Tools only see '${workspace.rootName ?? 'the first folder'}'.`);
		}
		if (this.lastRootPath !== workspace.rootPath) {
			this.lastRootPath = workspace.rootPath;
			this.attachments.clearAll();
			this.undo.clear();
			this.guard.reset();
			this.diffProvider.clear();
			this.firstCommandNoticed = false;
			this.post({ type: 'undoState', canRevertAll: false });
		}
		this.postState();
	}

	private async send(text: string): Promise<void> {
		if (this.streaming) {
			return;
		}
		await this.ensureApi();
		this.guard.reset();
		const active = this.api?.getActive();
		if (!active) {
			this.post({ type: 'assistantError', kind: 'no-model', message: 'No active model. Add a provider or pick a model.' });
			return;
		}
		this.noteProviderSwitch(active);
		this.lastStoredProvider = storedProviderIdentity(active);

		const attachments = this.attachments.forSend();
		const userText = buildPromptWithAttachments(createBoundary(), text, attachments);

		const workspace = resolveWorkspaceContext();
		const instructionFiles: InstructionFile[] = workspace.rootUri && workspace.rootPath
			? (await loadProjectInstructions(workspace.rootUri, workspace.rootPath, workspace.trusted, readUseProjectInstructions())).files
			: [];
		const contextText = buildProjectNotesContext(createBoundary(), instructionFiles);
		this.lastProjectContext = contextText;
		this.postProjectInstructions(instructionFiles);
		const generation = ++this.generation;
		const rootTools: ToolDef[] = workspace.rootUri ? [
			...(workspace.capabilities.has('fs.read') ? createReadTools(workspace.rootUri) : []),
			...(workspace.capabilities.has('fs.write') ? createEditTools({
				rootUri: workspace.rootUri,
				undo: this.undo,
				guard: this.guard,
				writer: this.writer,
				broker: this.approvals,
				getDefaults: () => this.api?.getSafetyDefaults(),
				onApplied: change => this.onChange(change)
			}) : []),
			...(workspace.capabilities.has('exec') && workspace.rootPath ? [createCommandTool({
				rootPath: workspace.rootPath,
				shellLabel: this.commandRunner.shell.label,
				runner: this.commandRunner,
				approver: this.approvals,
				getPermission: () => this.api?.getSafetyDefaults().permissions.askBeforeTerminal ?? 'always',
				getAllowlist: () => readAllowedCommands(),
				onStart: info => {
					if (generation === this.generation) {
						this.onCommandStart(info);
					}
				},
				onResult: (id, result) => {
					if (generation === this.generation) {
						this.onCommandResult(id, result);
					}
				}
			})] : [])
		] : [];
		const refused = this.refusedModels.has(`${active.providerId}:${active.model}`);
		const toolSupport = refused ? 'unsupported' as const : active.capabilityStates.tools;
		const tools = toolSupport === 'unsupported' ? [] : rootTools;
		const toolsDisabledReason = tools.length > 0
			? undefined
			: workspace.disabledReason
			?? (toolSupport === 'unsupported'
				? (refused ? 'this model rejected tools earlier in this session' : 'this model does not support tools')
				: 'no tools are available');
		if (toolsDisabledReason) {
			this.maybeNotice(`Tools unavailable: ${toolsDisabledReason}. Chatting without tools.`);
		}

		const systemPrompt = buildSystemPrompt({
			date: today(),
			os: osName(),
			shell: this.commandRunner.shell.label,
			workspaceName: workspace.rootName ?? 'workspace',
			tools: tools.map(tool => tool.name),
			toolsDisabledReason
		});
		if (workspace.multiRoot) {
			this.maybeNotice(`More than one folder is open. Tools only see '${workspace.rootName ?? 'the first folder'}'.`);
		}

		const attachmentMetadata: StoredAttachment[] = attachments.map(attachment => ({
			path: attachment.path,
			size: attachment.size,
			...(attachment.sensitive ? { sensitive: true } : {})
		}));
		this.entries.push({
			kind: 'user', text,
			...(attachmentMetadata.length > 0 ? { attachments: attachmentMetadata } : {}),
			...(attachments.some(attachment => attachment.sensitive) ? { hadSensitiveAttachment: true } : {})
		});
		this.attachments.clearAfterSend();
		this.currentAssistant = undefined;
		this.lastToolEntry = undefined;
		this.postHistory();

		const controller = new AbortController();
		this.abort = controller;
		const maxIterations = readMaxIterations();
		this.setStreaming(true);

		try {
			const result = await runAgentLoop({
				provider: active.provider,
				model: active.model,
				systemPrompt,
				...(contextText ? { contextText } : {}),
				history: this.providerHistory,
				userText,
				tools,
				toolSupport,
				approvalBroker: this.approvals,
				maxIterations,
				signal: controller.signal,
				callbacks: {
					onText: delta => {
						if (generation === this.generation) {
							this.onText(delta);
						}
					},
					onToolCall: (name, argsText) => {
						if (generation === this.generation) {
							this.onToolCall(name, argsText);
						}
					},
					onToolResult: (name, summary, isError) => {
						if (generation === this.generation) {
							this.onToolResult(name, summary, isError);
						}
					},
					onNotice: notice => {
						if (generation === this.generation) {
							this.onNotice(notice);
						}
					},
					onError: (kind, message) => {
						if (generation === this.generation) {
							if (kind === 'key-rejected') {
								this.api?.reportKeyRejected(active.providerId);
							}
							this.post({ type: 'assistantError', kind, message });
						}
					},
					onDone: usage => {
						if (generation === this.generation) {
							this.onUsage(usage);
						}
					},
					onToolsRejected: () => {
						this.refusedModels.add(`${active.providerId}:${active.model}`);
					}
				}
			});
			if (generation === this.generation) {
				this.providerHistory = result.history;
				if (result.capped) {
					this.post({ type: 'capReached', maxIterations });
				}
			}
		} finally {
			if (generation === this.generation) {
				this.abort = undefined;
				this.flushMarkdown(this.currentAssistant);
				this.setStreaming(false);
				if (this.currentAssistant && dropEmptyAssistant(this.entries, this.currentAssistant)) {
					this.postHistory();
				}
				this.currentAssistant = undefined;
				if (this.pendingSwitchCheck) {
					this.pendingSwitchCheck = false;
					const current = this.api?.getActive();
					if (current) {
						this.noteProviderSwitch(current);
					}
				}
				this.postState();
				await this.persistConversation();
			}
		}
	}

	private onText(delta: string): void {
		if (!this.currentAssistant) {
			this.currentAssistant = { kind: 'assistant', text: '', id: `m-${++this.messageCounter}`, blocks: [] };
			this.entries.push(this.currentAssistant);
		}
		this.currentAssistant.text += delta;
		this.scheduleMarkdown(this.currentAssistant);
	}

	private scheduleMarkdown(entry: AssistantEntry): void {
		this.pendingMarkdownEntry = entry;
		if (this.markdownTimer !== undefined) {
			return;
		}
		this.markdownTimer = setTimeout(() => {
			this.markdownTimer = undefined;
			const pending = this.pendingMarkdownEntry;
			this.pendingMarkdownEntry = undefined;
			if (pending) {
				this.postMarkdown(pending);
			}
		}, 50);
	}

	private postMarkdown(entry: AssistantEntry): void {
		const blocks = this.parseMarkdownForDisplay(entry.text);
		entry.blocks = blocks;
		this.post({ type: 'assistantMarkdown', messageId: entry.id, blocks });
	}

	private parseMarkdownForDisplay(input: string): MarkdownBlock[] {
		const result = parseMarkdown(input);
		if (!result.truncated) {
			return result.blocks;
		}
		return [...result.blocks, { type: 'paragraph', children: [{ type: 'text', text: '[message too long to format]' }] }];
	}

	private flushMarkdown(entry: AssistantEntry | undefined): void {
		if (this.markdownTimer !== undefined) {
			clearTimeout(this.markdownTimer);
			this.markdownTimer = undefined;
		}
		this.pendingMarkdownEntry = undefined;
		if (entry) {
			this.postMarkdown(entry);
		}
	}

	private copyCodeBlock(messageId: string, blockIndex: number): void {
		const entry = this.entries.find(item => item.kind === 'assistant' && item.id === messageId);
		if (!entry || entry.kind !== 'assistant') {
			return;
		}
		const block = entry.blocks[blockIndex];
		if (block && block.type === 'code') {
			void vscode.env.clipboard.writeText(block.text);
		}
	}

	private onToolCall(name: string, argsText: string): void {
		this.flushMarkdown(this.currentAssistant);
		this.currentAssistant = undefined;
		const entry: ToolEntry = {
			kind: 'tool', name, args: prettyJson(argsText), summary: '', isError: false,
			...(this.isSensitiveToolCall(name, argsText) ? { sensitive: true } : {})
		};
		this.entries.push(entry);
		this.lastToolEntry = entry;
		this.post({ type: 'toolCall', name, arguments: entry.args });
	}

	private onToolResult(name: string, summary: string, isError: boolean): void {
		const entry = this.lastToolEntry;
		if (entry && entry.name === name) {
			entry.summary = summary;
			entry.isError = isError;
			if (entry.sensitive && isError && summary === 'Denied by user.') {
				entry.sensitive = false;
			}
		}
		this.lastToolEntry = undefined;
		this.post({ type: 'toolResult', name, summary, isError });
	}

	private isSensitiveToolCall(name: string, argsText: string): boolean {
		if (name !== 'read_file') {
			return false;
		}
		const rootPath = resolveWorkspaceContext().rootPath;
		if (!rootPath) {
			return false;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(argsText.length > 0 ? argsText : '{}');
		} catch {
			return false;
		}
		if (!parsed || typeof parsed !== 'object' || typeof (parsed as { path?: unknown }).path !== 'string') {
			return false;
		}
		const resolution = resolveSandboxPath(rootPath, (parsed as { path: string }).path);
		return resolution.ok && isSensitivePath(resolution.relativePath ?? '');
	}

	private onCommandStart(info: CommandDisplayInfo): void {
		this.post({
			type: 'commandStart',
			id: info.id,
			commandDisplay: info.commandDisplay,
			cwdDisplay: info.cwdDisplay,
			shellLabel: info.shellLabel,
			warnings: info.warnings,
			envDisplay: info.envDisplay
		});
		if (!this.firstCommandNoticed) {
			this.firstCommandNoticed = true;
			this.onNotice('Commands can change files in ways Revert cannot undo. For important projects, commit first.');
		}
	}

	private onCommandResult(id: string, result: CommandResultInfo): void {
		this.post({
			type: 'commandResult',
			id,
			exitCode: result.exitCode,
			durationMs: result.durationMs,
			output: toVisibleOutput(result.output),
			truncated: result.truncated,
			timedOut: result.timedOut,
			cancelled: result.cancelled
		});
	}

	private onNotice(text: string): void {
		this.entries.push({ kind: 'notice', text });
		this.post({ type: 'notice', text });
	}

	private maybeNotice(text: string): void {
		if (this.shownNotices.has(text)) {
			return;
		}
		this.shownNotices.add(text);
		this.onNotice(text);
	}

	private onChange(change: AppliedChange): void {
		this.diffProvider.remember(change.id, change.before, change.after, change.summary);
		this.entries.push({
			kind: 'change', id: change.id, path: change.path, summary: change.summary,
			diff: change.diff, diffTruncated: change.diffTruncated, canRevert: change.canRevert
		});
		this.post({
			type: 'change',
			id: change.id,
			path: change.path,
			summary: change.summary,
			diff: change.diff,
			diffTruncated: change.diffTruncated,
			canRevert: change.canRevert
		});
		this.post({ type: 'undoState', canRevertAll: !this.undo.empty });
		if (!this.firstWriteNoticed) {
			this.firstWriteNoticed = true;
			this.onNotice('The agent edited a file. Changes are kept in memory for this session; use Revert on a change card to undo.');
		}
	}

	private async openDiff(id: string): Promise<void> {
		if (!await this.diffProvider.show(id)) {
			this.post({ type: 'notice', text: 'This diff is no longer available (it may have expired).' });
		}
	}

	private async revertChange(id: string): Promise<void> {
		const record = this.undo.find(id);
		if (!record) {
			this.post({ type: 'notice', text: 'This change can no longer be reverted.' });
			return;
		}
		const decision = planRevert(record, await readCurrentText(record.path));
		if (decision.action === 'noop') {
			this.undo.remove(id);
			this.post({ type: 'changeReverted', id });
			this.post({ type: 'undoState', canRevertAll: !this.undo.empty });
			return;
		}
		if (decision.conflict) {
			const choice = await vscode.window.showWarningMessage(
				`${displayPath(record.path)} has changed since the agent edited it. Revert anyway?`,
				{ modal: true },
				'Revert'
			);
			if (choice !== 'Revert') {
				return;
			}
		}
		const applied = record.kind === 'created'
			? await this.writer.remove(record.path)
			: await this.writer.writeWhole(record.path, decision.content ?? '');
		if (!applied) {
			this.post({ type: 'notice', text: 'Could not revert the change.' });
			return;
		}
		this.undo.remove(id);
		this.diffProvider.forget(id);
		this.post({ type: 'changeReverted', id });
		this.post({ type: 'undoState', canRevertAll: !this.undo.empty });
	}

	private async revertAll(): Promise<void> {
		const records = this.undo.all().slice().reverse();
		if (records.length === 0) {
			return;
		}
		let conflict = false;
		for (const record of records) {
			if (planRevert(record, await readCurrentText(record.path)).conflict) {
				conflict = true;
				break;
			}
		}
		const message = conflict
			? `Some files changed after the agent edited them. Revert all ${records.length} change(s) anyway?`
			: `Revert ${records.length} agent change(s)?`;
		const choice = await vscode.window.showWarningMessage(message, { modal: true }, 'Revert all');
		if (choice !== 'Revert all') {
			return;
		}
		for (const record of records) {
			const decision = planRevert(record, await readCurrentText(record.path));
			if (decision.action !== 'noop') {
				if (record.kind === 'created') {
					await this.writer.remove(record.path);
				} else {
					await this.writer.writeWhole(record.path, decision.content ?? '');
				}
			}
			this.undo.remove(record.id);
			this.diffProvider.forget(record.id);
		}
		this.post({ type: 'changesReverted' });
		this.post({ type: 'undoState', canRevertAll: false });
	}

	dispose(): void {
		this.stopInternal();
		this.clearMarkdownTimer();
		this.commandRunner.dispose();
		this.diffProvider.dispose();
		this.previews.dispose();
		void this.persistConversation();
	}

	private stopInternal(): void {
		this.abort?.abort();
		this.abort = undefined;
		this.approvals.cancelAll();
		this.commandRunner.cancelAll();
		if (this.streaming) {
			this.setStreaming(false);
		}
	}

	private setStreaming(value: boolean): void {
		this.streaming = value;
		this.post({ type: 'busy', value });
	}

	private handleActiveChanged(): void {
		if (this.streaming) {
			this.pendingSwitchCheck = true;
		} else {
			const active = this.api?.getActive();
			if (active) {
				this.noteProviderSwitch(active);
			}
		}
		this.postState();
	}

	private noteProviderSwitch(active: ActiveProviderInfo): void {
		const identity = providerIdentity(active);
		if (this.lastIdentity === undefined) {
			this.lastIdentity = identity;
			return;
		}
		if (identity.kind === this.lastIdentity.kind && identity.host === this.lastIdentity.host) {
			return;
		}
		const hadConversation = this.entries.some(entry => entry.kind === 'user' || entry.kind === 'assistant');
		this.lastIdentity = identity;
		if (!hadConversation) {
			return;
		}
		this.onNotice(`Switched to ${active.providerName} (${identity.kind}). Earlier messages in this chat will be sent to it.`);
	}

	private postHistory(): void {
		this.post({
			type: 'history',
			entries: this.entries.map(entry => {
				if (entry.kind === 'assistant') {
					if (entry.blocks.length === 0 && entry.text.length > 0) {
						entry.blocks = this.parseMarkdownForDisplay(entry.text);
					}
					return { kind: 'assistant', text: entry.text, id: entry.id, blocks: entry.blocks };
				}
				return { ...entry };
			})
		});
	}

	private postState(): void {
		const active = this.api?.getActive();
		this.post({
			type: 'state',
			...(active ? { active: { providerName: active.providerName, model: active.model } } : {}),
			streaming: this.streaming
		});
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'main.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'main.css'));
		const csp = `default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; connect-src 'none'; font-src ${webview.cspSource};`;
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>Quasi Chat</title>
</head>
<body>
<header id="header">
	<span id="active">No model</span>
	<span id="usage" class="usage" hidden></span>
	<button id="revertAll" type="button" hidden>Revert all</button>
	<button id="newChat" type="button">New Chat</button>
</header>
<div id="messages" role="log" aria-live="polite"></div>
<div id="error" class="error" hidden>
	<span id="errorText"></span>
	<button id="errorAction" type="button" hidden></button>
</div>
<footer id="composer">
	<div id="instructions" class="instructions" hidden></div>
	<div id="attachments" class="attachments" hidden></div>
	<div id="attach-actions">
		<button id="attachFile" type="button">Add current file</button>
		<button id="attachSelection" type="button">Add selection</button>
	</div>
	<textarea id="input" rows="2" placeholder="Ask the active model…"></textarea>
	<div id="actions">
		<button id="history" type="button">History</button>
		<button id="send" type="button">Send</button>
		<button id="stop" type="button" disabled>Stop</button>
	</div>
</footer>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function displayPath(absolute: string): string {
	const root = resolveWorkspaceContext().rootPath;
	if (!root) {
		return absolute;
	}
	const relative = path.relative(root, absolute);
	return relative.startsWith('..') || path.isAbsolute(relative) ? absolute : relative.split(path.sep).join('/');
}

function providerIdentity(active: ActiveProviderInfo): ProviderIdentity {
	const config = active.provider.config;
	const kind = config?.kind ?? 'unknown';
	let host: string | undefined;
	try {
		host = config ? new URL(config.baseUrl).host : undefined;
	} catch {
		host = undefined;
	}
	return { kind, host };
}

function storedProviderIdentity(active: ActiveProviderInfo): StoredProviderIdentity {
	const identity = providerIdentity(active);
	return {
		providerId: active.providerId,
		providerName: active.providerName,
		model: active.model,
		kind: identity.kind,
		...(identity.host ? { host: identity.host } : {})
	};
}

function prettyJson(text: string): string {
	let pretty = text;
	try {
		pretty = JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		// keep raw text
	}
	return pretty.length > 2000 ? `${pretty.slice(0, 2000)}…` : pretty;
}

function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let i = 0; i < 32; i++) {
		nonce += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return nonce;
}
