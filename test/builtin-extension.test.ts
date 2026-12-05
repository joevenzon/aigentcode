import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { discoverBash } from '../src/bash';
import { outputMessage, settings } from './helpers';

/** Drives extension messages with real persistence/authorization and terminal events behind a VS Code adapter. */
test('Extension advertises Bash without MCP, reuses terminals, routes selected-chat actions, closes chats, and disables shells', async t => {
  if (!discoverBash({ enabled: true, windowsPath: '', linuxPath: '' }, 'test', process.cwd()).source) {
    t.skip('No eligible local Bash installation.'); return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'aigent-builtin-extension-'));
  const messages: any[] = [], commands = new Map<string, (...args: any[]) => any>(), globalState = new Map<string, any>(), workspaceState = new Map<string, any>();
  const events = new Map<string, Set<(value: any) => void>>();
  const event = (name: string) => (listener: (value: any) => void) => {
    const listeners = events.get(name) ?? new Set(); events.set(name, listeners); listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  };
  const emit = (name: string, value: any) => { for (const listener of [...(events.get(name) ?? [])]) listener(value); };
  const config: Record<string, any> = { ...settings, permission: 'allow', 'bash.enabled': true };
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes.configuration.properties;
  const terminals: any[] = [], calls: string[] = [];
  let receive: (value: any) => void = () => undefined, registered: any;
  const uri = (path: string) => ({ fsPath: path, toString: () => `file://${path}` });
  const disposable = () => ({ dispose() {} });
  const vscode: any = {
    Uri: { joinPath: (base: any, ...parts: string[]) => uri(join(base.fsPath, ...parts)), parse: uri },
    env: {}, ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(process.cwd()) }],
      registerTextDocumentContentProvider: disposable,
      getConfiguration: () => ({ get: (key: string, fallback: any) => config[key] ?? fallback,
        inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default,
          ...(key === 'permission' ? { globalValue: 'allow' } : {}),
          ...(['modelProfiles', 'defaultProfileId'].includes(key) ? { globalValue: config[key] } : {}) }),
        update: async (key: string, value: unknown) => { config[key] = value; } }),
      onDidChangeConfiguration: event('configuration'), onDidChangeWorkspaceFolders: disposable, onDidGrantWorkspaceTrust: disposable },
    window: {
      registerWebviewViewProvider: (_id: string, value: any) => { registered = value; return disposable(); },
      showInformationMessage: async () => undefined,
      onDidCloseTerminal: event('close'), onDidChangeTerminalShellIntegration: event('integration'),
      onDidStartTerminalShellExecution: event('start'), onDidEndTerminalShellExecution: event('end'),
      createTerminal: (options: any) => {
        const terminal: any = { disposed: false, shown: false, dispose() { this.disposed = true; emit('close', this); },
          show() { this.shown = true; }, sendText() { assert.fail('No smoke command needs interruption.'); } };
        terminal.shellIntegration = { cwd: { fsPath: options.cwd }, executeCommand: (command: string) => {
          calls.push(command);
          const execution = { read: async function* () { yield 'terminal output\n'; } };
          queueMicrotask(() => { emit('start', { terminal, execution }); setImmediate(() => emit('end', { terminal, execution, exitCode: 0 })); });
          return execution;
        } };
        terminals.push(terminal); return terminal;
      }
    },
    commands: { registerCommand: (name: string, callback: any) => { commands.set(name, callback); return disposable(); },
      executeCommand: async () => undefined }
  };
  const module = { exports: {} as any }, nativeRequire = createRequire(resolve('dist/extension.js'));
  const code = buildSync({ entryPoints: ['src/extension.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'node20',
    external: ['vscode'], write: false }).outputFiles[0]!.text;
  let response = 0;
  new Function('require', 'module', 'exports', 'fetch', code)((name: string) => name === 'vscode' ? vscode : nativeRequire(name), module, module.exports,
    async (_url: unknown, init: any) => {
      const body = JSON.parse(init.body);
      assert.equal(body.tools.some((tool: any) => tool.name === 'bash'), config['bash.enabled']);
      return Response.json({ status: 'completed', output: response++ % 2 === 0 ? [{ type: 'function_call', name: 'bash',
        call_id: `call-${response}`, arguments: '{"command":"pwd"}' }] : [outputMessage('Done')] });
    });
  const context: any = { extension: { packageJSON: { version: 'test' } }, extensionUri: uri(process.cwd()), extensionPath: process.cwd(),
    globalStorageUri: uri(directory), subscriptions: [],
    secrets: { get: async () => undefined }, workspaceState: { get: (key: string) => workspaceState.get(key), update: async (key: string, value: any) => { workspaceState.set(key, value); } },
    globalState: { get: (key: string) => globalState.get(key),
      update: async (key: string, value: any) => { globalState.set(key, value); } } };
  const state = () => [...messages].reverse().find(message => message.type === 'state');
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 250; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); }
    assert.fail(`Timed out: ${JSON.stringify(messages.at(-1))}`);
  };
  const sendTurn = async (id: string) => {
    const before = messages.length;
    receive({ type: 'send', sessionId: id, text: 'Run pwd', images: [] });
    await until(() => messages.slice(before).some(message => message.type === 'state' && !message.running && message.session.id === id));
  };
  try {
    module.exports.activate(context);
    await registered.resolveWebviewView({ webview: { options: {}, cspSource: 'test', asWebviewUri: (value: any) => value,
      postMessage: (value: any) => { messages.push(value); return Promise.resolve(true); }, onDidReceiveMessage: (listener: any) => { receive = listener; } },
    onDidDispose: disposable });
    receive({ type: 'ready' }); await until(() => !!state());
    const first = state().session.id;
    assert.equal(state().toolCount, 7); assert.match(state().bashStatus, /Ready/);
    await sendTurn(first); await sendTurn(first);
    assert.equal(terminals.length, 1); assert.equal(calls.length, 2);
    await commands.get('aigent.newChat')!();
    const second = state().session.id;
    await sendTurn(second);
    assert.equal(terminals.length, 2);
    receive({ type: 'showTerminal', sessionId: first }); await until(() => terminals[0].shown);
    assert.equal(terminals[1].shown, false);
    receive({ type: 'resetTerminal', sessionId: first, terminal: terminals[1] });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(terminals[0].disposed, false);
    receive({ type: 'resetTerminal', sessionId: first }); await until(() => terminals[0].disposed);
    assert.equal(terminals[1].disposed, false);
    receive({ type: 'openSession', id: first }); await until(() => state().session.id === first);
    await sendTurn(first); assert.equal(terminals.length, 3);
    receive({ type: 'closeChat', sessionId: first }); await until(() => state().session.id !== first);
    assert.equal(terminals[2].disposed, true);
    receive({ type: 'openSession', id: first }); await until(() => state().session.id === first);
    await sendTurn(first); assert.equal(terminals.length, 4);
    config['bash.enabled'] = false;
    emit('configuration', { affectsConfiguration: () => true });
    await until(() => /Disabled/.test(state().bashStatus));
    assert.equal(terminals.every(terminal => terminal.disposed), true);
    assert.equal(state().toolCount, 6);
  } finally {
    await module.exports.deactivate();
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')));
    await rm(directory, { recursive: true, force: true });
  }
});
