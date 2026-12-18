import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sse, outputMessage, settings } from './helpers';
import { toolAlias } from '../src/mcp';
import { profileSecretKey } from '../src/profiles';
import { createSession, SessionStore } from '../src/store';

test('Extension coordinates settings, persisted chats, forks, concurrent streams, and independent MCP approvals', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-extension-'));
  const messages: any[] = [], commands = new Map<string, (...args: any[]) => any>(), secrets = new Map<string, string>(), globalState = new Map<string, any>(), workspaceState = new Map<string, any>();
  const config: Record<string, any> = { ...settings, reasoningEffort: 'off' };
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes.configuration.properties;
  delete config.maxToolResultChars; // Existing installations receive the new default.
  const openedLinks: string[] = [], diffCalls: any[][] = [];
  let originalProvider: any;
  let registered: any, receive: ((message: any) => void) | undefined;
  let configurationListener: ((event: any) => void) | undefined;
  const permissionWrites: Array<{ value: unknown; target: number }> = [];
  let trusted = false, requests = 0, toolScenario = false, toolRound = 0, fileScenario = false;
  let invalidPolicy = false;
  let reviewerCalls = 0, reviewerRisk = 'low';
  let holdResponses = false, parallelTools = false;
  const held: Array<{ body: any; signal: AbortSignal; emit(text: string): void; finish(text: string): void }> = [];
  const reviewInputs: any[] = [];
  const modelTools: string[][] = [];
  const modelInputs: any[][] = [];
  const disposable = () => ({ dispose() {} });
  const uri = (path: string) => ({ fsPath: path, toString: () => `file://${path}` });
  const vscode: any = {
    Uri: { joinPath: (base: any, ...segments: string[]) => uri(join(base.fsPath, ...segments)), parse: uri,
      file: uri, from: (value: any) => ({ ...value, toString: () => `${value.scheme}:${value.path}` }) },
    env: { openExternal: async (value: any) => { openedLinks.push(value.fsPath); return true; } },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
      get isTrusted() { return trusted; }, workspaceFolders: [{ uri: uri(directory) }],
      registerTextDocumentContentProvider: (scheme: string, provider: any) => { if (scheme === 'aigent-original') originalProvider = provider; return disposable(); },
      getConfiguration: () => ({ get: (key: string, fallback: any) => config[key] ?? fallback,
        inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default,
          ...(key === 'permission' && invalidPolicy ? { globalValue: 'invalid' } : {}),
          ...(['permissionMode', 'modelProfiles', 'defaultProfileId', 'endpointUrl', 'model', 'apiMode'].includes(key) || key.startsWith('reviewer') ? { globalValue: config[key] } : {}) }),
        update: async (key: string, value: any, target: number) => {
          const previous = config[key];
          config[key] = value;
          if (key === 'permissionMode') {
            permissionWrites.push({ value, target });
            if (previous !== value) {
              configurationListener?.({ affectsConfiguration: (section: string) => ['aigent', 'aigent.permissionMode'].includes(section) });
            }
          }
        } }),
      onDidChangeConfiguration: (listener: any) => { configurationListener = listener; return disposable(); },
      onDidGrantWorkspaceTrust: disposable, onDidChangeWorkspaceFolders: disposable
    },
    window: {
      registerWebviewViewProvider: (_id: string, value: any) => { registered = value; return disposable(); },
      showInputBox: async (options: any) => { assert.equal(options.password, true); return 'private-test-key'; },
      showWarningMessage: async () => 'Delete',
      showInformationMessage: async () => undefined
    },
    commands: { registerCommand: (name: string, callback: any) => { commands.set(name, callback); return disposable(); },
      executeCommand: async (...args: any[]) => { if (args[0] === 'vscode.diff') diffCalls.push(args); } }
  };
  const nativeRequire = createRequire(resolve('dist/extension.js'));
  const module = { exports: {} as any };
  const code = buildSync({ entryPoints: ['src/extension.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], write: false }).outputFiles[0]!.text;
  const context: any = {
    extension: { packageJSON: { version: '1.2.3-test' } },
    extensionUri: uri(process.cwd()), extensionPath: process.cwd(), globalStorageUri: uri(directory), subscriptions: [],
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } },
    workspaceState: { get: (key: string) => workspaceState.get(key), update: async (key: string, value: any) => { workspaceState.set(key, value); } },
    globalState: { get: (key: string) => globalState.get(key), update: async (key: string, value: any) => { globalState.set(key, value); } }
  };
  new Function('require', 'module', 'exports', 'fetch', code)(
    (name: string) => name === 'vscode' ? vscode : nativeRequire(name), module, module.exports,
    async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, 'Bearer private-test-key');
      if (body.text?.format?.name === 'tool_assessment') {
        reviewerCalls++;
        assert.equal(body.model, config.reviewerModel || settings.model);
        assert.equal(body.text.format.strict, true);
        const input = JSON.parse(body.input);
        reviewInputs.push(input);
        assert.equal(input.tool.server, 'fixture'); assert.equal(input.tool.name, 'echo');
        assert.deepEqual(input.tool.arguments, { value: 'host approved' });
        assert.ok(input.tool.inputSchema); assert.equal(typeof input.tool.description, 'string');
        assert.match(input.userRequests.at(-1).text, /reviewer/);
        return Response.json({ status: 'completed', output: [outputMessage(JSON.stringify({
          risk: reviewerRisk, explanation: 'The tool performs the requested operation.'
        }))] });
      }
      requests++;
      modelInputs.push(body.input);
      modelTools.push((body.tools ?? []).map((tool: any) => tool.name));
      if (fileScenario) {
        const output = toolRound++ === 0
          ? [{ type: 'function_call', call_id: 'file-call', name: 'write', arguments: '{"path":"builtin.txt","content":"built-in write"}' }]
          : [outputMessage('File saved')];
        return sse([{ type: 'response.completed', response: { status: 'completed', output } }]);
      }
      if (holdResponses) {
        const signal: AbortSignal = init.signal;
        let stream!: ReadableStreamDefaultController<Uint8Array>;
        const emit = (event: any) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        const abort = () => stream.error(new DOMException('Stopped', 'AbortError'));
        const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
          { headers: { 'content-type': 'text/event-stream' } });
        signal.addEventListener('abort', abort, { once: true });
        held.push({ body, signal,
          emit: text => emit({ type: 'response.output_text.delta', output_index: 0, delta: text }),
          finish: text => {
            emit({ type: 'response.completed', response: { status: 'completed', output: [outputMessage(text)],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
            signal.removeEventListener('abort', abort); stream.close();
          }
        });
        if (signal.aborted) abort();
        return response;
      }
      if (toolScenario) {
        const needsTool = parallelTools ? !body.input.some((item: any) => item.type === 'function_call_output') : toolRound++ === 0;
        const output = needsTool
          ? [{ type: 'function_call', call_id: 'host-call', name: toolAlias('fixture', 'echo'), arguments: '{"value":"host approved"}' }]
          : [outputMessage('Authorized tool completed')];
        return sse([{ type: 'response.completed', response: { status: 'completed', output } }]);
      }
      assert.equal(body.tools, undefined);
      return sse([{ type: 'response.completed', response: { status: 'completed', output: [outputMessage(`Answer ${requests}`)], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]);
    }
  );
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 1000; attempt++) { if (predicate()) return; await new Promise(resolveWait => setTimeout(resolveWait, 5)); }
    assert.fail(`Extension did not reach expected state. Notices: ${JSON.stringify(messages.filter(message => message.type === 'notice'))}`);
  };
  const latestState = () => messages.filter(message => message.type === 'state').at(-1);
  try {
    await writeFile(join(directory, 'agents.md'), 'Use SVN for this project.');

    // A chat left active by another workspace must not leak that workspace's instructions into this one.
    const otherWorkspaceChat = createSession();
    otherWorkspaceChat.workspaceInstructions = { path: '/other/AGENTS.md', text: 'Other workspace rules.' };
    await new SessionStore(join(directory, 'sessions')).save(otherWorkspaceChat);
    globalState.set('activeSession', otherWorkspaceChat.id);

    module.exports.activate(context); assert.ok(registered); assert.ok(commands.has('aigent.settings'));
    const webview: any = { options: {}, cspSource: 'https://webview.test', asWebviewUri: (value: any) => value,
      postMessage: async (message: any) => { messages.push(structuredClone(message)); return true; },
      onDidReceiveMessage: (callback: any) => { receive = callback; return disposable(); } };
    await registered.resolveWebviewView({ webview, onDidDispose: disposable });
    await commands.get('aigent.settings')!(); assert.ok(!messages.some(message => message.type === 'showSettings'));
    receive!({ type: 'ready' }); await waitFor(() => messages.some(message => message.type === 'showSettings'));
    assert.equal(latestState().version, '1.2.3-test');
    assert.equal(latestState().session.workspaceInstructions.text, 'Use SVN for this project.');
    assert.equal(latestState().session.turns.length, 0);
    assert.equal(latestState().toolCount, 0);

    // Chats from other workspaces are listed by default and hidden when the setting is off.
    const currentChat = latestState().session.id;
    const listedIds = () => latestState().sessions.map((session: any) => session.id);
    assert.equal(JSON.parse(await readFile(join(directory, 'sessions', `${currentChat}.json`), 'utf8')).workspace, directory);
    assert.deepEqual(new Set(listedIds()), new Set([currentChat, otherWorkspaceChat.id]));
    const resetsBefore = messages.length;
    config.showOtherWorkspaceChats = false;
    configurationListener!({ affectsConfiguration: (section: string) => ['aigent', 'aigent.showOtherWorkspaceChats'].includes(section) });
    await waitFor(() => messages.length > resetsBefore && !listedIds().includes(otherWorkspaceChat.id));
    assert.deepEqual(listedIds(), [currentChat]);
    delete config.showOtherWorkspaceChats;
    configurationListener!({ affectsConfiguration: (section: string) => ['aigent', 'aigent.showOtherWorkspaceChats'].includes(section) });
    await waitFor(() => listedIds().includes(otherWorkspaceChat.id));
    assert.equal(requests, 0);
    assert.equal(latestState().settings.maxToolResultChars, 20000);
    const mcpServers = { time: { command: 'uvx', args: ['mcp-server-time'], enabled: false } };
    receive!({ type: 'saveSettings', revision: 1, settings: { ...settings, mcpServers } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.deepEqual(config.mcpServers, mcpServers);
    assert.deepEqual(latestState().settings.mcpServers, mcpServers);
    assert.equal(messages.at(-1).revision, 1);
    // Rapid edits and the extra close save must finish in order without being dropped.
    for (const [revision, maxToolResultChars] of [[2, 111], [3, 222], [4, 20000]]) {
      receive!({ type: 'saveSettings', revision, settings: { ...settings, mcpServers, maxToolResultChars } });
    }
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved' && messages.at(-1).revision === 4);
    assert.deepEqual(messages.filter(message => message.type === 'settingsSaved').map(message => message.revision), [1, 2, 3, 4]);
    assert.deepEqual(messages.filter(message => message.type === 'state').slice(-3).map(message => message.settings.maxToolResultChars), [111, 222, 20000]);
    assert.equal(config.maxToolResultChars, 20000);
    for (const maxToolResultChars of [-1, 1.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) {
      receive!({ type: 'saveSettings', settings: { ...settings, maxToolResultChars } });
      await waitFor(() => messages.at(-1)?.type === 'settingsSaveFailed' && messages.at(-1).text.includes('Tool result limit'));
      assert.equal(config.maxToolResultChars, 20000);
    }
    receive!({ type: 'saveSettings', settings: { ...settings, maxToolResultChars: 0, mcpServers } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.equal(config.maxToolResultChars, 0);
    const savedCount = messages.filter(message => message.type === 'settingsSaved').length;
    receive!({ type: 'saveSettings', settings: { ...settings, mcpServers: { time: { command: 'uvx', args: 'invalid' } } } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaveFailed' && messages.at(-1).text.includes('Invalid args'));
    assert.deepEqual(config.mcpServers, mcpServers);
    assert.equal(messages.filter(message => message.type === 'settingsSaved').length, savedCount);
    assert.ok(!webview.html.includes('{{nonce}}')); assert.ok(webview.html.includes('Content-Security-Policy'));
    assert.ok(webview.html.includes('dist/webview.js') || webview.html.includes('dist\\webview.js'));
    receive!({ type: 'openLink', url: 'https://example.com/markdown' }); await waitFor(() => openedLinks.length === 1);
    assert.equal(openedLinks[0], 'https://example.com/markdown');
    receive!({ type: 'openLink', url: 'command:workbench.action.files.openFile' });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('Only HTTP')));
    assert.equal(openedLinks.length, 1);
    receive!({ type: 'openFile', path: 'command:workbench.action.files.openFile' });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('Invalid file path')));
    assert.equal(openedLinks.length, 1);
    await commands.get('aigent.setApiKey')!(); assert.equal(secrets.get(profileSecretKey(config.modelProfiles[0])), 'private-test-key');
    assert.ok(!JSON.stringify(messages).includes('private-test-key'));
    receive!({ type: 'send', text: '  indented prompt', images: [] });
    await waitFor(() => latestState()?.session.turns[0]?.status === 'complete');
    const original = latestState().session;
    assert.equal(modelInputs[0]![0].role, 'user');
    assert.match(modelInputs[0]![0].content[0].text, /Use SVN for this project\./);
    assert.equal(modelInputs[0]![1].content[0].text, '  indented prompt');
    assert.equal(original.turns[0].text, '  indented prompt'); assert.equal(original.usage.total, 15); assert.equal(requests, 1);
    receive!({ type: 'send', text: 'second prompt', images: [] });
    await waitFor(() => latestState()?.session.turns[1]?.status === 'complete');
    const selected = latestState().session.turns[1];
    await writeFile(join(directory, 'agents.md'), 'Updated project guidance.');
    receive!({ type: 'fork', turnId: selected.id });
    await waitFor(() => latestState()?.session.id !== original.id && messages.at(-1)?.type === 'draft');
    assert.equal(latestState().session.turns.length, 1); assert.equal(messages.at(-1).text, 'second prompt'); assert.equal(requests, 2);
    assert.equal(latestState().session.workspaceInstructions.text, 'Use SVN for this project.');

    // The other workspace's chat, the original chat, and its fork are all stored.
    assert.equal((await readdir(join(directory, 'sessions'))).filter(file => file.endsWith('.json')).length, 3);
    config.mcpServers = [{ id: 'untrusted', transport: 'stdio', command: 'invalid-command-should-never-run' }];
    receive!({ type: 'send', text: 'No tools without trust', images: [] });
    await waitFor(() => latestState()?.session.turns[1]?.status === 'complete');
    assert.match(latestState().serverStatus.workspace, /Trust/); assert.equal(requests, 3);
    assert.deepEqual(latestState().settings.mcpServers, { untrusted: { command: 'invalid-command-should-never-run' } });
    receive!({ type: 'saveSettings', settings: latestState().settings });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.deepEqual(config.mcpServers, { untrusted: { command: 'invalid-command-should-never-run' } });
    trusted = true;

    // File-only turns run without accepting or launching the configured MCP server.
    fileScenario = true;
    receive!({ type: 'send', text: 'Write builtin.txt', images: [], enabledTools: ['write'] });
    await waitFor(() => registered.approvals.cards[0]?.toolName === 'write');
    const fileCard = registered.approvals.cards[0];
    assert.equal(fileCard.source.id, 'files');
    receive!({ type: 'approvalReply', id: fileCard.id, decision: 'once' });
    await waitFor(() => latestState().session.turns.at(-1)?.status === 'complete');
    assert.equal(await readFile(join(directory, 'builtin.txt'), 'utf8'), 'built-in write');
    assert.deepEqual(modelTools.at(-1), ['write']);
    assert.deepEqual(latestState().serverStatus, {});
    assert.equal(latestState().toolCount, 6);
    const fileChange = latestState().fileChanges[0];
    assert.deepEqual({ path: fileChange.path, added: fileChange.added, removed: fileChange.removed },
      { path: 'builtin.txt', added: 1, removed: 0 });
    assert.ok(messages.some(message => message.type === 'fileChanges' && message.files[0]?.id === fileChange.id));
    receive!({ type: 'openFileDiff', sessionId: latestState().session.id, id: fileChange.id });
    await waitFor(() => diffCalls.length === 1);
    assert.equal(diffCalls[0]![1].scheme, 'aigent-original');
    assert.equal(diffCalls[0]![2].fsPath, join(directory, 'builtin.txt'));
    assert.equal(await originalProvider.provideTextDocumentContent(diffCalls[0]![1]), '');

    // Ignore forged paths and unknown identities; only recorded targets can reach vscode.diff.
    receive!({ type: 'openFileDiff', sessionId: latestState().session.id, id: fileChange.id, path: '../secret' });
    receive!({ type: 'openFileDiff', sessionId: latestState().session.id, id: '../../secret' });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(diffCalls.length, 1);

    const changedChat = latestState().session.id;
    await commands.get('aigent.newChat')!();
    assert.deepEqual(latestState().fileChanges, []);
    receive!({ type: 'closeChat', sessionId: changedChat });
    await waitFor(() => !registered.chats.has(changedChat));
    receive!({ type: 'openSession', id: changedChat });
    await waitFor(() => latestState().session.id === changedChat);
    assert.deepEqual(latestState().fileChanges, [fileChange]);
    fileScenario = false; toolRound = 0;

    // An empty workspace or invalid policy must not leave file tools in the advertised catalog.
    const folders = vscode.workspace.workspaceFolders;
    vscode.workspace.workspaceFolders = [];
    await registered.sendState();
    assert.equal(latestState().toolCount, 0);
    vscode.workspace.workspaceFolders = folders;
    invalidPolicy = true;
    receive!({ type: 'send', text: 'Chat with tools disabled', images: [] });
    await waitFor(() => latestState().session.turns.at(-1)?.text === 'Chat with tools disabled'
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.deepEqual(modelTools.at(-1), []);
    assert.equal(latestState().toolCount, 0);
    invalidPolicy = false;

    // Exercise the real host control path while its asynchronous generation is waiting.
    const callLog = join(directory, 'mcp-calls.jsonl');
    config.mcpServers = { fixture: { command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs')],
      env: { TEST_MCP_CALL_LOG: callLog } } };
    toolScenario = true;
    const pendingCard = () => messages.filter(message => message.type === 'approvals').at(-1)?.cards[0];
    receive!({ type: 'send', text: 'Approve one tool', images: [] });
    await waitFor(() => pendingCard()?.kind === 'server');
    assert.equal(latestState().running, true);
    const startupId = pendingCard().id;
    receive!({ type: 'approvalReply', id: startupId, decision: 'once', arguments: {} });
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
    assert.equal(pendingCard()?.id, startupId); // Extra payload fields cannot replace the request.
    receive!({ type: 'approvalReply', id: startupId, decision: 'once' });
    await waitFor(() => pendingCard()?.kind === 'tool');
    receive!({ type: 'approvalReply', id: pendingCard().id, decision: 'once' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const approvedPart = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(approvedPart.permission.method, 'once'); assert.equal(approvedPart.result, 'host approved');
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // Discovery reuses server acceptance, exposes original command names, and executes no commands.
    const chatId = latestState().session.id;
    receive!({ type: 'discoverTools', sessionId: chatId, requestId: 'picker-request' });
    await waitFor(() => messages.some(message => message.type === 'toolCatalog' && message.requestId === 'picker-request'));
    const catalog = messages.find(message => message.type === 'toolCatalog' && message.requestId === 'picker-request').catalog;
    assert.deepEqual(catalog.filter((tool: any) => tool.group === 'Built-in tools').map((tool: any) => tool.label),
      ['read', 'edit', 'write', 'grep', 'find', 'ls']);
    assert.deepEqual(catalog.filter((tool: any) => tool.group === 'MCP / fixture').map((tool: any) => tool.label), ['echo', 'secret-check']);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // Invalid discovery settings produce a completed catalog response and do not poison later sends.
    const validServers = config.mcpServers;
    config.mcpServers = [{ id: 'invalid', command: null }];
    receive!({ type: 'discoverTools', sessionId: chatId, requestId: 'invalid-picker' });
    await waitFor(() => messages.some(message => message.type === 'toolCatalog' && message.requestId === 'invalid-picker'));
    assert.ok(messages.find(message => message.type === 'toolCatalog' && message.requestId === 'invalid-picker').statuses.discovery);
    config.mcpServers = validServers;

    // A live selection change cancels the real approval and a stale approval cannot dispatch it.
    toolRound = 0;
    receive!({ type: 'send', sessionId: chatId, text: 'Choose only echo', images: [], enabledTools: [toolAlias('fixture', 'echo')] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    const disabledCard = pendingCard(), activeTurn = latestState().session.turns.at(-1);
    assert.deepEqual(modelTools.at(-1), [toolAlias('fixture', 'echo')]);
    receive!({ type: 'turnTools', sessionId: 'other-chat', turnId: activeTurn.id, enabledTools: [] });
    receive!({ type: 'turnTools', sessionId: chatId, turnId: 'other-turn', enabledTools: [] });
    assert.equal(pendingCard().id, disabledCard.id);
    receive!({ type: 'turnTools', sessionId: chatId, turnId: activeTurn.id, enabledTools: [] });
    await waitFor(() => !latestState().running && latestState().session.turns.at(-1)?.status === 'complete');
    receive!({ type: 'approvalReply', sessionId: chatId, id: disabledCard.id, decision: 'once' });
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'cancelled');
    assert.deepEqual(latestState().session.turns.at(-1).enabledTools, []);
    assert.deepEqual(modelTools.at(-1), []);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // All-off turns skip MCP startup and reject even a provider that invents a disabled call.
    toolRound = 0;
    receive!({ type: 'send', sessionId: chatId, text: 'No tools', images: [], enabledTools: [] });
    await waitFor(() => latestState().session.turns.at(-1)?.text === 'No tools'
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.deepEqual(modelTools.at(-1), []);
    assert.deepEqual(latestState().serverStatus, {});
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'denied');
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    toolRound = 0;
    receive!({ type: 'send', text: 'Stop while awaiting approval', images: [] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    const cancelledId = pendingCard().id;
    receive!({ type: 'stop' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'stopped');
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'cancelled');
    receive!({ type: 'approvalReply', id: cancelledId, decision: 'chat' });
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    config.reviewerModel = 'reviewer-test'; config.reviewerEndpointUrl = settings.endpointUrl; config.reviewerApiMode = 'responses';
    await commands.get('aigent.setReviewerApiKey')!();
    assert.equal(secrets.get(profileSecretKey({ credentialId: 'reviewer', endpointUrl: settings.endpointUrl }).replace('aigent.profile.', 'aigent.reviewer.')), 'private-test-key');
    assert.equal(latestState().reviewerApiKeySet, true);
    assert.ok(!JSON.stringify(messages).includes('private-test-key'));
    receive!({ type: 'permissionMode', mode: 'auto' }); await waitFor(() => latestState().permissionMode === 'auto');
    assert.equal(config.permissionMode, 'auto');
    assert.deepEqual(permissionWrites.at(-1), { value: 'auto', target: vscode.ConfigurationTarget.Global });
    toolRound = 0;
    receive!({ type: 'send', text: 'Use the reviewer to echo the requested text', images: [] });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const autoPart = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(autoPart.permission.method, 'auto'); assert.equal(autoPart.permission.review.assessment.risk, 'low');
    assert.equal(reviewerCalls, 1); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);
    reviewerRisk = 'med'; toolRound = 0;
    receive!({ type: 'send', text: 'Use the reviewer again', images: [] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    assert.equal(pendingCard().review.assessment.risk, 'med');
    assert.deepEqual(pendingCard().review.assessment, {
      risk: 'med', explanation: 'The tool performs the requested operation.'
    });
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);
    receive!({ type: 'approvalReply', id: pendingCard().id, decision: 'reject' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const rejected = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(rejected.status, 'rejected'); assert.equal(rejected.permission.review.assessment.risk, 'med');
    assert.equal(reviewerCalls, 2); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);

    config.reviewerModel = ''; reviewerRisk = 'low'; toolRound = 0;
    const turnsBeforeInheritance = latestState().session.turns.length;
    receive!({ type: 'send', text: 'Use the chat model as the reviewer', images: [] });
    await waitFor(() => latestState()?.session.turns.length === turnsBeforeInheritance + 1
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').permission.method, 'auto');
    assert.equal(reviewerCalls, 3); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 3);

    // Two real MCP connections wait independently, and review evidence follows the originating chat.
    parallelTools = true;
    receive!({ type: 'newChat' });
    const beforeParallel = latestState().session.id;
    await waitFor(() => latestState().session.id !== beforeParallel);
    const approvalA = latestState().session.id;
    assert.equal(latestState().permissionMode, 'auto');
    receive!({ type: 'permissionMode', sessionId: approvalA, mode: 'normal' });
    await waitFor(() => latestState().permissionMode === 'normal' && config.permissionMode === 'normal');
    assert.equal(registered.approvals.mode(chatId, 'normal'), 'auto');
    receive!({ type: 'send', sessionId: approvalA, text: 'reviewer alpha', images: [] });
    await waitFor(() => registered.approvals.cards.some((card: any) => card.chatId === approvalA && card.kind === 'tool'));
    receive!({ type: 'newChat' });
    await waitFor(() => latestState().session.id !== approvalA);
    const approvalB = latestState().session.id;
    assert.equal(latestState().permissionMode, 'normal');
    receive!({ type: 'send', sessionId: approvalB, text: 'reviewer beta', images: [] });
    await waitFor(() => registered.approvals.cards.some((card: any) => card.chatId === approvalB && card.kind === 'tool'));
    const cardB = registered.approvals.cards.find((card: any) => card.chatId === approvalB);
    assert.equal(registered.approvals.cards.length, 2);
    receive!({ type: 'approvalReply', sessionId: approvalA, id: cardB.id, decision: 'chat' });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(registered.approvals.cards.find((card: any) => card.chatId === approvalB).id, cardB.id);
    receive!({ type: 'permissionMode', sessionId: approvalA, mode: 'auto' });
    await waitFor(() => !registered.chats.get(approvalA).controller);
    assert.equal(latestState().session.id, approvalB);
    assert.equal(latestState().running, true);
    assert.equal(registered.approvals.cards.find((card: any) => card.chatId === approvalB).id, cardB.id);
    assert.deepEqual(reviewInputs.at(-1).userRequests.map((request: any) => request.text), ['reviewer alpha']);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 4);
    receive!({ type: 'stop', sessionId: approvalB });
    await waitFor(() => !registered.chats.get(approvalB).controller);
    assert.equal(registered.chats.get(approvalB).session.turns[0].status, 'stopped');
    assert.equal(registered.approvals.cards.length, 0);

    // Controlled streams expose overlap and cancellation without spending API credits.
    config.mcpServers = {}; toolScenario = false; holdResponses = true;
    await commands.get('aigent.newChat')!();
    const chatA = latestState().session.id;
    assert.equal(latestState().session.workspaceInstructions.text, 'Updated project guidance.');
    receive!({ type: 'send', sessionId: chatA, text: 'stream alpha', images: [] });
    await waitFor(() => held.length === 1);
    held[0]!.emit('Alpha partial');
    receive!({ type: 'newChat' }); await waitFor(() => latestState().session.id !== chatA);
    const chatB = latestState().session.id;
    receive!({ type: 'send', sessionId: chatB, text: 'stream beta', images: [] });
    await waitFor(() => held.length === 2);
    held[1]!.emit('Beta partial');
    await waitFor(() => messages.some(message => message.type === 'turnUpdate' && message.sessionId === chatA));
    assert.equal(latestState().session.id, chatB);
    assert.equal(latestState().sessions.filter((session: any) => session.running).length, 2);
    assert.equal(registered.chats.get(chatA).session.turns[0].status, 'running');
    assert.equal(registered.chats.get(chatB).session.turns[0].status, 'running');
    assert.deepEqual(held[1]!.body.input.filter((item: any) => item.role === 'user').map((item: any) => item.content[0].text), [
      `Workspace instructions (${join(directory, 'agents.md')}):\n\nUpdated project guidance.`, 'stream beta'
    ]);

    // Background summaries carry bounded live text and retain elapsed time while the same part streams.
    const liveSummary = () => messages.filter(message => message.type === 'chatActivity').at(-1)?.sessions.find((session: any) => session.id === chatA);
    await waitFor(() => liveSummary()?.activityText === 'Alpha partial');
    const stepStartedAt = liveSummary().stepStartedAt;
    assert.equal(typeof stepStartedAt, 'number');
    held[0]!.emit(' ' + 'x'.repeat(220) + ' latest text');
    await waitFor(() => liveSummary()?.activityText?.endsWith('latest text'));
    assert.ok(liveSummary().activityText.length <= 200);
    assert.equal(liveSummary().stepStartedAt, stepStartedAt);

    receive!({ type: 'send', sessionId: chatB, text: 'overlap in same chat', images: [] });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('before sending another')));
    assert.equal(held.length, 2);
    receive!({ type: 'deleteSession', id: chatA });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('before deleting')));
    receive!({ type: 'saveSettings', revision: 99, settings });
    await waitFor(() => messages.some(message => message.type === 'settingsSaveFailed' && message.revision === 99));

    // Display preferences still save mid-run because they cannot change requests in flight.
    receive!({ type: 'displayPreferences', preferences: { collapseDetailsOnComplete: true, expandDetails: true } });
    await waitFor(() => config.collapseDetailsOnComplete === true && config.expandDetails === true);
    receive!({ type: 'displayPreferences', preferences: { model: 'other' } });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('Unknown display preference model')));
    assert.notEqual(config.model, 'other');

    // Reopening a live checkpoint must reuse the in-memory session without marking it stopped.
    receive!({ type: 'openSession', id: chatA }); await waitFor(() => latestState().session.id === chatA);
    assert.equal(latestState().session.turns[0].status, 'running');
    receive!({ type: 'openSession', id: chatB }); await waitFor(() => latestState().session.id === chatB);
    receive!({ type: 'stop', sessionId: chatA });
    await waitFor(() => !registered.chats.get(chatA).controller);
    assert.equal(held[0]!.signal.aborted, true); assert.equal(held[1]!.signal.aborted, false);
    assert.equal(registered.chats.get(chatA).session.turns[0].status, 'stopped');
    held[1]!.emit(' still going');

    await commands.get('aigent.newChat')!();
    const selectedChat = latestState().session.id;
    held[1]!.finish('Beta completed');
    await waitFor(() => !registered.chats.get(chatB).controller);
    assert.equal(latestState().session.id, selectedChat);
    assert.equal(workspaceState.get('activeSession'), selectedChat);
    const activity = messages.filter(message => message.type === 'chatActivity').at(-1);
    assert.equal(activity.sessions.find((session: any) => session.id === chatB).unread, true);
    const savedA = JSON.parse(await readFile(join(directory, 'sessions', `${chatA}.json`), 'utf8'));
    const savedB = JSON.parse(await readFile(join(directory, 'sessions', `${chatB}.json`), 'utf8'));
    assert.equal(savedA.turns[0].status, 'stopped'); assert.equal(savedB.turns[0].status, 'complete');
    assert.ok(savedA.turns[0].parts.some((part: any) => part.text.startsWith('Alpha partial')));
    assert.ok(savedB.turns[0].parts.some((part: any) => part.text === 'Beta completed'));
    assert.equal(savedB.turns[0].usage.total, 15);
    receive!({ type: 'openSession', id: chatB }); await waitFor(() => latestState().session.id === chatB);
    assert.equal(latestState().sessions.find((session: any) => session.id === chatB).unread, false);
    receive!({ type: 'openSession', id: selectedChat }); await waitFor(() => latestState().session.id === selectedChat);

    // All active runs stop and persist during shutdown; restart restores the selected chat.
    receive!({ type: 'send', sessionId: selectedChat, text: 'shutdown one', images: [] });
    await waitFor(() => held.length === 3);
    await commands.get('aigent.newChat')!();
    const shutdownChat = latestState().session.id;
    receive!({ type: 'send', sessionId: shutdownChat, text: 'shutdown two', images: [] });
    await waitFor(() => held.length === 4);

    // ALWAYS changes only the live chat; restarting restores the remembered Auto default.
    const writesBeforeAuto = permissionWrites.length;
    receive!({ type: 'permissionMode', sessionId: shutdownChat, mode: 'auto' });
    await waitFor(() => latestState().permissionMode === 'auto' && config.permissionMode === 'auto'
      && permissionWrites.length === writesBeforeAuto + 1);
    const writesBeforeAlways = permissionWrites.length;
    receive!({ type: 'permissionMode', sessionId: shutdownChat, mode: 'always' });
    await waitFor(() => latestState().permissionMode === 'always');
    assert.equal(permissionWrites.length, writesBeforeAlways);
    assert.equal(config.permissionMode, 'auto');
    await module.exports.deactivate();
    assert.equal(held[2]!.signal.aborted, true); assert.equal(held[3]!.signal.aborted, true);
    for (const id of [selectedChat, shutdownChat]) {
      const saved = JSON.parse(await readFile(join(directory, 'sessions', `${id}.json`), 'utf8'));
      assert.equal(saved.turns[0].status, 'stopped');
    }
    await rm(join(directory, 'agents.md'));
    module.exports.activate(context);
    await registered.resolveWebviewView({ webview, onDidDispose: disposable });
    const stateCount = messages.filter(message => message.type === 'state').length;
    receive!({ type: 'ready' });
    await waitFor(() => messages.filter(message => message.type === 'state').length > stateCount);
    assert.equal(latestState().session.id, shutdownChat); assert.equal(latestState().running, false);
    assert.equal(latestState().session.workspaceInstructions.text, 'Updated project guidance.');
    assert.equal(latestState().permissionMode, 'auto');

    // Normal also persists, and temporary ALWAYS never becomes the new-chat default.
    receive!({ type: 'permissionMode', mode: 'normal' });
    await waitFor(() => latestState().permissionMode === 'normal' && config.permissionMode === 'normal');
    receive!({ type: 'permissionMode', mode: 'always' });
    await waitFor(() => latestState().permissionMode === 'always');
    await commands.get('aigent.newChat')!();
    assert.equal(latestState().permissionMode, 'normal');
    await module.exports.deactivate();
    module.exports.activate(context);
    await registered.resolveWebviewView({ webview, onDidDispose: disposable });
    const normalStateCount = messages.filter(message => message.type === 'state').length;
    receive!({ type: 'ready' });
    await waitFor(() => messages.filter(message => message.type === 'state').length > normalStateCount);
    assert.equal(latestState().permissionMode, 'normal');
  } finally {
    await module.exports.deactivate?.();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('aigent-extension-'));
    await rm(directory, { recursive: true, force: true });
  }
});
