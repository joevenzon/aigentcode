/* Webview UI. Credentials and all network requests stay in the extension host. */
import { markdownElement, fileTextElement } from './markdown';
import { safeLinkUrl } from '../src/links';
(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const post = (type, fields = {}) => vscode.postMessage({ type, ...fields });
  const postChat = (type, fields = {}) => post(type, { sessionId: state?.session.id, ...fields });
  const saved = vscode.getState() || {};
  let historyExpanded = saved.historyExpanded !== false;
  let chatExpanded = saved.chatExpanded !== false, chatScrollTop = 0, chatFollowBottom = true;
  const drafts = new Map(Object.entries(saved.drafts || {}));
  const deletedChats = new Set();
  if (saved.sessionId && !drafts.has(saved.sessionId)) drafts.set(saved.sessionId, { text: saved.draft || '', images: saved.images || [] });
  let state, page = 'chat', attachments = saved.images || [], submitting = false, settingsDirty = false;
  let settingsRevision = 0, settingsSaving = false, queuedSettings;
  let selectedTools, toolPicker, attachMenu;
  let profileDrafts = [], editingProfileId, selectionPending = false;
  const effortLabels = { off: 'Provider default', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum' };
  const toolCatalogs = new Map();
  const detailOpen = new Map(), turnNodes = new Map();
  const collapsedOnComplete = new Set();
  const DISPLAY_PREFERENCES = ['expandDetails', 'collapseDetailsOnComplete', 'showOtherWorkspaceChats'];
  let timer, approvalCards = [], noticeSource;
  const liveTimers = new Map();
  $('prompt').value = saved.draft || '';
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  /** Shows a banner and records its source so resolved settings errors can be dismissed. */
  function notice(text, error = false, source) {
    noticeSource = source;
    $('notice').hidden = false; $('notice').classList.toggle('error', error); $('noticeText').textContent = text;
  }
  /** Shows chat with its history pane, or settings, while saving settings when leaving them. */
  function setPage(next, expandChat = false) {
    if (next !== 'chat' && toolPicker) closeToolPicker();
    if (next !== 'chat') closePermissionPicker(false);
    if (page === 'settings' && next !== 'settings') {
      saveSettingsForm();
      if (!$('settingsError').hidden) notice($('settingsError').textContent, true, 'settings');
    }
    page = next;
    $('settings').hidden = next !== 'settings';
    $('history').hidden = next !== 'chat';
    $('chatPaneHeader').hidden = next !== 'chat';
    setChatExpanded(expandChat || chatExpanded);
    if (expandChat) saveDraft();
    $('closeChat').hidden = next !== 'chat';
    if (next === 'settings' && state && !settingsDirty) populateSettings(state.settings);
    if (next === 'chat') {
      if (historyExpanded) renderHistory();
      $(chatExpanded ? 'prompt' : 'toggleChat').focus();
      if (state?.running || $('approvals').childElementCount) scrollBottom(true);
    }
  }
  function saveDraft() {
    const sessionId = state?.session.id ?? saved.sessionId;
    if (sessionId && !deletedChats.has(sessionId)) drafts.set(sessionId, { text: $('prompt').value, images: attachments,
      ...(selectedTools === undefined ? {} : { enabledTools: [...selectedTools] }) });
    vscode.setState({ drafts: Object.fromEntries(drafts), sessionId, historyExpanded, chatExpanded });
  }

  /** Shows or hides the conversation and composer while retaining drafts and the reading position. */
  function setChatExpanded(expanded) {
    const reopening = !chatExpanded && expanded;
    if (!expanded) closePermissionPicker(false);
    if (chatExpanded && !expanded) {
      chatScrollTop = $('chat').scrollTop;
      chatFollowBottom = nearBottom();
    }

    // Keep the header visible and keep background updates from changing hidden scroll positions.
    chatExpanded = expanded;
    $('toggleChat').setAttribute('aria-expanded', String(expanded));
    $('chat').hidden = page !== 'chat' || !expanded;
    $('composerArea').hidden = page !== 'chat' || !expanded;
    if (reopening && page === 'chat') {
      $('chat').scrollTop = chatScrollTop;
      if (chatFollowBottom) scrollBottom(true);
    }
  }

  /** Expands or collapses history without changing the selected chat, draft, or reading position. */
  function setHistoryExpanded(expanded) {
    const follow = page === 'chat' && nearBottom();
    historyExpanded = expanded;
    $('toggleHistory').setAttribute('aria-expanded', String(expanded));
    $('historyContent').hidden = !expanded;

    // Refresh activity accumulated while collapsed and preserve following the latest reply.
    if (expanded) renderHistory();
    if (follow) scrollBottom(true);
  }

  function restoreDraft(sessionId) {
    const draft = drafts.get(sessionId);
    attachments = draft?.images || []; $('prompt').value = draft?.text || '';
    selectedTools = draft?.enabledTools;
    renderToolsButton();
  }

  /**
   * Shows the selection that will be captured by the next message in this chat. The compact caption
   * stays "Tools"; the tooltip names the selection and data-state marks restricted selections.
   */
  function renderToolsButton() {
    const summary = toolSelectionLabel(selectedTools).replace('Tools: ', '');
    $('toolsButton').textContent = 'Tools';
    $('toolsButton').title = `Tools for the next message: ${summary}`;
    $('toolsButton').dataset.state = selectedTools === undefined ? 'all' : selectedTools.length ? 'some' : 'off';
  }

  /** Shows net changes for this chat and opens native diffs using host-recorded file identities. */
  function renderFileChanges() {
    const files = state?.fileChanges || [];
    $('fileChanges').hidden = !files.length;
    $('fileChangesTitle').textContent = `Changed files (${files.length})`;
    const rows = files.map(file => {
      const row = el('button', 'file-change');
      row.type = 'button';
      row.title = `${file.path} — Open diff against chat original`;
      const name = file.path.split('/').pop();
      row.append(el('span', 'file-change-name', name));

      // Parent paths distinguish files with the same name without crowding the line counts.
      const parent = file.path.slice(0, file.path.length - name.length).replace(/\/$/, '');
      if (parent) row.append(el('span', 'file-change-path', parent));
      const counts = el('span', 'file-change-counts');
      counts.append(el('span', 'lines-added', `+${file.added}`), el('span', 'lines-removed', `-${file.removed}`));
      if (file.binary) counts.append(el('span', 'muted', 'Binary'));
      row.append(counts);
      row.addEventListener('click', () => postChat('openFileDiff', { id: file.id }));
      return row;
    });
    $('fileChangesList').replaceChildren(...rows);
  }
  function toolSelectionLabel(selection) {
    return selection === undefined ? 'Tools: All' : selection.length ? `Tools: ${selection.length}` : 'Tools: Off';
  }

  /** Releases temporary discovery when leaving its chat or closing its controls. */
  function closeToolPicker() {
    if (toolPicker?.loading) post('cancelToolDiscovery', { sessionId: toolPicker.sessionId });
    const opener = toolPicker?.opener;
    toolPicker = undefined;
    $('toolPicker').hidden = true;
    document.querySelectorAll('[aria-controls="toolPicker"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
    renderRunning();
    if (opener?.isConnected) opener.focus();
  }

  /** Opens draft controls or the catalog recorded with a sent turn, without changing global settings. */
  function openToolPicker(turn, opener) {
    closePermissionPicker(false);
    if (toolPicker) closeToolPicker();
    const catalog = turn?.availableTools ?? toolCatalogs.get(state.session.id) ?? [];
    toolPicker = { sessionId: state.session.id, turnId: turn?.id, catalog,
      selection: turn ? turn.enabledTools : selectedTools, loading: false, statuses: {}, opener };
    $('toolPicker').hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    renderToolPicker();
    if (!turn && !toolCatalogs.has(state.session.id)) discoverTools();
    $('closeToolPicker').focus();
  }

  /** Synchronizes the approval button and radio options with the host's current chat mode. */
  function renderPermissionMode() {
    const mode = state?.permissionMode || 'normal';
    const label = { normal: 'Normal', auto: 'Auto', always: 'ALWAYS' }[mode];
    $('permissionMode').textContent = 'Approval';
    $('permissionMode').title = `Approval mode for this chat: ${label}`;
    $('permissionMode').dataset.mode = mode;
    $('permissionPicker').querySelectorAll('input').forEach(input => { input.checked = input.value === mode; });
  }

  /** Hides approval options and optionally returns keyboard focus to their button. */
  function closePermissionPicker(restoreFocus = true) {
    if ($('permissionPicker').hidden) return;
    $('permissionPicker').hidden = true;
    $('permissionMode').setAttribute('aria-expanded', 'false');
    if (restoreFocus) $('permissionMode').focus();
  }

  /** Reveals approval choices above the composer and focuses the current mode. */
  function openPermissionPicker() {
    if (toolPicker) closeToolPicker();
    renderPermissionMode();

    // Show one composer picker at a time and use native radio keyboard navigation.
    $('permissionPicker').hidden = false;
    $('permissionMode').setAttribute('aria-expanded', 'true');
    $('permissionPicker').querySelector('input:checked').focus();
  }

  /** Requests command discovery from the host, where trust, credentials, and server acceptance remain enforced. */
  function discoverTools() {
    if (!toolPicker || toolPicker.turnId || toolPicker.loading) return;
    toolPicker.loading = true;
    toolPicker.requestId = crypto.randomUUID();
    toolPicker.statuses = {};
    post('discoverTools', { sessionId: toolPicker.sessionId, requestId: toolPicker.requestId });
    renderToolPicker(); renderRunning();
  }

  /** Saves a draft allowlist or applies a live selection to later requests and pending tool calls. */
  function selectTools(selection) {
    if (!toolPicker) return;
    toolPicker.selection = selection;
    if (toolPicker.turnId) {
      const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
      if (turn?.status !== 'running') return;
      turn.enabledTools = selection;
      postChat('turnTools', { turnId: turn.id, enabledTools: selection });
      const button = turnNodes.get(turn.id)?.tools;
      if (button) button.textContent = toolSelectionLabel(selection);
    } else {
      selectedTools = selection;
      saveDraft(); renderToolsButton();
    }
    renderToolPicker();
  }

  /** Builds safe, grouped checkboxes for built-in tools and each MCP server's commands. */
  function renderToolPicker() {
    if (!toolPicker) return;
    const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
    const readOnly = !!toolPicker.turnId && turn?.status !== 'running';
    $('toolPickerHint').textContent = readOnly
      ? 'Recorded selection for this turn. Use Fork & edit to change tools and resend.'
      : toolPicker.turnId ? 'Changes affect upcoming requests. Switching a tool off cancels its pending or running calls.'
        : 'Choose tools for your next message. Server discovery may require startup approval. Tool permissions still apply.';
    $('refreshTools').hidden = !!toolPicker.turnId;
    $('refreshTools').disabled = toolPicker.loading;
    $('enableAllTools').disabled = readOnly || toolPicker.loading;
    $('disableAllTools').disabled = readOnly;
    $('toolPickerStatus').textContent = [toolPicker.loading ? 'Discovering commands…' : '',
      ...Object.entries(toolPicker.statuses).map(([id, status]) => `${id}: ${status}`)].filter(Boolean).join('\n');

    // Preserve selected identities absent from a refreshed catalog so unavailable tools stay visible.
    const catalog = [...toolPicker.catalog];
    for (const name of toolPicker.selection || []) {
      if (!catalog.some(tool => tool.name === name)) catalog.push({ name, label: name, group: 'Unavailable tools', description: 'Not currently available.' });
    }
    const focusedTool = $('toolPickerList').contains(document.activeElement) ? document.activeElement.value : undefined;
    const container = $('toolPickerList'); container.replaceChildren();
    if (!catalog.length && !toolPicker.loading) container.append(el('p', 'hint', turn && !turn.availableTools
      ? 'This older turn has no recorded tool catalog.' : 'No commands available. Check tool settings and server status.'));

    const groups = new Map();
    for (const tool of catalog) {
      let group = groups.get(tool.group);
      if (!group) {
        group = el('fieldset', 'tool-picker-group'); group.append(el('legend', '', tool.group));
        groups.set(tool.group, group); container.append(group);
      }
      const label = el('label', 'tool-picker-option'), checkbox = el('input');
      checkbox.type = 'checkbox'; checkbox.value = tool.name;
      checkbox.checked = toolPicker.selection === undefined || toolPicker.selection.includes(tool.name);
      checkbox.disabled = readOnly || toolPicker.loading || tool.group === 'Unavailable tools';
      label.title = tool.description;
      checkbox.addEventListener('change', () => {
        const selection = new Set(toolPicker.selection ?? toolPicker.catalog.map(tool => tool.name));
        if (checkbox.checked) selection.add(tool.name); else selection.delete(tool.name);
        selectTools([...selection]);
      });
      label.append(checkbox, el('span', '', tool.label)); group.append(label);
      if (focusedTool === tool.name) checkbox.focus();
    }
  }
  function gallery(images) {
    const container = el('div', 'image-gallery');
    for (const image of images || []) {
      const img = el('img'); img.src = image.dataUrl; img.alt = image.name; img.title = image.name; container.append(img);
    }
    return container;
  }
  function renderAttachments() {
    $('attachments').replaceChildren();
    attachments.forEach((image, index) => {
      const container = el('div', 'attachment'), img = el('img'), remove = el('button', '', '×');
      img.src = image.dataUrl; img.alt = image.name; img.title = image.name;
      remove.type = 'button'; remove.title = `Remove ${image.name}`; remove.setAttribute('aria-label', remove.title); remove.disabled = !!state?.running;
      remove.addEventListener('click', () => { attachments.splice(index, 1); renderAttachments(); saveDraft(); });
      container.append(img, remove); $('attachments').append(container);
    });
  }
  function formatJson(value) { try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value || ''; } }

  /** Returns a single-line preview of the first tool argument, or no preview for empty or invalid arguments. */
  function firstArgumentPreview(argumentsJson) {
    let args;
    try { args = JSON.parse(argumentsJson); } catch { return ''; }
    if (!args || typeof args !== 'object') return '';

    // Preserve strings as readable text and keep structured values in compact JSON form.
    const value = Object.values(args)[0];
    if (value === undefined) return '';
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.replace(/\s+/g, ' ').trim();
  }

  function timingLabel(part, now = Date.now()) {
    if (part.status === 'awaiting_approval') return `awaiting approval for ${Math.floor(((part.waitingMs || 0) + Math.max(0, now - (part.waitingStartedAt ?? now))) / 1000)}s`;
    const duration = part.startedAt === undefined ? '' : `${Math.floor(Math.max(0, (part.endedAt ?? now) - part.startedAt) / 1000)}s`;
    if (part.kind === 'reasoning') {
      const label = part.reasoningSource === 'summary' ? 'Thinking summary' : 'Thinking';
      return duration ? `${label} for ${duration}` : label;
    }
    if (part.status === 'running') return duration || '0s';
    return duration ? `${part.status} in ${duration}` : part.status;
  }
  /**
   * Describes what a running turn is waiting on: the model or reviewer before its first output, then an
   * estimate of streamed tokens (about four characters each), naming the tool whose call is being written.
   */
  function activityLabel(activity, turn, now = Date.now()) {
    const seconds = `${Math.floor(Math.max(0, now - activity.startedAt) / 1000)}s`;
    const tokens = chars => `~${formatTokens(Math.ceil(chars / 4))} tokens`;
    if (activity.kind === 'review') {
      const tool = toolDisplayName(activity.toolName, turn);
      return activity.respondingAt === undefined ? `Waiting for reviewer of ${tool} for ${seconds}`
        : `Reviewer assessing ${tool} · ${tokens(activity.outputChars)} · ${seconds}`;
    }

    // Model requests distinguish prefill, a tool call being written, and other streamed output.
    if (activity.respondingAt === undefined) return `Waiting for response for ${seconds}`;
    if (activity.toolKey !== undefined) {
      const tool = activity.toolName ? toolDisplayName(activity.toolName, turn) : 'tool';
      return `Writing ${tool} call · ${tokens(activity.toolChars)} · ${seconds}`;
    }
    return `Model responding · ${tokens(activity.outputChars)} · ${seconds}`;
  }
  function updateTimers() {
    for (const [node, label] of liveTimers) {
      if (!node.isConnected) liveTimers.delete(node);
      else node.textContent = label();
    }
    if (!liveTimers.size && timer !== undefined) { clearInterval(timer); timer = undefined; }
  }
  function timedLabel(node, part, turn) {
    node.textContent = timingLabel(part, turn.status === 'running' ? Date.now() : part.endedAt ?? part.startedAt);
    if (turn.status === 'running' && part.startedAt !== undefined && part.endedAt === undefined
      && (part.kind === 'reasoning' || part.status === 'running')) liveTimers.set(node, () => timingLabel(part));
    if (turn.status === 'running' && part.status === 'awaiting_approval') liveTimers.set(node, () => timingLabel(part));
  }
  function syncTimers() {
    updateTimers();
    if (liveTimers.size && timer === undefined) timer = setInterval(updateTimers, 250);
  }
  /** Shows original server/tool names from the recorded catalog, retaining unknown names as a fallback. */
  function toolDisplayName(name, turn) {
    const tool = turn.availableTools?.find(tool => tool.name === name);
    if (!tool) return name;

    // Catalog labels preserve punctuation and full names lost in provider aliases.
    return tool.group.startsWith('MCP / ') ? `${tool.group.slice(6)}/${tool.label}` : tool.label;
  }

  function renderParts(turn, container) {
    // Read disclosure state before replacing DOM so streaming updates preserve manual expansion.
    container.querySelectorAll('details').forEach(node => detailOpen.set(node.dataset.key, node.open));
    container.replaceChildren();
    for (const part of turn.parts) {
      if (part.kind === 'text' || part.kind === 'error') { container.append(part.kind === 'error' ? el('div', 'error', part.text) : markdownElement(part.text)); continue; }
      const details = el('details', 'part-details'), key = `${turn.id}:${part.id}`, summary = el('summary'), body = el('div', 'detail-body');

      // Collapse each finished disclosure once so users can reopen it during later updates.
      const complete = turn.status !== 'running' || (part.kind === 'reasoning'
        ? part.endedAt !== undefined : !['queued', 'awaiting_approval', 'running'].includes(part.status));
      if (!state.settings.collapseDetailsOnComplete || !complete) collapsedOnComplete.delete(key);
      else if (!collapsedOnComplete.has(key)) {
        detailOpen.set(key, false);
        collapsedOnComplete.add(key);
      }

      details.dataset.key = key; details.open = detailOpen.has(key) ? detailOpen.get(key) : !!state?.settings.expandDetails;
      if (part.kind === 'reasoning') {
        details.classList.add('reasoning');
        const label = el('span', 'reasoning-label'); timedLabel(label, part, turn);
        summary.append(label); body.append(markdownElement(part.text));
      }
      else {
        const status = el('span', 'tool-status'); timedLabel(status, part, turn);
        const name = el('span', 'tool-name', toolDisplayName(part.name, turn));
        name.title = name.textContent;
        summary.append(name);

        // Let the preview shrink to fit while retaining the full value on hover and in the detail body.
        const preview = firstArgumentPreview(part.arguments);
        if (preview) {
          const argument = el('span', 'tool-argument', preview);
          argument.title = preview;
          summary.append(argument);
        }
        summary.append(status);

        body.append(el('div', 'label', 'Arguments'), el('pre', '', formatJson(part.arguments)));
        if (part.result !== undefined) body.append(el('div', 'label', 'Result'), fileTextElement(formatJson(part.result), 'pre'));
        if (part.images?.length) body.append(gallery(part.images));
        if (part.waitingMs !== undefined) body.append(el('div', 'hint', `Approval wait: ${(part.waitingMs / 1000).toFixed(1)}s`));
        if (part.permission) body.append(el('div', 'label', `Authorization: ${part.permission.method}`), el('pre', '', JSON.stringify(part.permission.trace, null, 2)));
        if (part.permission?.review) body.append(reviewInfo(part.permission.review));
      }

      // Use the same decorative expansion indicator for reasoning and tool details.
      const chevron = el('span', 'detail-chevron'); chevron.setAttribute('aria-hidden', 'true');
      summary.append(chevron);
      details.append(summary, body); container.append(details);
    }

    // Live activity replaces the generic indicator and keeps its elapsed time ticking between updates.
    if (turn.status !== 'running') return;
    const thinking = el('div', 'thinking', turn.parts.length ? 'Agent working' : 'Waiting for model');
    if (turn.activity) {
      const activity = turn.activity, label = () => activityLabel(activity, turn);
      thinking.textContent = label();
      liveTimers.set(thinking, label);
    }
    container.append(thinking);
  }
  function messageTime(value) {
    const node = el('time', 'message-time'), date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      node.dateTime = date.toISOString();
      node.textContent = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      node.title = date.toLocaleString();
    }
    return node;
  }
  function assistantTime(turn) {
    const footer = document.createDocumentFragment();
    footer.append(messageTime(turn.assistantCreatedAt ?? turn.createdAt));
    if (turn.modelConfig) footer.append(el('span', 'turn-model', `${turn.modelConfig.profileName} · ${turn.modelConfig.model} · ${effortLabel(turn.modelConfig.reasoningEffort)}`));
    return footer;
  }
  function renderTurn(turn) {
    const section = el('section', 'turn'), userGroup = el('div', 'user-message-group'), user = el('div', 'user-message'), footer = el('div', 'message-footer'), fork = el('button', 'quiet fork-button', 'Fork & edit');
    section.dataset.turnId = turn.id; user.setAttribute('aria-label', 'User message');
    fork.type = 'button'; fork.disabled = state.running; fork.title = 'Create a new chat with history before this message, then edit and resend it.';
    fork.addEventListener('click', () => postChat('fork', { turnId: turn.id }));

    // Request previews are read-only, so they stay available while the chat runs.
    const request = el('button', 'quiet view-request-button', 'View request');
    request.type = 'button'; request.title = 'Open the full request sent to the model for this message, including system prompt, workspace instructions, history, and tools.';
    request.addEventListener('click', () => postChat('viewRequest', { turnId: turn.id }));
    const tools = el('button', 'quiet turn-tools-button', toolSelectionLabel(turn.enabledTools));
    tools.type = 'button'; tools.setAttribute('aria-controls', 'toolPicker'); tools.setAttribute('aria-expanded', 'false');
    tools.addEventListener('click', () => openToolPicker(state.session.turns.find(item => item.id === turn.id), tools));
    user.append(fileTextElement(turn.text, 'div', 'message-text'));
    if (turn.images.length) user.append(gallery(turn.images));
    footer.append(fork, request, tools, messageTime(turn.createdAt)); userGroup.append(user, footer);
    const assistant = el('div', 'assistant-message'), assistantFooter = el('div', 'message-footer'), parts = el('div', 'assistant-parts');
    assistant.setAttribute('aria-label', 'Assistant message'); renderParts(turn, parts);
    assistantFooter.append(assistantTime(turn));
    assistant.append(parts, assistantFooter); section.append(userGroup, assistant); turnNodes.set(turn.id, { section, parts, assistantFooter, tools }); return section;
  }
  function nearBottom() { const chat = $('chat'); return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 100; }
  function scrollBottom(instant = false) {
    if (page !== 'chat' || !chatExpanded) return;
    const chat = $('chat'), behavior = chat.style.scrollBehavior;
    // Navigation jumps immediately so a previous smooth scroll cannot leave a live chat above the latest output.
    if (instant) chat.style.scrollBehavior = 'auto';
    chat.scrollTop = chat.scrollHeight;
    if (instant) chat.style.scrollBehavior = behavior;
  }
  /** Shows the saved project guidance above user turns without starting a model response. */
  function renderWorkspaceInstructions() {
    const instructions = state.session.workspaceInstructions;
    if (!instructions) return;

    const details = el('details', 'workspace-instructions'), summary = el('summary', '', 'Workspace instructions (agents.md)');
    details.dataset.key = `${state.session.id}:workspace-instructions`;
    details.open = detailOpen.get(details.dataset.key) ?? false;
    const body = el('div', 'detail-body');
    body.append(fileTextElement(instructions.path), fileTextElement(instructions.text, 'pre'));
    details.append(summary, body);
    $('messages').append(details);
  }

  function renderSession(forceBottom = false) {
    const follow = forceBottom || nearBottom();
    $('messages').querySelectorAll('details').forEach(node => detailOpen.set(node.dataset.key, node.open));
    $('chatTitle').textContent = state.session.title; $('chatTitle').title = state.session.title;
    const profile = activeProfile();
    $('modelLabel').textContent = `${profile.model} · ${profile.apiMode === 'responses' ? 'Responses' : 'Chat Completions'}${state.session.forkedFrom ? ' · Forked chat' : ''}`;
    renderModelSelectors();
    $('messages').replaceChildren(); turnNodes.clear();
    renderWorkspaceInstructions();
    state.session.turns.forEach(turn => $('messages').append(renderTurn(turn)));
    syncTimers();
    $('emptyState').hidden = !!state.session.turns.length; renderUsage(); renderRunning(); renderServers(); if (follow) scrollBottom(forceBottom);
  }
  function formatTokens(value) {
    if (value < 1000) return String(value);
    const kilo = Number((value / 1000).toFixed(1));
    return kilo < 1000 ? `${kilo}k` : `${Number((value / 1000000).toFixed(1))}M`;
  }
  function renderUsage() {
    // A new turn may not have a report yet. Keep the last reported input count.
    const latest = [...state.session.turns].reverse().find(turn => turn.lastUsage)?.lastUsage;
    const context = $('contextUsage'), maximum = activeProfile().maxContextTokens;
    context.textContent = latest ? `Context: ${formatTokens(latest.input)}` : 'Context: —';
    context.title = latest
      ? `Last reported request input: ${latest.input.toLocaleString()} tokens, including cached input, history, instructions, and tools. New messages and tool results are reflected after the next API report.`
      : 'No input token count reported by the API yet.';
    if (latest && maximum > 0) {
      context.textContent += `/${formatTokens(maximum)} (${Math.round(latest.input / maximum * 100)}%)`;
      context.title += ` Configured maximum: ${maximum.toLocaleString()} tokens. Output and reasoning also need space in the context window.`;
    }
    const usage = state.session.usage;
    if (!usage?.total) { $('usage').textContent = 'No token usage reported yet'; return; }
    $('usage').textContent = `Usage: ${formatTokens(usage.total)} tokens · ${formatTokens(usage.cached)} cached`;
    $('usage').title = `Cumulative API usage: ${usage.total.toLocaleString()} tokens · ${usage.cached.toLocaleString()} cached. Updated after each model request. Cached tokens are included in input. Totals include history copied into forks. No live estimate is shown.`;
  }
  function renderRunning() {
    renderChatActivity();
    const generationBusy = state?.running || submitting, busy = generationBusy || settingsSaving || selectionPending || !!toolPicker?.loading;
    $('sendButton').hidden = !!state?.running; $('stopButton').hidden = !state?.running;
    for (const id of ['sendButton', 'attachButton']) $(id).disabled = busy;
    if (busy) closeAttachMenu(false);
    $('toolsButton').disabled = !!(generationBusy || settingsSaving);
    for (const id of ['newButton', 'renameButton']) $(id).disabled = submitting || settingsSaving;
    const anyRunning = state?.anyRunning ?? state?.running;
    for (const id of ['keyButton', 'secretButton', 'reviewerKeyButton']) $(id).disabled = anyRunning || submitting || settingsSaving;
    // Display preferences stay editable during generation because they never affect running requests.
    document.querySelectorAll('#settingsForm input, #settingsForm select, #settingsForm textarea').forEach(field => {
      field.disabled = !DISPLAY_PREFERENCES.includes(field.name) && (anyRunning || submitting);
    });
    for (const id of ['addProfile', 'removeProfile']) $(id).disabled = anyRunning || submitting || settingsSaving || (id === 'removeProfile' && profileDrafts.length < 2);
    for (const id of ['modelSelector', 'effortSelector']) $(id).disabled = !!(generationBusy || settingsSaving || selectionPending);
    $('prompt').disabled = busy; $('imageFiles').disabled = busy;
    document.querySelectorAll('.fork-button').forEach(button => { button.disabled = busy; }); renderAttachments();

    // Refresh existing history controls as saves and submissions start or finish.
    document.querySelectorAll('#history .session-row button').forEach(button => { button.disabled = submitting || settingsSaving; });
  }

  function chatLabel(session) {
    return [session.title, session.awaitingApproval ? 'Needs approval' : session.running ? 'Running' : '', session.unread ? 'Unread' : ''].filter(Boolean).join(' · ');
  }

  /** Shows selected-chat activity in its header so collapsed conversations still surface pending decisions. */
  function renderChatActivity() {
    const waiting = approvalCards.filter(card => card.chatId === state?.session.id).length;
    $('chatPaneActivity').textContent = waiting ? `${waiting} awaiting approval` : state?.running ? 'Running' : '';
    $('chatPaneActivity').hidden = !waiting && !state?.running;
  }

  /** Keeps background activity visible in the history header even when its list is collapsed. */
  function renderHistoryActivity() {
    if (!state) return;
    const running = state.sessions.filter(session => session.running).length;
    const waiting = state.sessions.filter(session => session.awaitingApproval).length;
    $('chatActivity').textContent = [running ? `${running} running` : '', waiting ? `${waiting} awaiting approval` : ''].filter(Boolean).join(' · ');
    $('chatActivity').hidden = !running && !waiting;
  }
  function renderServers() {
    $('bashStatus').textContent = `Bash: ${state.bashStatus || 'Unavailable'}`;

    // Keep shell lifetime details and the total tool count available without expanding the status row.
    $('bashStatus').title = [`${state.toolCount || 0} tools`, state.shellNotice].filter(Boolean).join('\n');

    $('serverStatus').replaceChildren();
    if (!state.trusted && Object.values(state.settings.mcpServers).some(server => server.enabled !== false)) $('serverStatus').append(el('div', '', 'Trust this workspace to enable MCP tools.'));
    Object.entries(state.serverStatus || {}).forEach(([id, status]) => $('serverStatus').append(el('div', '', `${id}: ${status}`)));
    $('serverStatus').hidden = !$('serverStatus').childElementCount;
  }
  /** Lists searchable running and saved chats while preserving list scroll and keyboard focus. */
  function renderHistory() {
    const scrollTop = $('historyContent').scrollTop;
    const focused = document.activeElement;
    const focusedSession = focused?.closest('#history .session-row')?.dataset.sessionId;
    const focusedAction = focused?.dataset.sessionAction;
    $('sessionList').replaceChildren(); $('runningSessionList').replaceChildren();
    const query = $('historySearch').value.toLowerCase(), sessions = (state?.sessions || []).filter(session => session.title.toLowerCase().includes(query));
    $('runningChats').hidden = !sessions.some(session => session.running);
    if (!sessions.some(session => !session.running)) $('sessionList').append(el('p', 'muted', 'No saved chats found.'));

    // Running rows show live activity and an elapsed timer; saved rows show a compact title and deletion.
    for (const session of sessions) {
      const row = el('div', `session-row${session.id === state.session.id ? ' active' : ''}`), open = el('button');
      row.dataset.sessionId = session.id;
      open.dataset.sessionAction = 'open';
      if (session.id === state.session.id) open.setAttribute('aria-current', 'true');
      open.disabled = submitting || settingsSaving;
      open.append(el('span', 'session-title', chatLabel(session)));
      open.addEventListener('click', () => { saveDraft(); post('openSession', { id: session.id }); setPage('chat', true); });
      row.append(open);

      if (session.running) {
        const preview = el('span', 'session-activity', session.activityText || 'Waiting for model');
        preview.title = preview.textContent;
        open.append(preview);

        const elapsed = el('span', 'session-elapsed muted');
        elapsed.title = 'Time on the current response or tool stage';
        const timing = { kind: 'tool', status: 'running', startedAt: session.stepStartedAt ?? Date.parse(session.updatedAt) };
        timedLabel(elapsed, timing, { status: 'running' });
        row.append(elapsed); $('runningSessionList').append(row);
      } else {
        const remove = el('button', 'quiet', '×');
        remove.dataset.sessionAction = 'delete';
        remove.disabled = submitting || settingsSaving; remove.title = 'Delete chat'; remove.setAttribute('aria-label', `Delete ${session.title}`);
        remove.addEventListener('click', () => post('deleteSession', { id: session.id }));
        row.append(remove); $('sessionList').append(row);
      }
    }

    // Activity snapshots replace rows, so restore focus to the same action when it still exists.
    if (focusedSession) {
      const row = Array.from($('history').querySelectorAll('.session-row')).find(row => row.dataset.sessionId === focusedSession);
      const button = row?.querySelector(`[data-session-action="${focusedAction === 'delete' ? 'delete' : 'open'}"]`);
      (button || $('historySearch')).focus({ preventScroll: true });
    }
    $('historyContent').scrollTop = scrollTop;
    syncTimers();
  }
  /** Supplies the initial profile for older saved webview state until the host sends its migrated catalog. */
  function profilesFrom(settings) {
    return settings.modelProfiles?.length ? settings.modelProfiles : [{ ...settings, id: 'default', name: 'Default', credentialId: 'default',
      supportedReasoningEfforts: settings.reasoningEffort === 'off' ? [] : [settings.reasoningEffort] }];
  }

  /** Resolves the selected chat's model without changing shared settings. */
  function activeProfile() {
    const profiles = profilesFrom(state.settings);
    return profiles.find(profile => profile.id === (state.activeProfileId || state.session.modelProfileId))
      || profiles.find(profile => profile.id === state.settings.defaultProfileId) || profiles[0];
  }

  /** Replaces selector choices using text nodes so profile names cannot inject markup. */
  function selectOptions(select, options, value) {
    select.replaceChildren(...options.map(([id, label]) => {
      const option = el('option', '', label); option.value = id; return option;
    }));
    select.value = value;
  }

  /** Offers only the active profile's declared reasoning levels and the provider's default behavior. */
  function renderModelSelectors() {
    const profile = activeProfile();
    selectOptions($('modelSelector'), profilesFrom(state.settings).map(profile => [profile.id, profile.name]), profile.id);
    const effort = state.activeEffort ?? state.session.reasoningEfforts?.[profile.id] ?? profile.reasoningEffort;
    selectOptions($('effortSelector'), ['off', ...profile.supportedReasoningEfforts].map(value => [value, effortLabel(value)]), effort);

    // Captions show the current choices; tooltips name what each choice controls.
    const effortName = effortLabel($('effortSelector').value);
    $('modelCaption').textContent = profile.name;
    $('effortCaption').textContent = effortName;
    $('modelSelector').title = `Model profile for this chat: ${profile.name}`;
    $('effortSelector').title = `Reasoning effort for this chat: ${effortName}`;
    $('effortSelector').hidden = $('effortControl').hidden = !profile.supportedReasoningEfforts.length;
  }

  /** Keeps the profile editor and default-profile list aligned with locally edited names. */
  function renderProfileLists(defaultId = $('defaultProfileId').value) {
    const choices = profileDrafts.map(profile => [profile.id, profile.name]);
    selectOptions($('profileEditor'), choices, editingProfileId);
    selectOptions($('defaultProfileId'), choices, defaultId || state.settings.defaultProfileId || profileDrafts[0].id);
    $('removeProfile').disabled = profileDrafts.length < 2 || settingsSaving || state.anyRunning || state.running;
  }

  /** Shows a profile's controls without discarding other unsaved profile edits. */
  function populateProfile() {
    const profile = profileDrafts.find(profile => profile.id === editingProfileId), form = $('settingsForm');
    for (const key of ['endpointUrl', 'apiMode', 'model', 'credentialId', 'maxContextTokens', 'temperature', 'reasoningSummary']) {
      const field = form.elements.namedItem(key);
      if (field.type === 'checkbox') field.checked = profile[key];
      else field.value = profile[key] ?? '';
    }
    form.elements.namedItem('profileName').value = profile.name;
    $('supportedReasoningEfforts').value = profile.supportedReasoningEfforts.join(', ');
    syncDefaultEffort(profile.reasoningEffort);
    renderProfileKey();
  }

  /** Labels known effort names and shows provider-specific names exactly as configured. */
  function effortLabel(effort) {
    return effortLabels[effort] || effort;
  }

  /**
   * Parses the comma-separated supported effort field into unique names in entry order.
   * Throws when a name contains unsupported characters or uses the reserved off value.
   */
  function supportedEfforts() {
    const names = $('supportedReasoningEfforts').value.split(',').map(effort => effort.trim()).filter(Boolean);
    const invalid = names.find(effort => effort === 'off' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(effort));
    if (invalid !== undefined) throw new Error(`Invalid reasoning effort "${invalid}". Use up to 40 letters, numbers, dots, underscores, or hyphens; off is reserved.`);
    return [...new Set(names)];
  }

  /** Restricts the initial effort to the profile's entered supported values, ignoring the list while it is invalid. */
  function syncDefaultEffort(value = $('settingsForm').elements.namedItem('reasoningEffort').value) {
    let supported;
    try { supported = supportedEfforts(); } catch { return; }
    selectOptions($('settingsForm').elements.namedItem('reasoningEffort'), ['off', ...supported].map(effort => [effort, effortLabel(effort)]),
      value === 'off' || supported.includes(value) ? value : 'off');
  }

  /** Reports credentials for the edited profile only after its current route has been saved. */
  function renderProfileKey() {
    const profile = profileDrafts.find(profile => profile.id === editingProfileId);
    const configured = profilesFrom(state.settings).find(value => value.id === profile?.id);
    const saved = configured && profile.endpointUrl === configured.endpointUrl && profile.credentialId === configured.credentialId
      && (state.profileKeys?.[profile.id] ?? state.apiKeySet);
    $('keyStatus').textContent = saved ? 'API key saved securely' : 'No API key saved for this endpoint';
    $('keyButton').textContent = saved ? 'Change API key' : 'Set API key';
  }

  function populateSettings(settings) {
    $('extensionVersion').textContent = `Aigent Chat version ${state.version}`;
    for (const [key, value] of Object.entries(settings)) {
      const field = $('settingsForm').elements.namedItem(key); if (!field) continue;
      if (field.type === 'checkbox') field.checked = value;
      else field.value = key === 'mcpServers' ? JSON.stringify({ mcpServers: value }, null, 2)
        : key === 'permission' ? JSON.stringify(value, null, 2) : value ?? '';
    }
    profileDrafts = structuredClone(profilesFrom(settings));
    if (!profileDrafts.some(profile => profile.id === editingProfileId)) editingProfileId = settings.defaultProfileId || profileDrafts[0].id;
    renderProfileLists(settings.defaultProfileId);
    populateProfile();
    $('permissionContext').textContent = `Tool workspace context (first root): ${state.permissionContext || '(no workspace folder)'}`;
    $('permissionSources').textContent = JSON.stringify(state.permissionLayers || [], null, 2) + (state.permissionDiagnostics ? `\n${state.permissionDiagnostics}` : '');
  }

  /** Renders the selected chat's approval controls and reveals newly pending decisions. */
  function renderApprovals() {
    const container = $('approvals');
    const previousIds = new Set(Array.from(container.children, node => node.dataset.approvalId));
    const cards = approvalCards.filter(card => card.chatId === state?.session.id);
    renderChatActivity();

    // Approval controls use only host-generated IDs. All untrusted text uses textContent.
    container.replaceChildren();
    for (const card of cards) {
      const node = el('section', 'approval-card');
      node.dataset.approvalId = card.id;
      node.append(el('strong', '', card.kind === 'repeat' ? 'Repeated tool call' : card.kind === 'server' ? 'Accept server startup' : 'Tool approval'),
        el('div', '', `${card.serverId}${card.toolName ? `/${card.toolName}` : ''}`),
        el('p', 'hint', card.scope), el('pre', '', JSON.stringify(card.redactedArguments ?? card.arguments, null, 2)));
      if (card.review) node.append(reviewInfo(card.review));
      if (card.source?.kind === 'builtin') node.append(el('pre', 'hint', JSON.stringify(card.source.context, null, 2)));
      if (card.kind !== 'server') {
        const inspect = el('details'), summary = el('summary', '', 'Inspect complete arguments (may contain secrets)');
        inspect.append(summary, el('pre', '', JSON.stringify(card.arguments, null, 2))); node.append(inspect);
      }
      if (card.trace) node.append(el('pre', 'hint', JSON.stringify(card.trace, null, 2)));
      const choices = card.kind === 'tool' ? [['once', 'Allow once'], ['chat', 'Allow matching calls for this chat'], ['reject', 'Reject']]
        : card.kind === 'repeat' ? [['continue', 'Continue once'], ['stop', 'Stop turn']] : [['once', 'Accept configuration'], ['reject', 'Reject startup']];
      const actions = el('div', 'approval-actions');
      for (const [decision, label] of choices) {
        const button = el('button', 'secondary', label);
        button.type = 'button';
        button.addEventListener('click', () => {
          actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
          postChat('approvalReply', { id: card.id, decision });
        });
        actions.append(button);
      }
      node.append(actions); container.append(node);
    }
    renderPermissionMode();
    $('permissionDiagnostic').textContent = state?.permissionDiagnostics ? `Tools disabled: ${state.permissionDiagnostics}` : '';
    $('permissionDiagnostic').hidden = !state?.permissionDiagnostics;

    // Reveal new decisions after their height is included, without interrupting other pages or repeated updates.
    if (page === 'chat' && cards.some(card => !previousIds.has(card.id))) scrollBottom(true);
  }

  function reviewInfo(review) {
    const node = el('div', 'review-assessment'), assessment = review.assessment;
    if (assessment) {
      node.append(el('p', '', `Risk: ${assessment.risk}`));
      if (typeof assessment.explanation === 'string' && assessment.explanation.trim()) {
        node.append(el('p', 'hint', `Why: ${assessment.explanation}`));
      }
    }
    else node.append(el('p', '', 'Risk: unavailable · Manual approval required'), el('p', 'hint', review.error || 'Reviewer unavailable.'));
    return node;
  }

  function focusApprovals() {
    if (approvalCards.some(card => card.chatId === state?.session.id)) {
      setPage('chat');
      scrollBottom(true);
    }
  }
  async function addImages(files) {
    if (state?.running || submitting) return;
    const sessionId = state?.session.id;
    try {
      const selected = Array.from(files);
      if (attachments.length + selected.length > 10) throw new Error('Attach up to 10 images.');
      if (selected.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))) throw new Error('Use PNG, JPEG, WebP, or GIF images.');
      if (selected.some(file => file.size > 20 * 1024 * 1024)) throw new Error('Each image must be smaller than 20 MB.');
      const added = await Promise.all(selected.map(file => new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
        reader.onload = () => resolve({ id: crypto.randomUUID(), name: file.name || 'Pasted image', dataUrl: reader.result }); reader.readAsDataURL(file);
      })));
      if ([...attachments, ...added].reduce((size, image) => size + image.dataUrl.length * .75, 0) > 50 * 1024 * 1024) throw new Error('Images must be smaller than 50 MB in total.');
      if (state?.session.id !== sessionId || state?.running || submitting) return;
      attachments.push(...added); renderAttachments(); saveDraft();
    } catch (error) { notice(error.message, true); }
  }

  /** Inserts text at the prompt's cursor, padded with spaces so it never joins adjacent words. */
  function insertIntoPrompt(text) {
    const prompt = $('prompt'), start = prompt.selectionStart, end = prompt.selectionEnd;
    const before = prompt.value.slice(0, start), after = prompt.value.slice(end);
    const lead = before && !/\s$/.test(before) ? ' ' : '', trail = /^\s/.test(after) ? '' : ' ';

    // Replace any selected prompt text and leave the cursor after the inserted reference.
    prompt.value = before + lead + text + trail + after;
    const caret = start + lead.length + text.length + trail.length;
    prompt.focus(); prompt.setSelectionRange(caret, caret);
    saveDraft();
  }

  /** Shows the active-file menu item as loading, available with the file's name, or unavailable with a reason. */
  function renderReferenceItem(reference) {
    const item = $('referenceFile');
    item.replaceChildren('Reference active file');
    item.disabled = !reference?.text;
    item.title = reference?.text ? `Insert ${reference.text}` : reference?.unavailable || '';
    if (reference?.text) item.append(el('span', 'hint', ` · ${reference.name}`));
    else if (reference?.unavailable) item.append(el('span', 'hint', ` · ${reference.unavailable}`));
  }

  /** Opens the add menu above its button and asks the host which file is active. */
  function openAttachMenu() {
    if ($('attachButton').disabled) return;
    attachMenu = { requestId: crypto.randomUUID() };
    renderReferenceItem(undefined);
    post('activeFileRequest', { requestId: attachMenu.requestId });

    // Anchor the menu's bottom-left corner just above the button.
    const area = $('composerArea').getBoundingClientRect(), button = $('attachButton').getBoundingClientRect();
    $('attachMenu').style.left = `${button.left - area.left}px`;
    $('attachMenu').style.bottom = `${area.bottom - button.top + 4}px`;
    $('attachMenu').hidden = false;
    $('attachButton').setAttribute('aria-expanded', 'true');
    $('attachImage').focus();
  }

  /** Hides the add menu and optionally returns keyboard focus to its button. */
  function closeAttachMenu(restoreFocus = true) {
    if (!attachMenu) return;
    attachMenu = undefined;
    $('attachMenu').hidden = true;
    $('attachButton').setAttribute('aria-expanded', 'false');
    if (restoreFocus) $('attachButton').focus();
  }

  $('composer').addEventListener('submit', event => {
    event.preventDefault(); if (state?.running || submitting || settingsSaving || selectionPending || (!$('prompt').value.trim() && !attachments.length)) return;
    if (toolPicker?.loading) return;
    if (toolPicker) closeToolPicker();
    closePermissionPicker(false);
    submitting = true; renderRunning(); postChat('send', { text: $('prompt').value, images: attachments,
      ...(selectedTools === undefined ? {} : { enabledTools: [...selectedTools] }) });
  });
  $('toolsButton').addEventListener('click', event => toolPicker && !toolPicker.turnId ? closeToolPicker() : openToolPicker(undefined, event.currentTarget));
  $('closeToolPicker').addEventListener('click', closeToolPicker);
  $('refreshTools').addEventListener('click', discoverTools);
  $('enableAllTools').addEventListener('click', () => selectTools(toolPicker.turnId ? toolPicker.catalog.map(tool => tool.name) : undefined));
  $('disableAllTools').addEventListener('click', () => {
    if (toolPicker?.loading) {
      postChat('cancelToolDiscovery'); toolPicker.loading = false;
      renderRunning();
    }
    selectTools([]);
  });
  $('toolPicker').addEventListener('keydown', event => { if (event.key === 'Escape') closeToolPicker(); });
  $('prompt').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('composer').requestSubmit(); } });
  $('prompt').addEventListener('input', saveDraft);
  $('prompt').addEventListener('paste', event => { const files = Array.from(event.clipboardData?.files || []); if (files.length) { event.preventDefault(); void addImages(files); } });
  $('composer').addEventListener('dragover', event => event.preventDefault());
  $('composer').addEventListener('drop', event => { event.preventDefault(); void addImages(event.dataTransfer.files); });
  // The add menu chooses between attaching images and referencing the active editor file.
  $('attachButton').addEventListener('click', () => attachMenu ? closeAttachMenu() : openAttachMenu());
  $('attachImage').addEventListener('click', () => { closeAttachMenu(false); $('imageFiles').click(); });
  $('referenceFile').addEventListener('click', () => {
    const text = attachMenu?.reference?.text;
    closeAttachMenu(false);
    if (text && !$('prompt').disabled) insertIntoPrompt(text);
  });

  // Arrow keys move between enabled items; Escape and Tab leave the menu.
  $('attachMenu').addEventListener('keydown', event => {
    const items = Array.from($('attachMenu').querySelectorAll('button:not(:disabled)'));
    const index = items.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); closeAttachMenu(); }
    else if (event.key === 'Tab') closeAttachMenu(false);
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  document.addEventListener('mousedown', event => {
    if (attachMenu && !$('attachMenu').contains(event.target) && !$('attachButton').contains(event.target)) closeAttachMenu(false);
  });
  $('imageFiles').addEventListener('change', event => { void addImages(event.target.files); event.target.value = ''; });
  $('stopButton').addEventListener('click', () => postChat('stop'));
  $('showTerminal').addEventListener('click', () => postChat('showTerminal'));
  $('resetTerminal').addEventListener('click', () => postChat('resetTerminal'));
  $('closeChat').addEventListener('click', () => postChat('closeChat'));
  $('permissionMode').addEventListener('click', () => $('permissionPicker').hidden ? openPermissionPicker() : closePermissionPicker());
  $('closePermissionPicker').addEventListener('click', () => closePermissionPicker());
  $('permissionPicker').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closePermissionPicker(); }
  });
  $('permissionPicker').addEventListener('change', event => {
    if (!event.target.matches('input[name="permissionMode"]')) return;
    postChat('permissionMode', { mode: event.target.value });
  });
  $('revokePermissions').addEventListener('click', () => postChat('revokePermissions'));
  function openMarkdownLink(event) {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const file = event.target.closest?.('a.file-link');
    if (file) {
      event.preventDefault();
      post('openFile', { path: file.dataset.filePath,
        ...(file.dataset.fileLine === undefined ? {} : { line: Number(file.dataset.fileLine) }),
        ...(file.dataset.fileColumn === undefined ? {} : { column: Number(file.dataset.fileColumn) }) });
      return;
    }
    const link = event.target.closest?.('.markdown a');
    if (!link) return;
    event.preventDefault();
    const url = safeLinkUrl(link.getAttribute('href'));
    if (url) post('openLink', { url });
  }
  $('messages').addEventListener('click', openMarkdownLink);
  $('messages').addEventListener('auxclick', openMarkdownLink);
  $('newButton').addEventListener('click', () => { setPage('chat', true); post('newChat'); });
  $('renameButton').addEventListener('click', () => postChat('renameSession'));
  $('toggleHistory').addEventListener('click', () => { setHistoryExpanded(!historyExpanded); saveDraft(); });
  $('toggleChat').addEventListener('click', () => { setChatExpanded(!chatExpanded); saveDraft(); });
  $('historySearch').addEventListener('input', renderHistory);
  $('settingsButton').addEventListener('click', () => setPage(page === 'settings' ? 'chat' : 'settings'));
  $('configureButton').addEventListener('click', () => setPage('settings'));
  $('closeSettings').addEventListener('click', () => setPage('chat')); $('dismissNotice').addEventListener('click', () => { $('notice').hidden = true; });
  $('keyButton').addEventListener('click', () => {
    if (settingsDirty || settingsSaving) { notice('Save valid profile settings before setting its API key.', true); return; }
    post('setApiKey', { profileId: editingProfileId });
  });
  $('secretButton').addEventListener('click', () => post('setMcpSecret'));
  $('reviewerKeyButton').addEventListener('click', () => post('setReviewerApiKey'));
  function flushSettings() {
    if (settingsSaving || !queuedSettings) return;
    settingsSaving = true;
    const fields = queuedSettings; queuedSettings = undefined;
    renderRunning(); post('saveSettings', fields);
  }
  function saveSettingsForm() {
    if (!state || (state.anyRunning ?? state.running) || submitting) return;
    settingsDirty = true;
    const revision = ++settingsRevision;
    queuedSettings = undefined;
    const form = $('settingsForm');
    const invalid = Array.from(form.elements).find(field => field.validity && !field.validity.valid);
    if (invalid) {
      $('settingsError').hidden = false; $('settingsError').textContent = `Settings not saved: ${invalid.validationMessage}`;
      return;
    }
    try {
      const values = new FormData($('settingsForm')), settings = Object.fromEntries(values.entries());
      settings.temperature = values.get('temperature') === '' ? null : Number(values.get('temperature'));
      settings.maxContextTokens = values.get('maxContextTokens') === '' ? null : Number(values.get('maxContextTokens'));
      settings.maxIterations = Number(values.get('maxIterations')); settings.requestTimeoutSeconds = Number(values.get('requestTimeoutSeconds'));
      settings.maxToolResultChars = Number(values.get('maxToolResultChars'));
      settings.reviewerTimeoutSeconds = Number(values.get('reviewerTimeoutSeconds'));
      settings.reasoningSummary = $('settingsForm').elements.namedItem('reasoningSummary').checked;
      const profile = profileDrafts.find(profile => profile.id === editingProfileId);
      Object.assign(profile, { name: values.get('profileName'), credentialId: values.get('credentialId'),
        endpointUrl: settings.endpointUrl, apiMode: settings.apiMode, model: settings.model,
        maxContextTokens: settings.maxContextTokens, temperature: settings.temperature,
        reasoningEffort: settings.reasoningEffort, reasoningSummary: settings.reasoningSummary,
        supportedReasoningEfforts: supportedEfforts() });
      settings.modelProfiles = structuredClone(profileDrafts);
      settings.defaultProfileId = values.get('defaultProfileId');

      // Keep legacy settings coherent with the default profile for older extension installations.
      const fallback = profileDrafts.find(profile => profile.id === settings.defaultProfileId);
      for (const key of ['endpointUrl', 'apiMode', 'model', 'maxContextTokens', 'temperature', 'reasoningEffort', 'reasoningSummary']) settings[key] = fallback[key];
      renderProfileLists(settings.defaultProfileId);
      settings.expandDetails = $('settingsForm').elements.namedItem('expandDetails').checked;
      settings.collapseDetailsOnComplete = $('settingsForm').elements.namedItem('collapseDetailsOnComplete').checked;
      settings.showOtherWorkspaceChats = $('settingsForm').elements.namedItem('showOtherWorkspaceChats').checked;
      settings.permission = JSON.parse(values.get('permission'));
      settings.permissionMode = state.settings.permissionMode;
      const mcp = JSON.parse(values.get('mcpServers'));
      if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp) || Object.keys(mcp).length !== 1
        || !mcp.mcpServers || typeof mcp.mcpServers !== 'object' || Array.isArray(mcp.mcpServers)) {
        throw new Error('Use an object with mcpServers keyed by server name.');
      }
      settings.mcpServers = mcp.mcpServers; $('settingsError').hidden = true;
      queuedSettings = { settings, revision }; flushSettings();
    } catch (error) { $('settingsError').hidden = false; $('settingsError').textContent = `Invalid settings (profiles, MCP, or permissions): ${error.message}`; }
  }

  // Profile navigation saves the current editor before showing another profile's controls.
  $('profileEditor').addEventListener('change', event => {
    const next = event.target.value; event.stopPropagation(); saveSettingsForm();
    if (!$('settingsError').hidden) { $('profileEditor').value = editingProfileId; return; }
    editingProfileId = next; renderProfileLists(); populateProfile();
  });
  $('addProfile').addEventListener('click', () => {
    saveSettingsForm();
    if (!$('settingsError').hidden) return;
    const source = profileDrafts.find(profile => profile.id === editingProfileId), id = `profile-${crypto.randomUUID()}`;
    profileDrafts.push({ ...structuredClone(source), id, credentialId: id, name: 'New model' });
    editingProfileId = id; renderProfileLists(); populateProfile(); saveSettingsForm();
  });
  $('removeProfile').addEventListener('click', () => {
    if (profileDrafts.length < 2) return;
    profileDrafts = profileDrafts.filter(profile => profile.id !== editingProfileId);
    editingProfileId = profileDrafts[0].id;
    const fallback = profileDrafts.some(profile => profile.id === $('defaultProfileId').value) ? $('defaultProfileId').value : editingProfileId;
    renderProfileLists(fallback); populateProfile(); saveSettingsForm();
  });
  $('supportedReasoningEfforts').addEventListener('input', () => syncDefaultEffort());

  // The host acknowledges selections before enabling Send, preventing a stale-profile submission.
  $('modelSelector').addEventListener('change', () => {
    selectionPending = true; renderRunning(); postChat('modelSelection', { profileId: $('modelSelector').value });
  });
  $('effortSelector').addEventListener('change', () => {
    selectionPending = true; renderRunning(); postChat('modelSelection', { profileId: activeProfile().id, effort: $('effortSelector').value });
  });
  // Display preferences save on their own so a run, or an invalid edit elsewhere in the form, cannot block them.
  for (const name of DISPLAY_PREFERENCES) {
    const field = $('settingsForm').elements.namedItem(name);
    const savePreference = event => {
      event.stopPropagation();
      if (event.type !== 'change' || !state) return;
      post('displayPreferences', { preferences: { [name]: field.checked } });
    };
    field.addEventListener('input', savePreference);
    field.addEventListener('change', savePreference);
  }
  $('settingsForm').addEventListener('input', saveSettingsForm);
  $('settingsForm').addEventListener('change', saveSettingsForm);
  $('settingsForm').addEventListener('submit', event => { event.preventDefault(); saveSettingsForm(); });
  window.addEventListener('message', event => {
    const message = event.data;
    switch (message.type) {
      case 'state': {
        const firstState = !state;
        const changedSession = state && state.session.id !== message.session.id, firstMismatch = !state && saved.sessionId && saved.sessionId !== message.session.id;
        if (changedSession && toolPicker) closeToolPicker();
        if (changedSession) closePermissionPicker(false);
        if (changedSession) saveDraft();
        if (state && (JSON.stringify(state.settings.mcpServers) !== JSON.stringify(message.settings.mcpServers)
          || state.bashStatus !== message.bashStatus || state.trusted !== message.trusted)) toolCatalogs.clear();
        state = message; submitting = false; selectionPending = false;
        renderFileChanges();
        approvalCards = state.approvalCards || []; renderApprovals();
        if (changedSession || firstMismatch || !turnNodes.size) { restoreDraft(state.session.id); saveDraft(); }
        if (page !== 'settings' && !settingsDirty) populateSettings(state.settings);
        if (profileDrafts.length) renderProfileKey();
        $('reviewerKeyStatus').textContent = state.reviewerApiKeySet ? 'Reviewer key saved securely' : 'No separate reviewer key';
        $('reviewerKeyButton').textContent = state.reviewerApiKeySet ? 'Change reviewer API key' : 'Set reviewer API key';
        const followRunning = (firstState || changedSession) && state.running;
        renderHistoryActivity(); renderSession(followRunning);
        if (page === 'chat' && historyExpanded) renderHistory();
        focusApprovals();
        if (toolPicker?.turnId) {
          const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
          toolPicker.selection = turn?.enabledTools; toolPicker.catalog = turn?.availableTools ?? [];
          renderToolPicker();
        }
        if (followRunning) scrollBottom(true);
        break;
      }
      case 'fileChanges':
        if (state && state.session.id === message.sessionId) {
          state.fileChanges = message.files;
          renderFileChanges();
        }
        break;
      case 'turnUpdate': {
        if (!state || state.session.id !== message.sessionId) return;
        const turn = state.session.turns.find(turn => turn.id === message.turn.id), nodes = turnNodes.get(message.turn.id);
        if (!turn || !nodes) return;
        const follow = nearBottom();

        // Cleared optional fields are omitted from JSON messages, so an absent value must erase the previous one.
        Object.assign(turn, { activity: undefined, lastUsage: undefined }, message.turn);
        state.session.usage = message.usage;

        // Redraw the turn and everything derived from its progress.
        renderParts(turn, nodes.parts); nodes.assistantFooter.replaceChildren(assistantTime(turn)); syncTimers(); renderUsage();
        if (toolPicker?.turnId === turn.id) renderToolPicker();
        if (follow) scrollBottom(); break;
      }
      case 'draft': {
        const sessionId = message.sessionId ?? state?.session.id;
        drafts.set(sessionId, { text: message.text || '', images: message.images || [],
          ...(message.enabledTools === undefined ? {} : { enabledTools: message.enabledTools }) });
        if (sessionId === state?.session.id) {
          restoreDraft(sessionId); submitting = false; renderAttachments(); renderRunning(); setPage('chat');
        }
        saveDraft(); break;
      }
      case 'chatDeleted': deletedChats.add(message.sessionId); drafts.delete(message.sessionId); saveDraft(); break;
      case 'chatActivity':
        if (state) {
          state.sessions = message.sessions; state.anyRunning = message.anyRunning;
          renderHistoryActivity(); renderRunning();
          if (page === 'chat' && historyExpanded) renderHistory();
        }
        break;
      case 'showSettings': setPage('settings'); break;
      case 'activeFile':
        // Replies to an earlier opening of the menu are ignored.
        if (!attachMenu || message.requestId !== attachMenu.requestId) break;
        attachMenu.reference = { text: message.text, name: message.name, unavailable: message.unavailable };
        renderReferenceItem(attachMenu.reference); break;
      case 'toolCatalogStatus':
      case 'toolCatalog': {
        if (!toolPicker || message.sessionId !== toolPicker.sessionId || message.requestId !== toolPicker.requestId) break;
        toolPicker.statuses = message.statuses || {};
        if (message.type === 'toolCatalog') {
          toolPicker.loading = false; toolPicker.catalog = message.catalog || [];
          toolCatalogs.set(message.sessionId, toolPicker.catalog);
        }
        renderToolPicker(); renderRunning(); break;
      }
      case 'approvals': approvalCards = message.cards || []; renderApprovals(); break;
      case 'serverStatus': if (state && (!message.sessionId || message.sessionId === state.session.id)) { state.serverStatus = message.serverStatus; state.toolCount = message.toolCount; renderServers(); } break;
      case 'settingsSaved':
        settingsSaving = false;
        // Only the latest successful save resolves settings errors; newer invalid edits remain visible.
        if (message.revision === settingsRevision) {
          settingsDirty = false;
          $('settingsError').hidden = true;

          // Preserve unrelated notices that may have replaced the settings banner.
          if (noticeSource === 'settings') {
            $('notice').hidden = true;
            noticeSource = undefined;
          }
        }

        flushSettings(); renderRunning(); break;
      case 'settingsSaveFailed':
        settingsSaving = false;
        if (message.revision === settingsRevision) {
          $('settingsError').hidden = false; $('settingsError').textContent = `Settings not saved: ${message.text}`;
          if (page !== 'settings') notice(`Settings not saved: ${message.text}`, true, 'settings');
        }
        flushSettings(); renderRunning(); break;
      case 'notice':
        if (!message.sessionId || message.sessionId === state?.session.id) { submitting = false; selectionPending = false; renderRunning(); if (state) renderModelSelectors(); notice(message.text, message.error); }
        break;
    }
  });
  setHistoryExpanded(historyExpanded);
  setChatExpanded(chatExpanded);
  renderAttachments(); post('ready');
})();
