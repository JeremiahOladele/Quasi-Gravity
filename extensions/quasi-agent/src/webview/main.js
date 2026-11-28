(function () {
	const vscode = acquireVsCodeApi();

	const messagesEl = document.getElementById('messages');
	const activeEl = document.getElementById('active');
	const inputEl = document.getElementById('input');
	const sendBtn = document.getElementById('send');
	const stopBtn = document.getElementById('stop');
	const newChatBtn = document.getElementById('newChat');
	const errorBox = document.getElementById('error');
	const errorText = document.getElementById('errorText');
	const errorAction = document.getElementById('errorAction');
	const revertAllBtn = document.getElementById('revertAll');
	const instructionsEl = document.getElementById('instructions');
	const attachmentsEl = document.getElementById('attachments');
	const attachFileBtn = document.getElementById('attachFile');
	const attachSelectionBtn = document.getElementById('attachSelection');
	const historyBtn = document.getElementById('history');
	const usageEl = document.getElementById('usage');

	let streaming = false;
	let errorActionKind = null;
	let lastToolEl = null;
	let rafHandle = 0;
	let renderEpoch = 0;
	let pendingMarkdown = null;
	let approvalCards = new Map();
	let assistantContainers = new Map();
	let changeCards = new Map();
	let commandCards = new Map();
	let attachmentList = [];

	const MD_MAX_DEPTH = 8;
	const MD_MAX_NODES = 20000;
	const MD_MAX_BLOCKS = 5000;

	function isInlineList(list, depth, counter) {
		return Array.isArray(list) && list.every(function (node) {
			return isInlineNode(node, depth, counter);
		});
	}

	function isInlineNode(node, depth, counter) {
		if (!node || typeof node !== 'object' || depth > MD_MAX_DEPTH || counter.nodes++ >= MD_MAX_NODES) {
			return false;
		}
		switch (node.type) {
			case 'text':
			case 'code':
				return typeof node.text === 'string';
			case 'strong':
			case 'em':
				return isInlineList(node.children, depth + 1, counter);
			case 'link':
				return typeof node.href === 'string' && /^https?:\/\//i.test(node.href) && isInlineList(node.children, depth + 1, counter);
			case 'image':
				return typeof node.alt === 'string' && typeof node.src === 'string';
			case 'break':
				return true;
			default:
				return false;
		}
	}

	function isBlockNode(node, depth, counter) {
		if (!node || typeof node !== 'object' || depth > MD_MAX_DEPTH || counter.blocks++ >= MD_MAX_BLOCKS) {
			return false;
		}
		switch (node.type) {
			case 'heading':
				return typeof node.level === 'number' && node.level >= 1 && node.level <= 6 && isInlineList(node.children, depth + 1, counter);
			case 'paragraph':
				return isInlineList(node.children, depth, counter);
			case 'code':
				return typeof node.text === 'string';
			case 'list':
				return typeof node.ordered === 'boolean' && typeof node.start === 'number'
					&& Array.isArray(node.items)
					&& node.items.every(function (item) {
						return Array.isArray(item) && item.every(function (child) {
							return isBlockNode(child, depth + 1, counter);
						});
					});
			case 'blockquote':
				return Array.isArray(node.blocks) && node.blocks.every(function (child) {
					return isBlockNode(child, depth + 1, counter);
				});
			case 'table':
				return Array.isArray(node.header) && Array.isArray(node.rows)
					&& node.header.every(function (cell) { return isInlineList(cell, depth + 1, counter); })
					&& node.rows.every(function (row) {
						return Array.isArray(row) && row.every(function (cell) {
							return isInlineList(cell, depth + 1, counter);
						});
					});
			case 'hr':
				return true;
			default:
				return false;
		}
	}

	function isMarkdownBlocks(blocks) {
		const counter = { nodes: 0, blocks: 0 };
		return Array.isArray(blocks) && blocks.length <= MD_MAX_BLOCKS && blocks.every(function (block) {
			return isBlockNode(block, 0, counter);
		});
	}

	function isHostFrame(message) {
		if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
			return false;
		}
		switch (message.type) {
			case 'history':
				return Array.isArray(message.entries);
			case 'state':
				return typeof message.streaming === 'boolean';
			case 'assistantMarkdown':
				return typeof message.messageId === 'string' && message.messageId.length > 0 && isMarkdownBlocks(message.blocks);
			case 'assistantDone':
				return true;
			case 'assistantError':
				return typeof message.kind === 'string' && typeof message.message === 'string';
			case 'toolCall':
				return typeof message.name === 'string' && typeof message.arguments === 'string';
			case 'toolResult':
				return typeof message.name === 'string' && typeof message.summary === 'string' && typeof message.isError === 'boolean';
			case 'approvalRequest':
				return typeof message.id === 'string' && typeof message.toolName === 'string' && typeof message.detail === 'string'
					&& (message.reason === 'sensitive-file' || message.reason === 'outside-workspace' || message.reason === 'protected-path' || message.reason === 'delete' || message.reason === 'bulk-change' || message.reason === 'destructive-write' || message.reason === 'command')
					&& (message.commandDisplay === undefined || typeof message.commandDisplay === 'string')
					&& (message.cwdDisplay === undefined || typeof message.cwdDisplay === 'string')
					&& (message.shellLabel === undefined || typeof message.shellLabel === 'string')
					&& (message.warnings === undefined || isWarnings(message.warnings))
					&& (message.envDisplay === undefined || isStringArray(message.envDisplay))
					&& (message.diff === undefined || (typeof message.diff === 'string' && message.diff.length <= 20000));
			case 'commandStart':
				return typeof message.id === 'string' && message.id.length > 0
					&& typeof message.commandDisplay === 'string'
					&& typeof message.cwdDisplay === 'string'
					&& typeof message.shellLabel === 'string'
					&& isWarnings(message.warnings) && isStringArray(message.envDisplay);
			case 'commandResult':
				return typeof message.id === 'string' && message.id.length > 0
					&& (message.exitCode === null || typeof message.exitCode === 'number')
					&& typeof message.durationMs === 'number'
					&& typeof message.output === 'string'
					&& typeof message.truncated === 'boolean'
					&& typeof message.timedOut === 'boolean'
					&& typeof message.cancelled === 'boolean';
			case 'approvalResolved':
				return typeof message.id === 'string' && typeof message.approved === 'boolean';
			case 'change':
				return typeof message.id === 'string' && typeof message.path === 'string' && typeof message.summary === 'string'
					&& typeof message.diff === 'string' && message.diff.length <= 20000
					&& typeof message.diffTruncated === 'boolean' && typeof message.canRevert === 'boolean';
			case 'changeReverted':
				return typeof message.id === 'string';
			case 'changesReverted':
				return true;
			case 'undoState':
				return typeof message.canRevertAll === 'boolean';
			case 'notice':
				return typeof message.text === 'string';
			case 'attachments':
				return isAttachments(message.attachments);
			case 'projectInstructions':
				return isInstructionFiles(message.files);
			case 'usage':
				return (message.reply === undefined || (message.reply && typeof message.reply === 'object'))
					&& (message.total === undefined || (message.total && typeof message.total === 'object'))
					&& (message.contextLength === undefined || typeof message.contextLength === 'number')
					&& (message.contextFill === undefined || typeof message.contextFill === 'number');
			case 'capReached':
				return typeof message.maxIterations === 'number' && message.maxIterations >= 1;
			case 'cleared':
				return true;
			case 'busy':
				return typeof message.value === 'boolean';
			default:
				return false;
		}
	}

	function isWarnings(value) {
		const allowed = ['control', 'newline', 'tab', 'non-ascii', 'bidi', 'zero-width'];
		return Array.isArray(value) && value.every(function (entry) {
			return allowed.indexOf(entry) !== -1;
		});
	}

	function isStringArray(value) {
		return Array.isArray(value) && value.every(function (entry) {
			return typeof entry === 'string';
		});
	}

	function isInstructionFiles(value) {
		return Array.isArray(value) && value.length <= 2 && value.every(function (item) {
			return item && typeof item === 'object'
				&& typeof item.name === 'string' && item.name.length > 0
				&& typeof item.size === 'number' && item.size >= 0
				&& typeof item.truncated === 'boolean';
		});
	}

	function isAttachments(value) {
		return Array.isArray(value) && value.length <= 10 && value.every(function (item) {
			return item && typeof item === 'object'
				&& typeof item.id === 'string' && item.id.length > 0
				&& typeof item.path === 'string' && item.path.length > 0
				&& typeof item.size === 'number' && item.size >= 0
				&& typeof item.snapshotTime === 'string'
				&& typeof item.sensitive === 'boolean'
				&& typeof item.truncated === 'boolean'
				&& typeof item.pinned === 'boolean'
				&& ((item.startLine === undefined && item.endLine === undefined)
					|| (typeof item.startLine === 'number' && typeof item.endLine === 'number'));
		});
	}

	function formatBytes(value) {
		if (value < 1024) {
			return value + ' B';
		}
		if (value < 1024 * 1024) {
			return (value / 1024).toFixed(1) + ' KB';
		}
		return (value / (1024 * 1024)).toFixed(1) + ' MB';
	}

	function el(tag, className) {
		const element = document.createElement(tag);
		if (className) {
			element.className = className;
		}
		return element;
	}

	function text(value) {
		return document.createTextNode(value);
	}

	function createEntry(kind, value) {
		const entry = el('div', 'entry ' + kind);
		const body = el('div', 'text');
		body.textContent = value;
		entry.appendChild(body);
		return entry;
	}

	function renderDiff(parent, value) {
		if (typeof value !== 'string' || value.length === 0) {
			return;
		}
		const pre = el('pre', 'md-diff');
		for (const line of value.split('\n')) {
			const first = line.charAt(0);
			const row = el('span', 'diff-line' + (first === '+' ? ' diff-add' : first === '-' ? ' diff-del' : ''));
			row.textContent = line.length > 0 ? line : ' ';
			pre.appendChild(row);
		}
		parent.appendChild(pre);
	}

	function renderChange(change) {
		const card = el('div', 'entry change');
		const undoUnavailable = change.undoUnavailable === true;
		const header = el('div', 'change-header');
		const title = el('span', 'change-title');
		title.textContent = change.summary || change.path;
		header.appendChild(title);
		card.appendChild(header);
		renderDiff(card, change.diff);
		if (change.diffTruncated) {
			const note = el('div', 'change-note');
			note.textContent = 'Diff truncated. Open the full diff for details.';
			card.appendChild(note);
		}
		if (undoUnavailable) {
			const note = el('div', 'change-note');
			note.textContent = 'Undo unavailable: changes are kept in memory only for the current session.';
			card.appendChild(note);
		} else {
			const actions = el('div', 'change-actions');
			const open = el('button');
			open.type = 'button';
			open.textContent = 'Open diff';
			open.addEventListener('click', function () {
				vscode.postMessage({ type: 'openDiff', id: change.id });
			});
			actions.appendChild(open);
			let revert = null;
			if (change.canRevert) {
				revert = el('button');
				revert.type = 'button';
				revert.textContent = 'Revert';
				revert.addEventListener('click', function () {
					vscode.postMessage({ type: 'revertChange', id: change.id });
				});
				actions.appendChild(revert);
			}
			card.appendChild(actions);
		}
		const finish = function () {
			card.classList.add('reverted');
			open.disabled = true;
			if (revert) {
				revert.disabled = true;
			}
			if (!card.querySelector('.change-status')) {
				const status = el('div', 'change-status');
				status.textContent = 'Reverted';
				card.appendChild(status);
			}
		};
		if (!undoUnavailable) {
			changeCards.set(change.id, finish);
		}
		messagesEl.appendChild(card);
		scrollToBottom();
	}

	function createToolEntry(name, args, summary, isError) {
		const details = el('details', 'entry tool' + (isError ? ' tool-error' : ''));
		const summaryEl = el('summary');
		summaryEl.textContent = 'Tool: ' + name;
		details.appendChild(summaryEl);
		const argsEl = el('pre');
		argsEl.textContent = args;
		details.appendChild(argsEl);
		const result = el('div', 'tool-result');
		result.textContent = summary;
		details.appendChild(result);
		return details;
	}

	function isNearBottom() {
		return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
	}

	function scrollToBottom() {
		messagesEl.scrollTop = messagesEl.scrollHeight;
	}

	function renderInline(nodes, parent, messageId) {
		if (!Array.isArray(nodes)) {
			return;
		}
		for (const node of nodes) {
			if (!node || typeof node.type !== 'string') {
				continue;
			}
			switch (node.type) {
				case 'text':
					parent.appendChild(text(String(node.text || '')));
					break;
				case 'code': {
					const code = el('code');
					code.textContent = String(node.text || '');
					parent.appendChild(code);
					break;
				}
				case 'strong': {
					const strong = el('strong');
					renderInline(node.children, strong, messageId);
					parent.appendChild(strong);
					break;
				}
				case 'em': {
					const em = el('em');
					renderInline(node.children, em, messageId);
					parent.appendChild(em);
					break;
				}
				case 'link': {
					const href = String(node.href || '');
					const link = el('span', 'md-link');
					link.setAttribute('role', 'link');
					link.tabIndex = 0;
					link.title = href;
					renderInline(node.children, link, messageId);
					link.appendChild(text(' (' + href + ')'));
					const open = function () {
						vscode.postMessage({ type: 'openLink', url: href });
					};
					link.addEventListener('click', open);
					link.addEventListener('keydown', function (event) {
						if (event.key === 'Enter' || event.key === ' ') {
							event.preventDefault();
							open();
						}
					});
					parent.appendChild(link);
					break;
				}
				case 'image': {
					const image = el('span', 'md-image');
					image.textContent = '[image: ' + String(node.alt || '') + ' — ' + String(node.src || '') + ']';
					parent.appendChild(image);
					break;
				}
				case 'break':
					parent.appendChild(el('br'));
					break;
			}
		}
	}

	function renderBlocks(blocks, parent, messageId) {
		if (!Array.isArray(blocks)) {
			return;
		}
		blocks.forEach(function (block, index) {
			if (!block || typeof block.type !== 'string') {
				return;
			}
			switch (block.type) {
				case 'heading': {
					const level = Math.min(6, Math.max(1, Number(block.level) || 1));
					const heading = el('h' + level);
					renderInline(block.children, heading, messageId);
					parent.appendChild(heading);
					break;
				}
				case 'paragraph': {
					const paragraph = el('p');
					renderInline(block.children, paragraph, messageId);
					parent.appendChild(paragraph);
					break;
				}
				case 'code': {
					const wrapper = el('div', 'md-code');
					const header = el('div', 'md-code-header');
					const language = el('span', 'md-code-lang');
					language.textContent = String(block.language || 'code');
					header.appendChild(language);
					const copy = el('button', 'md-copy');
					copy.type = 'button';
					copy.textContent = 'Copy';
					copy.addEventListener('click', function () {
						vscode.postMessage({ type: 'copy', messageId: messageId, blockIndex: index });
					});
					header.appendChild(copy);
					const pre = el('pre');
					const code = el('code');
					code.textContent = String(block.text || '');
					pre.appendChild(code);
					wrapper.appendChild(header);
					wrapper.appendChild(pre);
					parent.appendChild(wrapper);
					break;
				}
				case 'list': {
					const list = el(block.ordered ? 'ol' : 'ul');
					if (block.ordered && Number(block.start) > 1) {
						list.setAttribute('start', String(block.start));
					}
					for (const item of (block.items || [])) {
						const li = el('li');
						const itemBlocks = Array.isArray(item) ? item : [];
						if (itemBlocks.length === 1 && itemBlocks[0] && itemBlocks[0].type === 'paragraph') {
							renderInline(itemBlocks[0].children, li, messageId);
						} else {
							renderBlocks(itemBlocks, li, messageId);
						}
						list.appendChild(li);
					}
					parent.appendChild(list);
					break;
				}
				case 'blockquote': {
					const quote = el('blockquote');
					renderBlocks(block.blocks, quote, messageId);
					parent.appendChild(quote);
					break;
				}
				case 'table': {
					const table = el('table');
					const thead = el('thead');
					const headerRow = el('tr');
					(block.header || []).forEach(function (cell, cellIndex) {
						const th = el('th');
						if (block.alignment && block.alignment[cellIndex]) {
							th.style.textAlign = block.alignment[cellIndex];
						}
						renderInline(cell, th, messageId);
						headerRow.appendChild(th);
					});
					thead.appendChild(headerRow);
					table.appendChild(thead);
					const tbody = el('tbody');
					for (const row of (block.rows || [])) {
						const tr = el('tr');
						(row || []).forEach(function (cell, cellIndex) {
							const td = el('td');
							if (block.alignment && block.alignment[cellIndex]) {
								td.style.textAlign = block.alignment[cellIndex];
							}
							renderInline(cell, td, messageId);
							tr.appendChild(td);
						});
						tbody.appendChild(tr);
					}
					table.appendChild(tbody);
					parent.appendChild(table);
					break;
				}
				case 'hr':
					parent.appendChild(el('hr'));
					break;
			}
		});
	}

	function getAssistantContainer(messageId) {
		let container = assistantContainers.get(messageId);
		if (!container) {
			container = el('div', 'entry assistant markdown');
			messagesEl.appendChild(container);
			assistantContainers.set(messageId, container);
		}
		return container;
	}

	function scheduleMarkdown(messageId, blocks) {
		pendingMarkdown = { messageId: messageId, blocks: blocks };
		if (rafHandle !== 0) {
			return;
		}
		const epoch = renderEpoch;
		rafHandle = window.requestAnimationFrame(function () {
			rafHandle = 0;
			const pending = pendingMarkdown;
			pendingMarkdown = null;
			if (!pending || epoch !== renderEpoch) {
				return;
			}
			const atBottom = isNearBottom();
			const container = getAssistantContainer(pending.messageId);
			container.textContent = '';
			renderBlocks(pending.blocks, container, pending.messageId);
			if (atBottom) {
				scrollToBottom();
			}
		});
	}

	function renderHistory(entries) {
		renderEpoch++;
		pendingMarkdown = null;
		if (rafHandle !== 0) {
			window.cancelAnimationFrame(rafHandle);
			rafHandle = 0;
		}
		messagesEl.textContent = '';
		approvalCards = new Map();
		assistantContainers = new Map();
		changeCards = new Map();
		lastToolEl = null;
		for (const item of entries) {
			if (!item || typeof item.kind !== 'string') {
				continue;
			}
			if (item.kind === 'tool') {
				messagesEl.appendChild(createToolEntry(String(item.name || ''), String(item.args || ''), String(item.summary || ''), !!item.isError));
			} else if (item.kind === 'change') {
				renderChange(item);
			} else if (item.kind === 'assistant' && typeof item.id === 'string' && item.id.length > 0 && isMarkdownBlocks(item.blocks)) {
				const container = getAssistantContainer(item.id);
				renderBlocks(item.blocks, container, item.id);
			} else if (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'notice') {
				messagesEl.appendChild(createEntry(item.kind, String(item.text || '')));
			}
		}
		scrollToBottom();
	}

	function showToolCall(name, args) {
		lastToolEl = createToolEntry(name, args, 'running…', false);
		messagesEl.appendChild(lastToolEl);
		scrollToBottom();
	}

	function showToolResult(name, summary, isError) {
		if (lastToolEl) {
			lastToolEl.classList.toggle('tool-error', !!isError);
			const result = lastToolEl.querySelector('.tool-result');
			if (result) {
				result.textContent = summary;
			}
			lastToolEl = null;
		} else {
			messagesEl.appendChild(createToolEntry(name, '', summary, !!isError));
		}
		scrollToBottom();
	}

	function showNotice(value) {
		messagesEl.appendChild(createEntry('notice', value));
		scrollToBottom();
	}

	function appendExpandablePre(parent, className, value, expandLabel) {
		const pre = el('pre', className);
		pre.textContent = value;
		parent.appendChild(pre);
		if (value.length > 300 || value.split('\n').length > 6) {
			pre.classList.add('collapsed');
			const toggle = el('button', 'command-expand');
			toggle.type = 'button';
			toggle.textContent = expandLabel || 'Show full command';
			toggle.addEventListener('click', function () {
				const collapsed = pre.classList.toggle('collapsed');
				toggle.textContent = collapsed ? (expandLabel || 'Show full command') : 'Show less';
			});
			parent.appendChild(toggle);
		}
		return pre;
	}

	function renderWarningBadges(parent, warnings) {
		if (!Array.isArray(warnings) || warnings.length === 0) {
			return;
		}
		const badge = el('div', 'command-badge');
		badge.textContent = 'Visible characters: ' + warnings.join(', ');
		parent.appendChild(badge);
	}

	function renderCommandDetails(parent, commandDisplay, cwdDisplay, shellLabel, warnings, envDisplay) {
		appendExpandablePre(parent, 'command-block', commandDisplay);
		const meta = el('div', 'command-meta');
		meta.textContent = 'cwd: ' + (cwdDisplay || '.') + ' · shell: ' + (shellLabel || 'unknown');
		parent.appendChild(meta);
		renderWarningBadges(parent, warnings);
		if (Array.isArray(envDisplay) && envDisplay.length > 0) {
			const env = el('pre', 'command-env');
			env.textContent = 'Environment overrides:\n' + envDisplay.join('\n');
			parent.appendChild(env);
		}
		const provider = el('div', 'command-provider');
		provider.textContent = 'Output will be sent to the model provider.';
		parent.appendChild(provider);
	}

	function showCommandStart(message) {
		const card = el('div', 'entry command');
		const title = el('div', 'command-title');
		title.textContent = 'Command';
		card.appendChild(title);
		renderCommandDetails(card, message.commandDisplay, message.cwdDisplay, message.shellLabel, message.warnings, message.envDisplay);
		const status = el('div', 'command-status');
		status.textContent = 'Running…';
		card.appendChild(status);
		const outputSlot = el('div', 'command-output-slot');
		card.appendChild(outputSlot);
		commandCards.set(message.id, { card: card, status: status, outputSlot: outputSlot });
		messagesEl.appendChild(card);
		scrollToBottom();
	}

	function showCommandResult(message) {
		const entry = commandCards.get(message.id);
		let card = entry && entry.card;
		let status;
		let outputSlot;
		if (card) {
			status = entry.status;
			outputSlot = entry.outputSlot;
		} else {
			card = el('div', 'entry command');
			const title = el('div', 'command-title');
			title.textContent = 'Command result';
			card.appendChild(title);
			status = el('div', 'command-status');
			card.appendChild(status);
			outputSlot = el('div', 'command-output-slot');
			card.appendChild(outputSlot);
			messagesEl.appendChild(card);
		}
		const failed = message.cancelled || message.timedOut || message.exitCode !== 0;
		card.classList.toggle('command-error', !!failed);
		status.textContent = message.cancelled
			? 'Cancelled'
			: message.timedOut
				? 'Timed out'
				: 'Exit code ' + (message.exitCode === null ? 'none' : message.exitCode) + ' · ' + Math.round(message.durationMs) + 'ms';
		const details = el('details', 'command-output');
		const summary = el('summary');
		summary.textContent = 'Output (' + message.output.length + ' characters' + (message.truncated ? ', truncated' : '') + ')';
		details.appendChild(summary);
		const pre = el('pre');
		pre.textContent = message.output.length > 0 ? message.output : '[no output]';
		details.appendChild(pre);
		outputSlot.textContent = '';
		outputSlot.appendChild(details);
		scrollToBottom();
	}

	function showApproval(request) {
		const card = el('div', 'entry approval');
		const titles = {
			'sensitive-file': 'sensitive file',
			'outside-workspace': 'outside the workspace',
			'protected-path': 'protected file',
			'delete': 'delete file',
			'bulk-change': 'many file changes',
			'destructive-write': 'large replacement',
			'command': 'run command'
		};
		const title = el('div', 'approval-title');
		title.textContent = 'Approval required: ' + (titles[request.reason] || 'action');
		card.appendChild(title);
		if (request.reason === 'command' && typeof request.commandDisplay === 'string') {
			renderCommandDetails(card, request.commandDisplay, request.cwdDisplay, request.shellLabel, request.warnings, request.envDisplay);
		} else {
			const detail = el('pre', 'approval-detail');
			detail.textContent = request.detail + '\nTool: ' + request.toolName;
			card.appendChild(detail);
		}
		if (typeof request.diff === 'string' && request.diff.length > 0) {
			renderDiff(card, request.diff);
		}
		const actions = el('div', 'approval-actions');
		const allow = el('button');
		allow.type = 'button';
		allow.textContent = 'Allow';
		const deny = el('button');
		deny.type = 'button';
		deny.textContent = 'Deny';
		let resolved = false;
		const finish = function (approved) {
			if (resolved) {
				return;
			}
			resolved = true;
			allow.disabled = true;
			deny.disabled = true;
			card.classList.add(approved ? 'approved' : 'denied');
			const status = el('div', 'approval-status');
			status.textContent = approved ? 'Allowed' : 'Denied';
			card.appendChild(status);
		};
		allow.addEventListener('click', function () {
			vscode.postMessage({ type: 'approvalResponse', id: request.id, approved: true });
			finish(true);
		});
		deny.addEventListener('click', function () {
			vscode.postMessage({ type: 'approvalResponse', id: request.id, approved: false });
			finish(false);
		});
		actions.appendChild(allow);
		actions.appendChild(deny);
		card.appendChild(actions);
		messagesEl.appendChild(card);
		approvalCards.set(request.id, finish);
		scrollToBottom();
	}

	function resolveApproval(id, approved) {
		const finish = approvalCards.get(id);
		if (finish) {
			finish(approved);
			approvalCards.delete(id);
		}
	}

	function formatUsage(usage) {
		if (!usage) {
			return '';
		}
		const parts = [];
		if (typeof usage.inputTokens === 'number') {
			parts.push('in ' + usage.inputTokens);
		}
		if (typeof usage.outputTokens === 'number') {
			parts.push('out ' + usage.outputTokens);
		}
		return parts.join(' · ');
	}

	function showUsage(message) {
		if (message.reply) {
			const note = el('div', 'entry usage-note');
			const text = formatUsage(message.reply);
			if (text) {
				note.textContent = 'Tokens for this reply: ' + text;
				messagesEl.appendChild(note);
				scrollToBottom();
			}
		}
		const parts = [];
		const total = formatUsage(message.total);
		if (total) {
			parts.push('Conversation tokens: ' + total);
		}
		if (typeof message.contextFill === 'number') {
			parts.push('context ~' + Math.round(message.contextFill * 100) + '%');
		}
		usageEl.textContent = parts.join(' · ');
		usageEl.hidden = parts.length === 0;
	}

	function showCapReached(message) {
		const card = el('div', 'entry notice cap');
		const text = el('span');
		text.textContent = 'Stopped after ' + message.maxIterations + ' tool iterations.';
		card.appendChild(text);
		const button = el('button');
		button.type = 'button';
		button.textContent = 'Continue';
		button.addEventListener('click', function () {
			vscode.postMessage({ type: 'continue' });
		});
		card.appendChild(button);
		messagesEl.appendChild(card);
		scrollToBottom();
	}

	function renderInstructions(files) {
		instructionsEl.textContent = '';
		instructionsEl.hidden = !Array.isArray(files) || files.length === 0;
		if (!Array.isArray(files) || files.length === 0) {
			return;
		}
		const chip = el('button', 'instructions-chip');
		chip.type = 'button';
		chip.textContent = 'Project notes loaded: ' + files.map(function (file) {
			return file.name + ' (' + formatBytes(file.size) + (file.truncated ? ', truncated' : '') + ')';
		}).join(', ') + ' — preview what was sent';
		chip.addEventListener('click', function () {
			vscode.postMessage({ type: 'previewInstructions' });
		});
		instructionsEl.appendChild(chip);
	}

	function renderAttachments(attachments) {
		attachmentList = Array.isArray(attachments) ? attachments : [];
		attachmentsEl.textContent = '';
		attachmentsEl.hidden = attachmentList.length === 0;
		for (const attachment of attachmentList) {
			const chip = el('span', 'attachment-chip' + (attachment.sensitive ? ' attachment-sensitive' : ''));
			chip.title = 'Snapshot taken ' + attachment.snapshotTime;
			const label = el('span', 'attachment-label');
			const location = attachment.startLine !== undefined && attachment.endLine !== undefined
				? ' (lines ' + attachment.startLine + '-' + attachment.endLine + ')'
				: '';
			label.textContent = attachment.path + location + ' · ' + formatBytes(attachment.size)
				+ (attachment.truncated ? ' · truncated' : '')
				+ (attachment.sensitive ? ' · sensitive' : '');
			chip.appendChild(label);
			if (attachment.pinned) {
				const snapshot = el('span', 'attachment-snapshot');
				snapshot.textContent = 'snapshot ' + attachment.snapshotTime;
				chip.appendChild(snapshot);
				const refresh = el('button', 'attachment-action');
				refresh.type = 'button';
				refresh.textContent = 'Refresh';
				refresh.addEventListener('click', function () {
					vscode.postMessage({ type: 'refreshAttachment', id: attachment.id });
				});
				chip.appendChild(refresh);
			}
			const pin = el('button', 'attachment-action');
			pin.type = 'button';
			pin.textContent = attachment.pinned ? 'Unpin' : 'Pin';
			pin.addEventListener('click', function () {
				vscode.postMessage({ type: 'togglePinAttachment', id: attachment.id });
			});
			chip.appendChild(pin);
			const remove = el('button', 'attachment-action');
			remove.type = 'button';
			remove.textContent = 'Remove';
			remove.addEventListener('click', function () {
				vscode.postMessage({ type: 'removeAttachment', id: attachment.id });
			});
			chip.appendChild(remove);
			attachmentsEl.appendChild(chip);
		}
	}

	function setStreaming(value) {
		streaming = value;
		stopBtn.disabled = !value;
		sendBtn.disabled = value;
	}

	function setActive(active) {
		if (active && typeof active.providerName === 'string' && typeof active.model === 'string') {
			activeEl.textContent = active.providerName + ' · ' + active.model;
		} else {
			activeEl.textContent = 'No model';
		}
	}

	function clearError() {
		errorBox.hidden = true;
		errorText.textContent = '';
		errorAction.hidden = true;
		errorActionKind = null;
	}

	function showError(kind, message) {
		errorBox.hidden = false;
		errorText.textContent = message;
		if (kind === 'no-model') {
			errorActionKind = 'addProvider';
			errorAction.textContent = 'Add provider';
			errorAction.hidden = false;
		} else if (kind === 'key-rejected') {
			errorActionKind = 'setApiKey';
			errorAction.textContent = 'Set API Key';
			errorAction.hidden = false;
		} else {
			errorActionKind = null;
			errorAction.hidden = true;
		}
	}

	function handleFrame(message) {
		switch (message.type) {
			case 'history':
				renderHistory(message.entries);
				break;
			case 'state':
				setActive(message.active);
				setStreaming(message.streaming);
				break;
			case 'assistantMarkdown':
				scheduleMarkdown(message.messageId, message.blocks);
				break;
			case 'assistantDone':
				setStreaming(false);
				break;
			case 'assistantError':
				showError(message.kind, message.message);
				setStreaming(false);
				break;
			case 'toolCall':
				showToolCall(message.name, message.arguments);
				break;
			case 'toolResult':
				showToolResult(message.name, message.summary, message.isError);
				break;
			case 'approvalRequest':
				showApproval(message);
				break;
			case 'approvalResolved':
				resolveApproval(message.id, message.approved);
				break;
			case 'commandStart':
				showCommandStart(message);
				break;
			case 'commandResult':
				showCommandResult(message);
				break;
			case 'change':
				renderChange(message);
				break;
			case 'changeReverted': {
				const finish = changeCards.get(message.id);
				if (finish) {
					finish();
					changeCards.delete(message.id);
				}
				break;
			}
			case 'changesReverted':
				changeCards.forEach(function (finish) { finish(); });
				changeCards = new Map();
				break;
			case 'undoState':
				revertAllBtn.hidden = !message.canRevertAll;
				break;
			case 'notice':
				showNotice(message.text);
				break;
			case 'attachments':
				renderAttachments(message.attachments);
				break;
			case 'projectInstructions':
				renderInstructions(message.files);
				break;
			case 'usage':
				showUsage(message);
				break;
			case 'capReached':
				showCapReached(message);
				break;
			case 'cleared':
				renderEpoch++;
				pendingMarkdown = null;
				if (rafHandle !== 0) {
					window.cancelAnimationFrame(rafHandle);
					rafHandle = 0;
				}
				messagesEl.textContent = '';
				approvalCards = new Map();
				assistantContainers = new Map();
				changeCards = new Map();
				commandCards = new Map();
				lastToolEl = null;
				renderAttachments([]);
				renderInstructions([]);
				usageEl.textContent = '';
				usageEl.hidden = true;
				revertAllBtn.hidden = true;
				clearError();
				break;
			case 'busy':
				setStreaming(message.value);
				break;
		}
	}

	window.addEventListener('message', function (event) {
		const message = event.data;
		if (!isHostFrame(message)) {
			return;
		}
		handleFrame(message);
	});

	function submit() {
		if (streaming) {
			return;
		}
		const value = inputEl.value.trim();
		if (!value) {
			return;
		}
		clearError();
		vscode.postMessage({ type: 'send', text: value });
		inputEl.value = '';
	}

	sendBtn.addEventListener('click', submit);
	inputEl.addEventListener('keydown', function (event) {
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			submit();
		}
	});
	stopBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'stop' });
	});
	newChatBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'newChat' });
	});
	revertAllBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'revertAll' });
	});
	errorAction.addEventListener('click', function () {
		if (errorActionKind) {
			vscode.postMessage({ type: errorActionKind });
		}
	});
	attachFileBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'addCurrentFile' });
	});
	attachSelectionBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'addSelection' });
	});
	historyBtn.addEventListener('click', function () {
		vscode.postMessage({ type: 'openHistory' });
	});

	setStreaming(false);
	vscode.postMessage({ type: 'ready' });
})();
