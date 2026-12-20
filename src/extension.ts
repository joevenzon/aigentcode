import * as vscode from 'vscode';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ApiClient } from './api';
import { newTurn, runAgent } from './agent';
import { validateImages } from './images';
import { McpRegistry, validateServers } from './mcp';
import { DEFAULTS, readAuthorizationState, readBashAvailability, readReviewerSettings, readSettings, saveDisplayPreferences, savePermissionMode, saveSettings, DISPLAY_PREFERENCES, validateSettings, workspaceContext } from './settings';
import { ApprovalManager, redactArguments } from './approvals';
import { createSession, forkSession, sameWorkspace, SessionStore, SessionSummary, sessionWorkspace } from './store';
import { errorText, JsonRecord, Session, sessionUsage, ToolOption } from './types';
import { safeLinkUrl } from './links';
import { openFileReference } from './open-file';
import { activeFileReference } from './active-file';
import { reviewerApiKey, reviewTool } from './reviewer';
import { BASH_DEFINITION, BuiltinToolRegistry } from './builtin-tools';
import { FILE_TOOL_DEFINITIONS, FileToolRegistry } from './file-tools/registry';
import { CompositeToolRegistry, SelectedToolRegistry, validateToolSelection } from './tools';
import { TerminalAdapter, TerminalSessions } from './terminal-sessions';
import { readWorkspaceInstructions } from './instructions';
import { FileChanges, type FileChange } from './file-changes';
import { profileSecretKey, selectedProfile, settingsForChat, turnModelConfig, validateProfiles } from './profiles';
import { renderRequestPreview } from './request-preview';

const API_KEY = 'aigent.apiKey';
const REVIEWER_API_KEY = 'aigent.reviewerApiKey';

/** Owns a loaded chat and its generation independently of the selected sidebar chat. */
interface ChatRuntime {
  session: Session;
  controller?: AbortController;
  registry?: SelectedToolRegistry;
  discoveryRequestId?: string;
  discoveryController?: AbortController;
  discoveryRun?: Promise<void>;
  run?: Promise<void>;
  serverStatus: Record<string, string>;
  timer?: ReturnType<typeof setTimeout>;
  lastSaveError?: string;
  unread: boolean;
  activity?: { key: string; startedAt: number; text: string };
  changes?: Promise<FileChanges>;
  changesError?: string;
}

let provider: ChatProvider | undefined;
export function activate(context: vscode.ExtensionContext): void {
  provider = new ChatProvider(context);
  context.subscriptions.push(provider,
    vscode.window.registerWebviewViewProvider('aigent.chat', provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('aigent.openChat', () => provider!.open()),
    vscode.commands.registerCommand('aigent.newChat', () => provider!.newChat()),
    vscode.commands.registerCommand('aigent.settings', () => provider!.openSettings()),
    vscode.commands.registerCommand('aigent.setApiKey', () => provider!.setApiKey()),
    vscode.commands.registerCommand('aigent.setReviewerApiKey', () => provider!.setApiKey(true)),
    vscode.commands.registerCommand('aigent.reviewPermissions', () => provider!.reviewGrants()),
    vscode.commands.registerCommand('aigent.showTerminal', () => provider!.terminalAction(false)),
    vscode.commands.registerCommand('aigent.resetTerminal', () => provider!.terminalAction(true)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('aigent') || event.affectsConfiguration('terminal.integrated')) provider!.configurationChanged(event);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider!.configurationChanged()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void provider!.sendState())
  );
}
export async function deactivate(): Promise<void> { await provider?.shutdown(); }

class ChatProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private store: SessionStore;
  private session?: Session;
  private sessions: SessionSummary[] = [];
  private chats = new Map<string, ChatRuntime>();
  private initialised: Promise<void>;
  private actions: Promise<void> = Promise.resolve();
  private closing = false;
  private settingsPending = false;
  private webviewReady = false;
  private approvals: ApprovalManager;
  private terminals: TerminalSessions;
  private notifiedApprovals = new Set<string>();
  private originalDocuments = new Map<string, () => Promise<string>>();
  private requestPreviews = new Map<string, string>();
  private requestPreviewCount = 0;
  constructor(private context: vscode.ExtensionContext) {
    // A content provider keeps saved originals read-only in native VS Code diff editors.
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('aigent-original', {
      provideTextDocumentContent: uri => {
        const read = this.originalDocuments.get(uri.toString());
        if (!read) throw new Error('This chat original is no longer available.');
        return read();
      }
    }));

    // Request previews are read-only snapshots; each opening gets a fresh URI so stale text is never reused.
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('aigent-request', {
      provideTextDocumentContent: uri => {
        const text = this.requestPreviews.get(uri.toString());
        if (text === undefined) throw new Error('This request preview is no longer available.');
        return text;
      }
    }));
    this.approvals = new ApprovalManager(readAuthorizationState, cards => {
      if (!cards.length) this.notifiedApprovals.clear();
      this.post({ type: 'approvals', cards: cards.map(card => ({ ...card, redactedArguments: redactArguments(card.arguments) })) });
      this.publishActivity();
      for (const card of cards) {
        if (this.notifiedApprovals.has(card.id)) continue;
        this.notifiedApprovals.add(card.id);
        const title = this.chats.get(card.chatId)?.session.title ?? 'Chat';
        void vscode.window.showInformationMessage(`Aigent needs approval in ${title}: ${card.serverId}${card.toolName ? `/${card.toolName}` : ' server startup'}`, 'Review')
          .then(action => {
            if (action === 'Review') void this.enqueue(async () => {
              if (!this.chats.has(card.chatId)) return;
              await this.selectChat(card.chatId); await this.open();
            }).catch(() => undefined);
          });
      }
    }, (chatId, turnId) => {
      const chat = this.chats.get(chatId);
      if (chat?.session.turns.at(-1)?.id === turnId) chat.controller?.abort();
    }, context.globalState.get<string[]>('acceptedMcpConfigurations') ?? [],
    async fingerprints => { await context.globalState.update('acceptedMcpConfigurations', fingerprints); });
    const noEvent = () => ({ dispose() {} });
    const adapter: TerminalAdapter = {
      createTerminal: options => vscode.window.createTerminal(options),
      onClose: listener => vscode.window.onDidCloseTerminal?.(listener) ?? noEvent(),
      onIntegration: listener => vscode.window.onDidChangeTerminalShellIntegration?.(listener) ?? noEvent(),
      onStart: listener => vscode.window.onDidStartTerminalShellExecution?.(listener) ?? noEvent(),
      onEnd: listener => vscode.window.onDidEndTerminalShellExecution?.(listener) ?? noEvent()
    };
    this.terminals = new TerminalSessions(adapter, (chatId, text) => {
      this.approvals.revoke(chatId);
      this.post({ type: 'notice', sessionId: chatId, text });
    });
    this.store = new SessionStore(join(context.globalStorageUri.fsPath, 'sessions'));
    this.initialised = this.initialise();
  }
  private async initialise(): Promise<void> {
    await this.migrateModelProfiles();
    this.sessions = await this.store.list();

    // Restore this workspace's last chat; another workspace's chat would carry that workspace's instructions.
    const last = this.context.workspaceState.get<string>('activeSession');
    if (last && this.sessions.some(session => session.id === last)) {
      try { this.session = await this.store.load(last); } catch { /* Open a fresh session below. */ }
    }
    if (!this.session) {
      this.session = await this.createWorkspaceSession();
      await this.store.save(this.session);
    }

    const bindProfile = this.session.modelProfileId === undefined;
    this.remember(this.session);
    if (bindProfile) await this.store.save(this.session);
    await this.context.workspaceState.update('activeSession', this.session.id);
  }

  /** Converts the legacy route and key into the initial user profile once, binding keys to their endpoints. */
  private async migrateModelProfiles(): Promise<void> {
    const config = vscode.workspace.getConfiguration('aigent', vscode.workspace.workspaceFolders?.[0]?.uri);
    const configured = config.inspect<unknown[]>('modelProfiles')?.globalValue;
    if (configured === undefined || (Array.isArray(configured) && !configured.length)) {
      const settings = readSettings();
      const profiles = validateProfiles(settings.modelProfiles);
      const key = await this.context.secrets.get(API_KEY);
      if (key) await this.context.secrets.store(profileSecretKey(profiles[0]!), key);

      // Preserve the legacy user-only reviewer route before importing any workspace chat overrides.
      const reviewer = readReviewerSettings();
      if (typeof settings.reviewerModel === 'string' && !settings.reviewerModel.trim()) await config.update('reviewerModel', reviewer.model, vscode.ConfigurationTarget.Global);
      if (!settings.reviewerEndpointUrl) await config.update('reviewerEndpointUrl', reviewer.endpointUrl, vscode.ConfigurationTarget.Global);
      if (settings.reviewerApiMode === 'inherit') await config.update('reviewerApiMode', reviewer.apiMode, vscode.ConfigurationTarget.Global);

      // Save credentials before the catalog; retrying an interrupted migration remains safe.
      await config.update('defaultProfileId', profiles[0]!.id, vscode.ConfigurationTarget.Global);
      await config.update('modelProfiles', profiles, vscode.ConfigurationTarget.Global);
      if (key) await this.context.secrets.delete(API_KEY);
    }

    if (!this.context.globalState.get<boolean>('reviewerCredentialBound')) {
      try {
        const reviewer = readReviewerSettings();
        const key = await this.context.secrets.get(REVIEWER_API_KEY);
        if (key) await this.context.secrets.store(this.reviewerSecretKey(reviewer.endpointUrl), key);
        await this.context.globalState.update('reviewerCredentialBound', true);
        if (key) await this.context.secrets.delete(REVIEWER_API_KEY);
      } catch {
        // Invalid reviewer routing leaves ordinary chat available and Auto asks a human.
      }
    }
  }

  /** Resolves a reviewer credential independently of whichever profile is active in a chat. */
  private reviewerSecretKey(endpointUrl: string): string {
    return profileSecretKey({ credentialId: 'reviewer', endpointUrl }).replace('aigent.profile.', 'aigent.reviewer.');
  }

  /** Opens a chat with the current defaults, keeping its live choices independent of other chats. */
  private remember(session: Session): ChatRuntime {
    const settings = readSettings();
    session.modelProfileId ??= settings.defaultProfileId;
    this.approvals.setMode(session.id, settings.permissionMode);

    const chat: ChatRuntime = { session, serverStatus: {}, unread: false };
    this.chats.set(session.id, chat);
    return chat;
  }

  /** Restores the selected chat's originals and publishes committed built-in file changes. */
  private changesFor(chat: ChatRuntime): Promise<FileChanges> | undefined {
    const workspace = chat.session.fileChangesWorkspace ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspace) return undefined;
    return chat.changes ??= FileChanges.create(workspace, chat.session.id, async () => {
      chat.session.fileChangesWorkspace = workspace;
      const changes = await chat.changes!;
      this.post({ type: 'fileChanges', sessionId: chat.session.id, files: await changes.list() });
    });
  }

  /** Keeps chat usable when saved originals cannot be read and reports the storage error once. */
  private async fileChangesState(chat: ChatRuntime): Promise<FileChange[]> {
    try {
      const changes = await this.changesFor(chat);
      const files = await changes?.list() ?? [];
      chat.changesError = undefined;
      return files;
    } catch (error) {
      const text = `Could not load chat file changes: ${errorText(error)}`;
      if (chat.changesError !== text) this.post({ type: 'notice', sessionId: chat.session.id, error: true, text });
      chat.changesError = text;
      return [];
    }
  }

  /** Opens a native diff using host-owned file identities and the chat's immutable original. */
  private async openFileDiff(chatId: string, id: unknown): Promise<void> {
    const chat = this.chats.get(chatId);
    if (!chat || typeof id !== 'string') return;
    const changes = await this.changesFor(chat);
    if (!changes) return;
    const target = await changes.target(id);
    const original = vscode.Uri.from({ scheme: 'aigent-original', path: `/${chatId}/${id}/${basename(target.path)}` });
    this.originalDocuments.set(original.toString(), async () => (await changes.original(id)).toString('utf8'));

    await vscode.commands.executeCommand('vscode.diff', original, vscode.Uri.file(target.path),
      `${target.name} (Chat original ↔ Current)`, { preview: true });
  }

  /**
   * Opens a read-only editor showing the recreated model request for one user message, including the
   * system prompt, workspace instructions, history, and tool definitions. Keeps the last 20 previews.
   */
  private async openRequestPreview(chatId: string, turnId: unknown): Promise<void> {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error('Chat is no longer open.');
    if (typeof turnId !== 'string') throw new Error('Select a message to preview.');
    const text = renderRequestPreview(chat.session, turnId, readSettings(),
      [BASH_DEFINITION, ...FILE_TOOL_DEFINITIONS]);

    // Register the snapshot under a unique URI and drop the oldest snapshots beyond the limit.
    const uri = vscode.Uri.from({ scheme: 'aigent-request', path: `/${chatId}/${turnId}/request.jsonc`,
      query: String(++this.requestPreviewCount) });
    this.requestPreviews.set(uri.toString(), text);
    for (const key of [...this.requestPreviews.keys()].slice(0, -20)) this.requestPreviews.delete(key);

    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true });
  }

  /** Serializes short user actions while agent runs continue independently. */
  private enqueue(action: () => Promise<void>): Promise<void> {
    if (this.closing) return Promise.resolve();
    const operation = this.actions.then(action);
    this.actions = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Lists chat history for the webview, newest first, with live activity for chats open in memory.
   * When other workspaces' chats are hidden, the selected chat, running chats, and chats whose
   * folder is unknown stay listed so no visible or active conversation disappears.
   */
  private summaries(): JsonRecord[] {
    const summaries = new Map<string, SessionSummary>(this.sessions.map(session => [session.id, session]));
    for (const { session } of this.chats.values()) {
      summaries.set(session.id, { id: session.id, title: session.title, createdAt: session.createdAt,
        updatedAt: session.updatedAt, forkedFrom: session.forkedFrom, workspace: sessionWorkspace(session) });
    }

    // Optionally keep only chats that belong to the current main workspace folder.
    const showOthers = vscode.workspace.getConfiguration('aigent').get<boolean>('showOtherWorkspaceChats', true);
    const current = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const listed = [...summaries.values()].filter(session => showOthers || !session.workspace
      || session.id === this.session?.id || !!this.chats.get(session.id)?.controller
      || (current !== undefined && sameWorkspace(session.workspace, current)));

    return listed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(session => {
      const chat = this.chats.get(session.id);
      return { ...session, running: !!chat?.controller,
        awaitingApproval: this.approvals.cards.some(card => card.chatId === session.id),
        unread: chat?.unread ?? false,
        stepStartedAt: chat?.controller ? chat.activity?.startedAt : undefined,
        activityText: chat?.controller ? chat.activity?.text : undefined };
    });
  }

  private publishActivity(): void {
    this.post({ type: 'chatActivity', sessions: this.summaries(), anyRunning: this.anyRunning() });
  }

  private anyRunning(): boolean { return [...this.chats.values()].some(chat => !!chat.controller); }

  /** Reuses a live chat in memory; loading its checkpoint would mark it interrupted. */
  private async selectChat(id: string): Promise<void> {
    let chat = this.chats.get(id);
    if (!chat) {
      const session = await this.store.load(id), bindProfile = session.modelProfileId === undefined;
      chat = this.remember(session);

      // Bind older chats once so later changes to the new-chat default cannot move their selection.
      if (bindProfile) await this.store.save(session);
    }
    this.session = chat.session; chat.unread = false;
    await this.context.workspaceState.update('activeSession', id);
    await this.sendState();
  }
  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    this.webviewReady = false;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'), vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    const nonce = randomBytes(24).toString('hex');
    const html = await readFile(join(this.context.extensionPath, 'media', 'index.html'), 'utf8');
    view.webview.html = html.replaceAll('{{nonce}}', nonce)
      .replaceAll('{{cspSource}}', view.webview.cspSource)
      .replaceAll('{{scriptUri}}', view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js')).toString())
      .replaceAll('{{styleUri}}', view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'styles.css')).toString());
    view.onDidDispose(() => { this.view = undefined; this.webviewReady = false; }, undefined, this.context.subscriptions);
    view.webview.onDidReceiveMessage((message: JsonRecord) => {
      void this.handle(message).catch(error => this.post(message.type === 'saveSettings'
        ? { type: 'settingsSaveFailed', revision: message.revision, text: errorText(error) }
        : { type: 'notice', sessionId: message.sessionId, error: true, text: errorText(error) }));
    }, undefined, this.context.subscriptions);
  }
  async open(): Promise<void> { await vscode.commands.executeCommand('aigent.chat.focus'); }
  async openSettings(): Promise<void> {
    this.settingsPending = true;
    await this.open();
    if (this.view && this.webviewReady) { this.post({ type: 'showSettings' }); this.settingsPending = false; }
  }
  private post(message: JsonRecord): void { void this.view?.webview.postMessage(message); }
  configurationChanged(event?: vscode.ConfigurationChangeEvent): void {
    // Updating the default mode or display preferences cannot revoke chats' grants, reviews, or shells.
    const preserving: string[] = ['permissionMode', ...DISPLAY_PREFERENCES];
    const onlyPreserving = event !== undefined && preserving.some(key => event.affectsConfiguration(`aigent.${key}`))
      && !Object.keys(DEFAULTS).some(key => !preserving.includes(key) && event.affectsConfiguration(`aigent.${key}`))
      && !event.affectsConfiguration('aigent.bash') && !event.affectsConfiguration('terminal.integrated');
    if (onlyPreserving) { void this.sendState(); return; }

    for (const chat of this.chats.values()) {
      chat.discoveryRequestId = undefined;
      chat.discoveryController?.abort();
    }
    this.terminals.resetAll();
    this.approvals.invalidate();
    void this.sendState();
  }
  /** Shows or resets the selected chat's owned shell; terminal identity remains host-owned. */
  async terminalAction(reset: boolean, chatId?: string): Promise<void> {
    await this.initialised;
    chatId ??= this.session!.id;
    if (!this.chats.has(chatId)) return;
    if (reset) {
      this.terminals.reset(chatId);
      this.approvals.revoke(chatId);
      this.post({ type: 'notice', sessionId: chatId, text: 'Bash terminal reset; shell state was lost. The next authorized call starts fresh.' });
    } else if (!this.terminals.show(chatId)) {
      this.post({ type: 'notice', sessionId: chatId, text: 'This chat has no terminal. The first authorized Bash call creates one.' });
    }
    await this.sendState();
  }
  async reviewGrants(chatId?: string): Promise<void> {
    await this.initialised;
    chatId ??= this.session!.id;
    const grants = this.approvals.listGrants(chatId);
    const items = grants.map(grant => `${grant.serverId}/${grant.toolName}: ${JSON.stringify(redactArguments(grant.arguments))}`);
    const choice = await vscode.window.showQuickPick(['Revoke all chat grants', ...items], {
      title: `Exact grants for this chat (${grants.length})`, placeHolder: 'Select Revoke all chat grants to remove temporary authorization.'
    });
    if (choice === 'Revoke all chat grants') this.approvals.revoke(chatId);
  }
  async sendState(): Promise<void> {
    await this.initialised;
    if (!this.session) return;
    const settings = readSettings();
    const authorization = readAuthorizationState();
    const chat = this.session && this.chats.get(this.session.id);
    if (!chat) return;
    const activeProfile = selectedProfile(settings, chat.session);
    const effective = settingsForChat(settings, chat.session);
    const profileKeys = Object.fromEntries(await Promise.all(settings.modelProfiles.map(async profile =>
      [profile.id, !!await this.context.secrets.get(profileSecretKey(profile))])));
    let reviewerKey: string | undefined;
    try { reviewerKey = await this.context.secrets.get(this.reviewerSecretKey(readReviewerSettings().endpointUrl)); }
    catch { /* Invalid reviewer routing must not prevent ordinary chat. */ }
    const fileChanges = await this.fileChangesState(chat);
    this.post({ type: 'state', session: publicSession(chat.session), sessions: this.summaries(),
      fileChanges,
      settings, activeProfileId: activeProfile.id, activeEffort: effective.reasoningEffort, profileKeys,
      version: this.context.extension.packageJSON.version, apiKeySet: profileKeys[activeProfile.id],
      reviewerApiKeySet: !!reviewerKey,
      running: !!chat.controller, anyRunning: this.anyRunning(), serverStatus: chat.serverStatus, trusted: vscode.workspace.isTrusted,
      toolCount: chat.registry?.definitions.length ?? (authorization.diagnostics ? 0
        : (readBashAvailability().source ? 1 : 0) + (authorization.builtins?.has('files') ? FILE_TOOL_DEFINITIONS.length : 0)),
      bashStatus: authorization.diagnostics ? 'Unavailable: invalid tool configuration.' : readBashAvailability().status,
      shellNotice: 'Bash shell state persists only while this chat remains open in this extension host. Reopened chats and forks start fresh.',
      approvalCards: this.approvals.cards.map(card => ({ ...card, redactedArguments: redactArguments(card.arguments) })),
      permissionMode: this.approvals.mode(chat.session.id, settings.permissionMode),
      permissionContext: authorization.workspace, permissionDiagnostics: authorization.diagnostics,
      permissionLayers: authorization.layers });
  }
  private async persist(chat: ChatRuntime): Promise<void> {
    chat.session.updatedAt = new Date().toISOString();
    try {
      await this.store.save(chat.session);
      chat.lastSaveError = undefined;
    } catch (error) {
      const text = `Could not save chat: ${errorText(error)}`;
      if (text !== chat.lastSaveError) this.post({ type: 'notice', sessionId: chat.session.id, error: true, text });
      chat.lastSaveError = text;
      throw error;
    }
  }
  private changed(chat: ChatRuntime, checkpoint = true): void {
    this.updateActivity(chat);
    if (checkpoint) void this.persist(chat).catch(() => undefined);
    if (chat.session.id !== this.session?.id) chat.unread = true;
    if (chat.timer) return;
    chat.timer = setTimeout(() => {
      chat.timer = undefined;
      const turn = chat.session.turns.at(-1);
      if (turn) {
        this.post({ type: 'turnUpdate', sessionId: chat.session.id,
          turn: { id: turn.id, parts: turn.parts, usage: turn.usage, lastUsage: turn.lastUsage, status: turn.status, activity: turn.activity },
          usage: sessionUsage(chat.session) });
      }
      this.publishActivity();
    }, 120);
  }
  /** Tracks the current response or tool stage so background chats expose a live preview and elapsed time. */
  private updateActivity(chat: ChatRuntime): void {
    const turn = chat.session.turns.at(-1);
    if (!turn) return;

    // Queued tools must not hide the tool that is currently executing or waiting for approval.
    const parts = [...turn.parts].reverse();
    const part = parts.find(part => part.kind === 'tool' && ['running', 'awaiting_approval'].includes(part.status))
      ?? parts.find(part => part.kind !== 'tool' || part.status !== 'queued') ?? parts[0];
    const key = `${turn.id}:${part?.id ?? 'waiting'}:${part?.kind === 'tool' ? part.status : ''}`;
    const text = part?.kind === 'tool' ? part.result || `${part.name}: ${part.arguments}`
      : part?.text || 'Waiting for model';

    // Keep the tail of streamed output visible without sending full tool results in every summary.
    chat.activity = { key, startedAt: chat.activity?.key === key ? chat.activity.startedAt : Date.now(),
      text: text.slice(-200).replace(/\s+/g, ' ').trim() };
  }
  private assertIdle(): void { if (this.anyRunning()) throw new Error('Stop all running chats before changing settings or credentials.'); }
  async newChat(): Promise<void> {
    await this.initialised;
    await this.enqueue(() => this.createChat());
  }
  /** Creates a chat with a snapshot of the main workspace folder's agent instructions. */
  private async createWorkspaceSession(): Promise<Session> {
    const session = createSession();
    session.modelProfileId = readSettings().defaultProfileId;
    session.workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    try {
      session.workspaceInstructions = await readWorkspaceInstructions(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
    } catch (error) {
      // Keep chat available while making unreadable project guidance visible to the user.
      void vscode.window.showWarningMessage(`Could not load workspace agents.md: ${errorText(error)}`);
    }

    return session;
  }
  private async createChat(): Promise<void> {
    const chat = this.remember(await this.createWorkspaceSession());
    await this.persist(chat);
    await this.selectChat(chat.session.id); await this.open();
    this.post({ type: 'draft', sessionId: chat.session.id, text: '', images: [] });
  }
  async setApiKey(reviewer = false): Promise<void> {
    await this.initialised;
    await this.enqueue(() => this.editApiKey(reviewer));
  }
  private async editApiKey(reviewer = false, profileId?: string): Promise<void> {
    this.assertIdle();
    const settings = readSettings();
    const profile = profileId === undefined ? selectedProfile(settings, this.session)
      : settings.modelProfiles.find(profile => profile.id === profileId);
    if (!profile) throw new Error('Model profile no longer exists.');
    const key = reviewer ? this.reviewerSecretKey(readReviewerSettings().endpointUrl) : profileSecretKey(profile);
    const value = await vscode.window.showInputBox({ title: reviewer ? 'Aigent reviewer API key' : `Aigent API key: ${profile.name}`, prompt: 'Saved securely for this endpoint. Leave blank to remove the key (for local endpoints).', password: true, ignoreFocusOut: true });
    if (value === undefined) return;
    this.assertIdle();
    if (value.trim()) await this.context.secrets.store(key, value.trim());
    else await this.context.secrets.delete(key);
    this.approvals.invalidate();
    await this.sendState();
    this.post({ type: 'notice', text: value.trim() ? 'API key saved securely.' : 'API key removed.' });
  }

  /** Discovers selectable built-ins and MCP tools under their normal authorization rules. */
  private async discoverTools(chat: ChatRuntime, requestId: string): Promise<void> {
    chat.discoveryRequestId = requestId;
    chat.discoveryController?.abort();
    await chat.discoveryRun;
    if (chat.discoveryRequestId !== requestId || this.closing || !this.chats.has(chat.session.id)) return;
    if (chat.controller) {
      this.post({ type: 'toolCatalog', sessionId: chat.session.id, requestId, catalog: [],
        statuses: { discovery: 'Wait for this turn to finish before discovering commands.' } });
      return;
    }

    const controller = chat.discoveryController = new AbortController();
    const statuses: Record<string, string> = {};

    chat.discoveryRun = (async () => {
      let catalog: ToolOption[] = [];
      let mcp: McpRegistry | undefined;
      let files: FileToolRegistry | undefined;
      try {
        const settings = readSettings();
        const authorizer = this.approvals.forTurn(chat.session.id, 'tool-picker', () => readSettings().permissionMode);
        mcp = new McpRegistry(settings.requestTimeoutSeconds * 1000,
          async name => this.context.secrets.get(`aigent.mcp.${name}`), vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
          authorizer, workspaceContext());

        const authorization = readAuthorizationState();
        if (authorization.diagnostics) throw new Error(authorization.diagnostics);
        const builtins = new BuiltinToolRegistry(this.terminals, chat.session.id, chat.session.title,
          settings.requestTimeoutSeconds * 1000, readBashAvailability, authorizer);
        files = vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.[0]
          ? new FileToolRegistry(vscode.workspace.workspaceFolders[0].uri.fsPath, authorizer, settings.requestTimeoutSeconds * 1000) : undefined;
        const registries = [builtins, ...(files ? [files] : [])];
        catalog = new CompositeToolRegistry(registries).catalog;

        // Discovery uses the same trust and startup acceptance checks as a model turn.
        if (vscode.workspace.isTrusted) {
          await mcp.connect(settings.mcpServers, controller.signal, (id, status) => {
            statuses[id] = status;
            this.post({ type: 'toolCatalogStatus', sessionId: chat.session.id, requestId, statuses });
          });
        } else statuses.workspace = 'Trust this workspace to enable tools.';
        catalog = new CompositeToolRegistry([...registries, mcp]).catalog;
      } catch (error) {
        statuses.discovery = controller.signal.aborted ? 'Tool discovery cancelled.' : errorText(error);
      } finally {
        await mcp?.close();
        await files?.close();
        if (chat.discoveryController === controller) chat.discoveryController = undefined;
        this.post({ type: 'toolCatalog', sessionId: chat.session.id, requestId, catalog, statuses });
      }
    })();
    await chat.discoveryRun;
  }

  private async handle(message: JsonRecord): Promise<void> {
    if (!message || typeof message.type !== 'string') return;
    await this.initialised;
    if (message.type === 'ready') {
      this.webviewReady = true;
      await this.sendState();
      if (this.settingsPending) { this.post({ type: 'showSettings' }); this.settingsPending = false; }
      return;
    }
    // Explicit identities keep delayed controls attached to their originating chat.
    const chatId = typeof message.sessionId === 'string' ? message.sessionId : this.session!.id;
    if (message.type === 'stop') {
      const chat = this.chats.get(chatId);
      if (chat) {
        chat.discoveryRequestId = undefined;
        chat.controller?.abort(); chat.discoveryController?.abort();
      }
      return;
    }
    if (message.type === 'discoverTools') {
      const chat = this.chats.get(chatId);
      if (chat && typeof message.requestId === 'string') await this.discoverTools(chat, message.requestId);
      return;
    }
    if (message.type === 'cancelToolDiscovery') {
      const chat = this.chats.get(chatId);
      if (chat) { chat.discoveryRequestId = undefined; chat.discoveryController?.abort(); }
      return;
    }
    if (message.type === 'turnTools') {
      const chat = this.chats.get(chatId);
      const turn = chat?.session.turns.at(-1);
      if (!chat?.controller || !turn || turn.id !== message.turnId || turn.status !== 'running') return;

      // Changing a live turn's selection also cancels excluded approval waits and tool executions.
      turn.enabledTools = validateToolSelection(message.enabledTools);
      chat.registry?.setSelection(turn.enabledTools);
      await this.persist(chat);
      await this.sendState();
      return;
    }
    if (message.type === 'showTerminal' || message.type === 'resetTerminal') {
      if (typeof message.sessionId !== 'string' || Object.keys(message).some(key => !['type', 'sessionId'].includes(key))) return;
      await this.terminalAction(message.type === 'resetTerminal', chatId);
      return;
    }
    // Control messages must stay available while generation is awaiting a human decision.
    if (message.type === 'approvalReply') {
      if (Object.keys(message).some(key => !['type', 'sessionId', 'id', 'decision'].includes(key))) return;
      this.approvals.reply(chatId, message.id, message.decision);
      return;
    }
    if (message.type === 'permissionMode') {
      if (message.mode === 'normal' || message.mode === 'auto' || message.mode === 'always') {
        if (!this.chats.has(chatId)) return;
        const mode = message.mode;
        this.approvals.setMode(chatId, mode);

        // Remember reviewer-backed or manual approval without persisting blanket approval.
        if (mode !== 'always') await this.enqueue(() => savePermissionMode(mode));
        await this.sendState();
      }
      return;
    }
    if (message.type === 'revokePermissions') { await this.reviewGrants(chatId); return; }
    if (message.type === 'openFile') {
      await openFileReference({ path: message.path, line: message.line, column: message.column });
      return;
    }
    // The composer asks for the active editor's path and selection when its add menu opens.
    if (message.type === 'activeFileRequest') {
      if (typeof message.requestId !== 'string') return;
      this.post({ type: 'activeFile', requestId: message.requestId, ...activeFileReference() });
      return;
    }
    if (message.type === 'openFileDiff') {
      if (Object.keys(message).some(key => !['type', 'sessionId', 'id'].includes(key))) return;
      await this.openFileDiff(chatId, message.id);
      return;
    }
    if (message.type === 'viewRequest') {
      if (Object.keys(message).some(key => !['type', 'sessionId', 'turnId'].includes(key))) return;
      await this.openRequestPreview(chatId, message.turnId);
      return;
    }
    if (message.type === 'openLink') {
      const url = safeLinkUrl(message.url);
      if (!url) throw new Error('Only HTTP, HTTPS, and email links can be opened.');
      await vscode.env.openExternal(vscode.Uri.parse(url));
      return;
    }
    // Display preferences only affect rendering, so they save even while chats are running.
    if (message.type === 'displayPreferences') {
      await this.enqueue(() => saveDisplayPreferences(message.preferences));
      await this.sendState();
      return;
    }
    if (message.type === 'saveSettings') {
      await this.enqueue(async () => {
        this.assertIdle(); await saveSettings(message.settings);
        await this.approvals.acceptConfigurations(validateServers(readSettings().mcpServers));
        this.approvals.invalidate(); await this.sendState();
        this.post({ type: 'settingsSaved', revision: message.revision });
      });
      return;
    }
    await this.enqueue(async () => {
      switch (message.type) {
        case 'modelSelection': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          if (chat.controller) throw new Error('Stop this chat’s generation before changing its model or effort.');
          const settings = readSettings();
          const profile = settings.modelProfiles.find(profile => profile.id === message.profileId);
          if (!profile) throw new Error('Select an existing model profile.');
          const effort = message.effort;
          if (effort !== undefined && effort !== 'off' && !profile.supportedReasoningEfforts.includes(effort)) throw new Error('Select an effort supported by this model profile.');

          // Persist the choice without changing other chats or their running turns.
          chat.session.modelProfileId = profile.id;
          if (effort !== undefined) chat.session.reasoningEfforts = { ...chat.session.reasoningEfforts, [profile.id]: effort };
          await this.persist(chat);
          await this.sendState();
          break;
        }
        case 'send': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          if (chat.controller) throw new Error('Stop this chat’s current generation before sending another message.');
          chat.discoveryRequestId = undefined;
          chat.discoveryController?.abort();
          await chat.discoveryRun;
          const session = chat.session;
          const text = typeof message.text === 'string' ? message.text : '';
          if (text.length > 1000000) throw new Error('Message is too long.');
          const images = validateImages(message.images ?? []);
          const enabledTools = validateToolSelection(message.enabledTools);
          if (!text.trim() && !images.length) return;
          const configuration = validateSettings(readSettings(), false);
          const profile = selectedProfile(configuration, session);
          const settings = settingsForChat(configuration, session);
          const apiKey = await this.context.secrets.get(profileSecretKey(profile)) ?? '';
          if (!apiKey && new URL(settings.endpointUrl).hostname === 'api.openai.com') throw new Error('Set your OpenAI API key in Settings first.');
          const turn = newTurn(text, images);
          turn.modelConfig = turnModelConfig(profile, settings.reasoningEffort);
          turn.enabledTools = enabledTools;
          session.turns.push(turn);
          if (session.turns.length === 1) session.title = text.trim().replace(/\s+/g, ' ').slice(0, 80) || images[0]!.name;
          try { await this.persist(chat); } catch (error) { session.turns.pop(); throw error; }
          const controller = chat.controller = new AbortController();
          this.updateActivity(chat);
          chat.serverStatus = {};
          const authorizer = this.approvals.forTurn(session.id, turn.id, () => readSettings().permissionMode, async (request, signal, onProgress) => {
            const reviewer = readReviewerSettings();
            const defaultProfile = selectedProfile(readSettings());
            const defaultKey = await this.context.secrets.get(profileSecretKey(defaultProfile)) ?? '';
            const key = reviewerApiKey(reviewer, defaultProfile.endpointUrl, defaultKey,
              await this.context.secrets.get(this.reviewerSecretKey(reviewer.endpointUrl)));
            return reviewTool(reviewer, key, {
              userRequests: session.turns.map(item => ({ text: item.text, imageCount: item.images.length })),
              workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '(no workspace folder)'
            }, request, signal, fetch, onProgress);
          }, () => readSettings().reviewerPromptRisk);
          const mcp = new McpRegistry(settings.requestTimeoutSeconds * 1000,
            async name => this.context.secrets.get(`aigent.mcp.${name}`), vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            authorizer, workspaceContext());
          const builtins = new BuiltinToolRegistry(this.terminals, session.id, session.title,
            settings.requestTimeoutSeconds * 1000, () => readAuthorizationState().diagnostics
              ? { status: 'Unavailable: invalid tool configuration.' } : readBashAvailability(), authorizer);
          const files = !readAuthorizationState().diagnostics && vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.[0]
            ? new FileToolRegistry(vscode.workspace.workspaceFolders[0].uri.fsPath, authorizer, settings.requestTimeoutSeconds * 1000,
              { beforeReplace: async (target, original) => {
                const changes = await this.changesFor(chat);
                if (!changes) throw new Error('Open a workspace folder to track file changes.');
                await changes.beforeReplace(target, original);
              }, afterReplace: async target => { await (await this.changesFor(chat))?.afterReplace(target); } }) : undefined;
          const toolRegistries = () => [builtins, ...(files ? [files] : []), mcp];
          chat.registry = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
          turn.availableTools = chat.registry.catalog;
          await this.sendState();
          this.post({ type: 'draft', sessionId: session.id, text: '', images: [] });
          chat.run = (async () => {
            try {
              if (readAuthorizationState().diagnostics) {
                chat.serverStatus.permissions = `Tools disabled: ${readAuthorizationState().diagnostics}`;
              } else if (vscode.workspace.isTrusted && (turn.enabledTools === undefined
                || turn.enabledTools.some(name => !['bash', ...FILE_TOOL_DEFINITIONS.map(tool => tool.name)].includes(name)))) {
                await mcp.connect(settings.mcpServers, controller.signal, (id, status) => {
                  chat.serverStatus[id] = status;
                  const selected = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
                  this.post({ type: 'serverStatus', sessionId: session.id, serverStatus: chat.serverStatus, toolCount: selected.definitions.length });
                });
              } else if (!vscode.workspace.isTrusted && Object.values(settings.mcpServers).some(server => server.enabled !== false)) {
                chat.serverStatus.workspace = 'Trust this workspace to enable tools.';
              }
              const registry = chat.registry = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
              turn.availableTools = registry.catalog;
              await this.sendState();
              await runAgent(session, turn, new ApiClient(settings, apiKey), registry,
                settings.maxIterations, controller.signal, checkpoint => this.changed(chat, checkpoint), settings.maxToolResultChars);
            } catch (error) {
              turn.assistantCreatedAt ??= new Date().toISOString();
              turn.status = controller.signal.aborted ? 'stopped' : 'error';
              turn.parts.push({ id: turn.id + '-error', kind: 'error', text: controller.signal.aborted ? 'Generation stopped.' : errorText(error) });
            } finally {
              if (chat.timer) { clearTimeout(chat.timer); chat.timer = undefined; }
              try { await Promise.all([mcp.close(), files?.close()]); }
              finally {
                await this.persist(chat).catch(() => undefined);
                chat.controller = undefined; chat.registry = undefined;
                if (this.session?.id !== session.id) chat.unread = true;
                this.publishActivity();
                if (this.session?.id === session.id) await this.sendState();
              }
            }
          })();
          void chat.run.catch(error => this.post({ type: 'notice', sessionId: session.id, error: true, text: errorText(error) }));
          return;
        }
        case 'newChat': await this.createChat(); break;
        case 'closeChat': {
          const chat = this.chats.get(chatId);
          if (!chat) break;
          chat.controller?.abort();
          chat.discoveryRequestId = undefined;
          chat.discoveryController?.abort();
          this.terminals.reset(chatId);
          this.approvals.closeChat(chatId);
          await chat.run;
          await chat.discoveryRun;
          await this.persist(chat);
          this.chats.delete(chatId);
          if (this.session?.id === chatId) await this.createChat();
          else await this.sendState();
          break;
        }
        case 'openSession':
          await this.selectChat(message.id); break;
        case 'fork': {
          const source = this.chats.get(chatId);
          if (!source || source.controller) throw new Error('Wait for this chat to finish before forking it.');
          const { session, draft } = forkSession(source.session, message.turnId);
          const chat = this.remember(session);
          await this.persist(chat); await this.selectChat(session.id);
          this.post({ type: 'draft', sessionId: session.id, ...draft }); break;
        }
        case 'renameSession': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          const title = await vscode.window.showInputBox({ title: 'Rename chat', value: chat.session.title, ignoreFocusOut: true });
          if (title?.trim()) { chat.session.title = title.trim().slice(0, 120); await this.persist(chat); await this.sendState(); }
          break;
        }
        case 'deleteSession': {
          const selected = this.summaries().find(session => session.id === message.id);
          if (!selected) throw new Error('Chat not found.');
          if (this.chats.get(selected.id)?.controller) throw new Error('Stop this chat before deleting it.');
          const confirmation = await vscode.window.showWarningMessage(`Delete “${selected.title}”?`, { modal: true }, 'Delete');
          if (confirmation !== 'Delete') break;
          await this.store.delete(selected.id);
          this.approvals.closeChat(selected.id);
          this.terminals.reset(selected.id);
          this.chats.delete(selected.id);
          this.sessions = this.sessions.filter(session => session.id !== selected.id);
          this.post({ type: 'chatDeleted', sessionId: selected.id });
          if (this.session!.id === selected.id) await this.createChat();
          else await this.sendState();
          break;
        }
        case 'setApiKey':
          if (message.profileId !== undefined && typeof message.profileId !== 'string') throw new Error('Invalid model profile.');
          await this.editApiKey(false, message.profileId); break;
        case 'setReviewerApiKey': await this.editApiKey(true); break;
        case 'setMcpSecret': {
          this.assertIdle();
          const name = await vscode.window.showInputBox({ title: 'MCP secret name', prompt: 'Use this name as ${secret:NAME} in MCP env or headers.',
            validateInput: value => /^[A-Za-z0-9_.-]+$/.test(value) ? undefined : 'Use letters, numbers, dots, underscores, or hyphens.' });
          if (!name) break;
          const value = await vscode.window.showInputBox({ title: `MCP secret: ${name}`, password: true, ignoreFocusOut: true, prompt: 'Leave blank to remove this secret.' });
          if (value === undefined) break;
          if (value) await this.context.secrets.store(`aigent.mcp.${name}`, value);
          else await this.context.secrets.delete(`aigent.mcp.${name}`);
          this.approvals.invalidate();
          this.post({ type: 'notice', text: `MCP secret “${name}” ${value ? 'saved' : 'removed'}.` }); break;
        }
      }
    });
  }
  async shutdown(): Promise<void> {
    this.closing = true;
    for (const chat of this.chats.values()) { chat.controller?.abort(); chat.discoveryController?.abort(); }
    await this.actions;
    // An action already in flight may have started another run before it completed.
    for (const chat of this.chats.values()) { chat.controller?.abort(); chat.discoveryController?.abort(); }
    this.approvals.dispose();
    this.terminals.dispose();
    await Promise.allSettled([...this.chats.values()].flatMap(chat => [chat.run, chat.discoveryRun]));
    for (const chat of this.chats.values()) if (chat.timer) clearTimeout(chat.timer);
  }
  dispose(): void {
    this.closing = true;
    for (const chat of this.chats.values()) {
      chat.controller?.abort();
      chat.discoveryController?.abort();
      if (chat.timer) clearTimeout(chat.timer);
    }
    this.approvals.dispose();
    this.terminals.dispose();
  }
}
function publicSession(session: Session): JsonRecord {
  return { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt,
    modelProfileId: session.modelProfileId, reasoningEfforts: session.reasoningEfforts,
    forkedFrom: session.forkedFrom, workspaceInstructions: session.workspaceInstructions, usage: sessionUsage(session),
    turns: session.turns.map(({ context, ...turn }) => turn) };
}
