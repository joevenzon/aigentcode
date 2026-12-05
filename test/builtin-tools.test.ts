import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { ApprovalManager, AuthorizationState, PermissionError } from '../src/approvals';
import { BashAvailability, BashSource, bashEnvelope, bashLaunchArgs, discoverBash, TerminalText } from '../src/bash';
import { BuiltinToolRegistry } from '../src/builtin-tools';
import { PermissionEngine, policyRevision } from '../src/permissions';
import { TerminalAdapter, TerminalSessions, OwnedTerminal, ShellExecution, ShellIntegration } from '../src/terminal-sessions';
import { CompositeToolRegistry } from '../src/tools';
import { newTurn, runAgent } from '../src/agent';
import { createSession } from '../src/store';
import { requestBody } from '../src/api';
import { outputMessage, settings } from './helpers';

/** Supplies deterministic terminal events without interpreting approved commands in the test process. */
class Event<T> {
  listeners = new Set<(event: T) => void>();
  subscribe = (listener: (event: T) => void) => { this.listeners.add(listener); return { dispose: () => { this.listeners.delete(listener); } }; };
  emit(event: T): void { for (const listener of [...this.listeners]) listener(event); }
}

/** Exercises the real registry/authorizer/session boundary with an injectable terminal host. */
function harness(policy: unknown = 'allow') {
  const close = new Event<OwnedTerminal>();
  const integration = new Event<{ terminal: OwnedTerminal; shellIntegration: ShellIntegration }>();
  const start = new Event<{ terminal: OwnedTerminal; execution: ShellExecution }>();
  const end = new Event<{ terminal: OwnedTerminal; execution: ShellExecution; exitCode: number | undefined }>();
  const terminals: Array<OwnedTerminal & { disposed: boolean; shown: boolean }> = [];
  const launches: any[] = [], dispatches: Array<{ terminal: OwnedTerminal; execution: ShellExecution; command: string }> = [];
  const options = { ready: true, complete: true, exit: 0 as number | undefined, chunks: ['hello\r\n'],
    readFailure: false, readSetupFailure: false, dispatchFailure: false,
    drainHang: false, interruptEnds: true, reads: 0, interrupts: 0 };
  const source: BashSource = { fingerprint: 'host-source', shellPath: '/bin/bash', shellArgs: [],
    shellType: 'bash', initialDirectory: process.cwd(), host: 'linux:local' };
  let availability: BashAvailability = { source, status: 'Ready' };
  let state: AuthorizationState;
  const setPolicy = (value: unknown) => {
    const layers = [{ source: 'User', value }];
    state = { workspace: 'workspace', trusted: true, servers: new Map(), builtins: new Map([['bash', source.fingerprint]]),
      revision: policyRevision(layers), engine: new PermissionEngine(layers) };
  };
  setPolicy(policy);
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined);
  const finish = (index = dispatches.length - 1, code = options.exit) => {
    const call = dispatches[index]!;
    end.emit({ terminal: call.terminal, execution: call.execution, exitCode: code });
  };
  const adapter: TerminalAdapter = {
    onClose: close.subscribe, onIntegration: integration.subscribe, onStart: start.subscribe, onEnd: end.subscribe,
    createTerminal: launch => {
      launches.push(launch);
      const terminal = { disposed: false, shown: false, shellIntegration: undefined as ShellIntegration | undefined,
        dispose() { if (!this.disposed) { this.disposed = true; close.emit(this); } },
        show() { this.shown = true; },
        sendText(text: string, addNewLine?: boolean) {
          assert.equal(text, '\x03'); assert.equal(addNewLine, false); options.interrupts++;
          if (options.interruptEnds) queueMicrotask(() => {
            const call = [...dispatches].reverse().find(call => call.terminal === this)!;
            finish(dispatches.indexOf(call), 130);
          });
        }
      };
      const shell: ShellIntegration = { cwd: { fsPath: source.initialDirectory }, executeCommand: command => {
        if (options.dispatchFailure) throw new Error('dispatch failed');
        const execution: ShellExecution = { read: () => {
          if (options.readSetupFailure) throw new Error('read failed');
          return { async *[Symbol.asyncIterator]() {
            for (const chunk of options.chunks) { options.reads++; yield chunk; }
            if (options.readFailure) throw new Error('capture failed');
            if (options.drainHang) await new Promise(() => undefined);
          } };
        } };
        dispatches.push({ terminal, execution, command });
        const index = dispatches.length - 1;
        queueMicrotask(() => { start.emit({ terminal, execution }); if (options.complete) setImmediate(() => finish(index)); });
        return execution;
      } };
      terminals.push(terminal);
      if (options.ready) terminal.shellIntegration = shell;
      else Object.assign(terminal, { ready: () => { terminal.shellIntegration = shell; integration.emit({ terminal, shellIntegration: shell }); } });
      return terminal;
    }
  };
  const sessions = new TerminalSessions(adapter, chat => manager.revoke(chat), { startupMs: 30, interruptMs: 10, drainMs: 10, captureChars: 32 });
  const registry = (chat = 'chat', turn = 'turn', mode: 'normal' | 'auto' | 'always' = 'normal', risk: 'low' | 'high' = 'low') =>
    new BuiltinToolRegistry(sessions, chat, 'Title', 100, () => state.trusted ? availability : { status: 'Untrusted' },
      manager.forTurn(chat, turn, () => mode, async () => ({ risk, explanation: 'The command has the requested effect.' })));
  return { options, terminals, dispatches, launches, manager, sessions, registry, state: () => state, setPolicy,
    setAvailability: (value: BashAvailability) => { availability = value; }, source, finish, start, end,
    close: () => { sessions.dispose(); manager.dispose(); assert.equal(start.listeners.size + end.listeners.size + close.listeners.size, 0); } };
}

/** Waits for an observable async boundary without relying on UI or shell timing. */
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('Boundary did not become ready.');
}
const call = (registry: BuiltinToolRegistry, command = 'printf hello', signal = new AbortController().signal) => registry.call('bash', { command }, signal);

test('Bash validates before approval and denied, rejected, invalid, and cancelled requests create no terminal', async () => {
  for (const behavior of ['deny', 'reject', 'cancel', 'invalid', 'stale']) {
    const h = harness(behavior === 'deny' ? 'deny' : 'ask');
    try {
      const controller = new AbortController();
      const pending = behavior === 'invalid' ? h.registry().call('bash', { command: ' ', timeout_ms: '5' }, controller.signal)
        : call(h.registry(), 'printf hello', controller.signal);
      const rejected = assert.rejects(pending);
      if (['reject', 'cancel', 'stale'].includes(behavior)) {
        await until(() => h.manager.cards.length === 1);
        if (behavior === 'cancel') controller.abort();
        else if (behavior === 'stale') h.sessions.reset('chat');
        else h.manager.reply('chat', h.manager.cards[0]!.id, 'reject');
      }
      await rejected;
      assert.equal(h.launches.length, 0, behavior); assert.equal(h.dispatches.length, 0, behavior);
    } finally { h.close(); }
  }
});

test('Bash schema rejects NUL, blank source, unknown fields, invalid timeouts, and oversized arguments', async () => {
  const h = harness();
  try {
    for (const args of [{ command: '\0' }, { command: '\n ' }, { command: 'pwd', cwd: '/' }, { command: 'pwd', timeout_ms: 0 },
      { command: 'pwd', timeout_ms: 3600001 }, { command: 'pwd', timeout_ms: 1.5 }, { command: 'a'.repeat(1048577) }]) {
      await assert.rejects(h.registry().call('bash', args, new AbortController().signal));
    }
    assert.equal(h.launches.length, 0);
  } finally { h.close(); }
});

test('Approval, review, policy and execution share immutable source and original arguments', async () => {
  const h = harness('ask');
  try {
    const args = { command: 'printf approved' };
    const pending = h.registry().call('bash', args, new AbortController().signal);
    await until(() => h.manager.cards.length === 1);
    args.command = 'printf replaced';
    const card = h.manager.cards[0]!;
    assert.deepEqual(card.arguments, { command: 'printf approved' });
    assert.equal(card.source?.kind, 'builtin');
    if (card.source?.kind === 'builtin' && card.source.id === 'bash') {
      assert.equal(card.source.context.startupRequired, true);
      assert.equal(card.source.context.currentDirectory, undefined);
      assert.equal(card.source.context.initialDirectory, process.cwd());
    }
    assert.equal(Object.isFrozen(card.arguments), true);
    h.manager.reply('chat', card.id, 'once');
    await pending;
    assert.equal(h.dispatches[0]!.command, bashEnvelope('printf approved'));
    assert.equal(h.launches[0].isTransient, true);
    assert.equal(h.terminals[0]!.shown, false);
  } finally { h.close(); }
});

test('Bash uses Normal, Auto and Always without MCP acceptance and preserves policy restrictions', async () => {
  for (const mode of ['normal', 'auto', 'always'] as const) {
    const h = harness('ask');
    try {
      const pending = call(h.registry('chat', 'turn', mode));
      if (mode === 'normal') {
        await until(() => h.manager.cards.length === 1);
        h.manager.reply('chat', h.manager.cards[0]!.id, 'once');
      }
      assert.equal((await pending).isError, false);
      h.setPolicy('deny');
      await assert.rejects(call(h.registry('chat', 'next', mode)), PermissionError);
      assert.equal(h.dispatches.length, 1);
      h.state().engine = new PermissionEngine([{ source: 'User', value: 'allow' }, { source: 'Workspace', value: { '@builtin/bash': 'deny' } }]);
      await assert.rejects(call(h.registry('chat', 'restricted', mode)), PermissionError);
    } finally { h.close(); }
  }
});

test('Auto high-risk Bash falls back to manual approval and policy edits during approval block dispatch', async () => {
  const h = harness('ask');
  try {
    const pending = call(h.registry('chat', 'turn', 'auto', 'high'));
    const rejected = assert.rejects(pending);
    await until(() => h.manager.cards.length === 1);
    assert.equal(h.manager.cards[0]!.review?.assessment?.risk, 'high');
    h.setPolicy('deny'); h.manager.invalidate();
    await rejected;
    assert.equal(h.launches.length, 0);
  } finally { h.close(); }
});

test('Trust, source changes, reset and policy changes during shell startup cannot dispatch stale work', async () => {
  for (const behavior of ['trust', 'source', 'policy', 'reset', 'abort']) {
    const h = harness(); h.options.ready = false;
    try {
      const controller = new AbortController();
      const pending = call(h.registry(), 'pwd', controller.signal);
      const rejected = assert.rejects(pending);
      await until(() => h.terminals.length === 1);
      if (behavior === 'trust') h.state().trusted = false;
      if (behavior === 'source') h.setAvailability({ status: 'Disabled' });
      if (behavior === 'policy') h.setPolicy('deny');
      if (behavior === 'reset') h.sessions.reset('chat');
      if (behavior === 'abort') controller.abort();
      (h.terminals[0] as any).ready();
      await rejected;
      assert.equal(h.dispatches.length, 0, behavior);
    } finally { h.close(); }
  }
});

test('Startup timeout creates no requested execution and disposes the unready shell', async () => {
  const h = harness(); h.options.ready = false;
  try {
    await assert.rejects(call(h.registry()), /shell integration/);
    assert.equal(h.dispatches.length, 0);
    assert.equal(h.terminals[0]!.disposed, true);
  } finally { h.close(); }
});

test('Healthy terminals survive turns; chats and forks acquire independent generations', async () => {
  const h = harness();
  try {
    await call(h.registry()); await call(h.registry('chat', 'next'));
    assert.equal(h.terminals.length, 1);
    assert.equal(h.dispatches[0]!.terminal, h.dispatches[1]!.terminal);
    await call(h.registry('fork', 'fork-turn'));
    assert.equal(h.terminals.length, 2);
    assert.notEqual(h.dispatches[0]!.terminal, h.dispatches[2]!.terminal);
    assert.equal(h.sessions.show('chat'), true); assert.equal(h.terminals[0]!.shown, true);
    h.sessions.reset('chat');
    await call(h.registry('chat', 'after-reset'));
    assert.equal(h.terminals.length, 3);
  } finally { h.close(); }
});

test('Exact grants survive turns and are invalidated by cwd changes, reset and manual execution', async () => {
  const h = harness();
  try {
    await call(h.registry()); h.setPolicy('ask');
    const grant = async (turn: string) => {
      const pending = call(h.registry('chat', turn));
      await until(() => h.manager.cards.length === 1);
      h.manager.reply('chat', h.manager.cards[0]!.id, 'chat');
      await pending;
    };
    await grant('grant');
    await call(h.registry('chat', 'reuse'));
    assert.equal(h.manager.cards.length, 0);
    h.terminals[0]!.shellIntegration!.cwd = { fsPath: process.cwd() + '/changed' };
    await grant('changed-directory');
    h.sessions.reset('chat');
    assert.equal(h.manager.listGrants('chat').length, 0);
    await grant('reset-generation');
    const manual = { read: async function* () {} };
    h.start.emit({ terminal: h.terminals[1]!, execution: manual });
    assert.equal(h.manager.listGrants('chat').length, 0);
    await assert.rejects(call(h.registry('chat', 'busy')), /idle ownership/);
    assert.equal(h.dispatches.length, 5);
  } finally { h.close(); }
});

test('Repeat intervention still applies to Bash in Always mode', async () => {
  const h = harness('ask');
  try {
    const registry = h.registry('chat', 'turn', 'always');
    await call(registry); await call(registry);
    const pending = call(registry);
    await until(() => h.manager.cards.length === 1);
    assert.equal(h.manager.cards[0]!.kind, 'repeat');
    assert.equal(h.dispatches.length, 2);
    h.manager.reply('chat', h.manager.cards[0]!.id, 'continue'); await pending;
    assert.equal(h.dispatches.length, 3);
  } finally { h.close(); }
});

test('Calls serialize per chat while distinct chats run concurrently; queued cancellation releases its slot', async () => {
  const h = harness(); h.options.complete = false;
  try {
    const first = call(h.registry('chat', 'a'));
    await until(() => h.dispatches.length === 1);
    const controller = new AbortController();
    const queued = call(h.registry('chat', 'b'), 'second', controller.signal);
    const rejection = assert.rejects(queued);
    const other = call(h.registry('other', 'c'));
    await until(() => h.dispatches.length === 2);
    controller.abort(); await rejection;
    h.finish(0); h.finish(1); await Promise.all([first, other]);
    h.options.complete = true;
    await call(h.registry('chat', 'd'));
    assert.equal(h.dispatches.length, 3);
    assert.equal(h.terminals.length, 2);
  } finally { h.close(); }
});

test('Output is normalized incrementally and capture remains bounded while excess output drains', async () => {
  const h = harness();
  h.options.chunks = ['a\x1b[3', '1mred\x1b[0m\r', '\n\x1b]633;E;spoofed', '\x1b', '\\b', 'x'.repeat(80), 'tail'];
  try {
    const result = await call(h.registry());
    assert.equal(result.text.length, 32);
    assert.match(result.text, /^ared\nbx/);
    assert.equal(h.options.reads, h.options.chunks.length);
    assert.match(result.summary!, /completed; exit code: 0.*Capture truncated/);
    assert.equal(result.isError, false);
  } finally { h.close(); }
  const parser = new TerminalText();
  assert.equal(parser.push('x\x1b]payload'.repeat(10000)), 'x');
  assert.equal(parser.push('\x07z\r') + parser.finish(), 'z\n');
});

test('Nonzero, unknown, timeout, interruption, closure, capture failure and draining failure have distinct outcomes', async () => {
  for (const behavior of ['nonzero', 'unknown', 'timeout', 'abort', 'close', 'capture', 'drain']) {
    const h = harness();
    try {
      h.options.exit = behavior === 'unknown' ? undefined : behavior === 'nonzero' ? 7 : 0;
      if (['timeout', 'abort', 'close', 'capture'].includes(behavior)) h.options.complete = false;
      if (behavior === 'capture') h.options.readFailure = true;
      if (behavior === 'drain') h.options.drainHang = true;
      const controller = new AbortController();
      const pending = h.registry().call('bash', { command: 'pwd', timeout_ms: 15 }, controller.signal);
      await until(() => h.dispatches.length === 1);
      if (behavior === 'abort') controller.abort();
      if (behavior === 'close') h.terminals[0]!.dispose();
      const result = await pending;
      assert.equal(result.isError, true, behavior);
      assert.match(result.summary!, new RegExp({ nonzero: 'completed; exit code: 7', unknown: 'unknown; exit code: unknown',
        timeout: 'timeout', abort: 'interrupted', close: 'terminal_closed', capture: 'capture_failure', drain: 'capture_failure' }[behavior]!));
      if (behavior === 'drain' || behavior === 'close') assert.equal(h.terminals[0]!.disposed, true);
    } finally { h.close(); }
  }
});

test('Unresponsive interrupts discard the shell before another command can acquire it', async () => {
  const h = harness(); h.options.complete = false; h.options.interruptEnds = false;
  try {
    const result = await h.registry().call('bash', { command: 'sleep 999', timeout_ms: 5 }, new AbortController().signal);
    assert.match(result.summary!, /timeout/); assert.equal(h.terminals[0]!.disposed, true);
    h.options.complete = true;
    await call(h.registry('chat', 'fresh'));
    assert.equal(h.terminals.length, 2);
  } finally { h.close(); }
});

test('Unrelated completion events cannot settle the owned execution', async () => {
  const h = harness(); h.options.complete = false;
  try {
    let settled = false;
    const pending = call(h.registry()).then(result => { settled = true; return result; });
    await until(() => h.dispatches.length === 1);
    h.end.emit({ terminal: h.terminals[0]!, execution: { read: async function* () {} }, exitCode: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    h.finish(); await pending;
  } finally { h.close(); }
});

test('A discarded execution cannot reset a replacement shell from its late drain timer', async () => {
  const h = harness(); h.options.complete = false; h.options.drainHang = true;
  try {
    const old = call(h.registry());
    await until(() => h.dispatches.length === 1);
    await new Promise(resolve => setImmediate(resolve));
    h.sessions.reset('chat');
    h.options.complete = true; h.options.drainHang = false;
    const replacement = await call(h.registry('chat', 'replacement'));
    assert.equal(replacement.isError, false);
    await old;
    assert.equal(h.terminals[1]!.disposed, false);
  } finally { h.close(); }
});

test('Synchronous dispatch and read failures discard uncertain shells and report their outcome without retry', async () => {
  for (const behavior of ['dispatch', 'read']) {
    const h = harness();
    try {
      h.options.dispatchFailure = behavior === 'dispatch';
      h.options.readSetupFailure = behavior === 'read';
      const result = await call(h.registry());
      assert.equal(result.isError, true);
      assert.match(result.summary!, behavior === 'dispatch' ? /dispatch_failure/ : /capture_failure/);
      assert.equal(h.terminals[0]!.disposed, true);
      assert.equal(h.launches.length, 1);
    } finally { h.close(); }
  }
});

test('Duplicate end notifications preserve the first observed exit status', async () => {
  const h = harness(); h.options.complete = false;
  try {
    const pending = call(h.registry());
    await until(() => h.dispatches.length === 1);
    h.finish(0, 7); h.finish(0, 0);
    const result = await pending;
    assert.match(result.summary!, /exit code: 7/);
    assert.equal(result.isError, true);
  } finally { h.close(); }
});

test('Authorization revocation at the synchronous dispatch boundary sends no requested command', async () => {
  for (const behavior of ['revoke', 'cwd', 'integration', 'manual', 'reset']) {
    const h = harness();
    try {
      await call(h.registry());
      const pending = h.registry('chat', 'boundary').call('bash', { command: 'pwd' }, new AbortController().signal, {
        dispatched: () => {
          if (behavior === 'revoke') h.manager.revoke('chat');
          if (behavior === 'cwd') h.terminals[0]!.shellIntegration!.cwd = { fsPath: process.cwd() + '/changed' };
          if (behavior === 'integration') h.terminals[0]!.shellIntegration = undefined;
          if (behavior === 'manual') h.start.emit({ terminal: h.terminals[0]!, execution: { read: async function* () {} } });
          if (behavior === 'reset') h.sessions.reset('chat');
        }
      });
      await assert.rejects(pending);
      assert.equal(h.dispatches.length, 1, behavior);
    } finally { h.close(); }
  }
});

test('The Bash envelope preserves quoting, multiline source, functions, exports, and cwd in a real Bash process', t => {
  const source = discoverBash({ enabled: true, windowsPath: '', linuxPath: '' }, 'test', process.cwd()).source;
  if (!source) { t.skip('No supported local Bash installation.'); return; }
  const value = "quote ' double \" backslash \\ tabs\t Unicode 雪 C1 \u0085 $() `literal`\nsecond line";
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const first = `export AIGENT_ENVELOPE_TEST=${quote(value)}\nfunction aigent_test_fn() { printf '%s' "$AIGENT_ENVELOPE_TEST"; }\ncd /`;
  const second = '[[ "$PWD" == / ]] || exit 17\naigent_test_fn';
  const script = `${bashEnvelope(first)}\n${bashEnvelope(second)}`;
  assert.equal(script.split('\n').length, 2);
  // Feed source on stdin so Windows process-argument quoting cannot alter the envelope under test.
  const output = execFileSync(source.shellPath, ['--noprofile', '--norc'], { input: script, encoding: 'utf8', timeout: 5000 });
  assert.equal(output, value);
});

test('Composite catalogs route MCP and built-ins and reject collisions; unavailable Bash is not advertised', async () => {
  const h = harness();
  try {
    const builtin = h.registry();
    const mcp = { definitions: [{ name: 'mcp_tool', description: '', parameters: {} }],
      call: async () => ({ text: 'mcp', images: [], isError: false }) };
    const composite = new CompositeToolRegistry([builtin, mcp]);
    assert.equal(composite.definitions.length, 2);
    assert.deepEqual(composite.definitions.map(tool => tool.name), ['bash', 'mcp_tool']);
    assert.equal((await composite.call('mcp_tool', {}, new AbortController().signal)).text, 'mcp');
    await composite.call('bash', { command: 'pwd' }, new AbortController().signal);
    assert.throws(() => new CompositeToolRegistry([builtin, builtin]), /Duplicate/);
    h.setAvailability({ status: 'Disabled' });
    assert.equal(h.registry().definitions.length, 0);
    await assert.rejects(call(builtin));
    h.state().trusted = false;
    assert.equal(h.registry().definitions.length, 0);
  } finally { h.close(); }
});

test('Bash source selection rejects unsupported hosts, relative overrides, WSL and launchers', () => {
  const config = { enabled: true, windowsPath: '', linuxPath: '' };
  const host = { platform: 'darwin', home: '/', path: '', environment: {} };
  assert.equal(discoverBash(config, 'workspace', undefined, host).source, undefined);
  assert.equal(discoverBash(config, 'workspace', undefined, { ...host, platform: 'win32', remote: 'ssh' }).source, undefined);
  assert.equal(discoverBash({ ...config, enabled: false }, 'workspace', undefined, host).source, undefined);
  assert.equal(discoverBash({ ...config, linuxPath: 'relative/bash' }, 'workspace', undefined, { ...host, platform: 'linux' }).source, undefined);
  if (process.platform === 'win32') {
    assert.equal(discoverBash({ ...config, windowsPath: 'C:/Windows/System32/bash.exe' }, 'workspace', undefined,
      { ...host, platform: 'win32' }).source, undefined);
  }
});

test('Bash launch arguments satisfy VS Code shell integration injection rules', () => {
  // Mirrors VS Code: interactive flags are ignored, then only no arguments or one login flag inject.
  const injectable = (args: string[]) => {
    const remaining = args.filter(arg => !['-i', '--interactive'].includes(arg.toLowerCase()));
    return args.length === 0 || remaining.length === 1 && ['--login', '-l'].includes(remaining[0]!.toLowerCase());
  };
  assert.deepEqual(bashLaunchArgs(false), []);
  assert.ok(injectable(bashLaunchArgs(false)));
  assert.ok(injectable(bashLaunchArgs(true)));
  assert.ok(!injectable(['-i']));
});

test('Both API formats retain Bash completion metadata and paired outputs on success, denial, timeout and cancellation', async () => {
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    for (const behavior of ['success', 'denial', 'timeout', 'cancel']) {
      const h = harness(behavior === 'denial' ? 'deny' : 'allow');
      h.options.chunks = ['x'.repeat(60)];
      if (behavior === 'timeout' || behavior === 'cancel') h.options.complete = false;
      try {
        const session = createSession(), turn = newTurn('Run Bash', []);
        session.turns.push(turn);
        const controller = new AbortController();
        let round = 0;
        const client = { respond: async () => ({ items: round++ === 0 ? [{ type: 'function_call', name: 'bash', call_id: 'bash-call',
          arguments: JSON.stringify({ command: 'pwd', timeout_ms: 5 }) }] : [outputMessage('done')] }) };
        const run = runAgent(session, turn, client, h.registry(), 3, controller.signal, () => undefined, 1);
        if (behavior === 'cancel') { await until(() => h.dispatches.length === 1); controller.abort(); }
        await run;
        const outputs = turn.context.filter(item => item.type === 'function_call_output');
        assert.equal(outputs.length, 1); assert.equal(outputs[0]!.call_id, 'bash-call');
        if (behavior !== 'denial') assert.match(outputs[0]!.output, /Bash status:.*exit code:/);
        if (behavior === 'success') assert.match(outputs[0]!.output, /Capture truncated/);
        const body = requestBody({ ...settings, apiMode }, turn.context, h.registry().definitions) as any;
        if (apiMode === 'chatCompletions') assert.equal(body.messages.filter((message: any) => message.role === 'tool').length, 1);
        else assert.equal(body.input.filter((item: any) => item.type === 'function_call_output').length, 1);
      } finally { h.close(); }
    }
  }
});
