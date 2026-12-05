import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ApprovalManager } from '../../src/approvals';
import { BuiltinToolRegistry } from '../../src/builtin-tools';
import { PermissionEngine } from '../../src/permissions';
import { readBashAvailability } from '../../src/settings';
import { TerminalAdapter, TerminalSessions } from '../../src/terminal-sessions';
import { ToolResult } from '../../src/types';

/** Runs real integrated-terminal compatibility checks in a VS Code Extension Development Host. */
export async function run(): Promise<void> {
  assert.equal(vscode.workspace.isTrusted, true, 'Trust the smoke-test workspace before running the suite.');
  const source = readBashAvailability().source;
  assert.ok(source, readBashAvailability().status);
  const output = vscode.window.createOutputChannel('Aigent Bash smoke tests');
  output.show(true);
  output.appendLine(`VS Code ${vscode.version}; ${source.host}; ${source.shellPath}; initial directory ${source.initialDirectory}`);
  const launched: vscode.Terminal[] = [];
  const adapter: TerminalAdapter = {
    createTerminal: options => { const terminal = vscode.window.createTerminal(options); launched.push(terminal); return terminal; },
    onClose: listener => vscode.window.onDidCloseTerminal(listener),
    onIntegration: listener => vscode.window.onDidChangeTerminalShellIntegration(listener),
    onStart: listener => vscode.window.onDidStartTerminalShellExecution(listener),
    onEnd: listener => vscode.window.onDidEndTerminalShellExecution(listener)
  };
  const approvals = new ApprovalManager(() => ({ trusted: vscode.workspace.isTrusted, workspace: 'smoke', revision: 'smoke',
    servers: new Map(), builtins: new Map([['bash', source.fingerprint]]), engine: new PermissionEngine([{ source: 'Smoke', value: 'allow' }]) }),
  () => undefined, () => undefined);
  const sessions = new TerminalSessions(adapter, (chat, notice) => { approvals.revoke(chat); output.appendLine(notice); });
  const directory = await mkdtemp(join(tmpdir(), 'aigent-bash-smoke-'));
  await writeFile(join(directory, 'state-marker'), 'smoke fixture');
  let turn = 0;
  const execute = async (chat: string, command: string, timeout = 5000, signal = new AbortController().signal): Promise<ToolResult> => {
    const id = `turn-${++turn}`;
    const registry = new BuiltinToolRegistry(sessions, chat, 'Compatibility smoke', timeout, readBashAvailability,
      approvals.forTurn(chat, id, () => 'normal'));
    const result = await registry.call('bash', { command }, signal);
    output.appendLine(`${chat}/${id}: ${result.summary}\n${result.text}`);
    return result;
  };
  const ok = async (chat: string, command: string) => {
    const result = await execute(chat, command);
    assert.equal(result.isError, false, `${result.summary}\n${result.text}`);
    return result;
  };
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

  try {
    // Verify initial cwd, immediate output, exit codes, and truly empty command output.
    const immediate = await ok('state', 'printf "immediate-output\\n"');
    assert.match(immediate.text, /immediate-output/);
    assert.equal(launched.length, 1);
    await ok('state', ':');
    const failure = await execute('state', '(exit 7)');
    assert.equal(failure.isError, true); assert.match(failure.summary!, /exit code: 7/);

    // Preserve cd, exports, and functions across independent turn registries.
    await ok('state', `export AIGENT_SMOKE_VALUE='state preserved'\nfunction aigent_smoke_fn() { printf '%s' "$AIGENT_SMOKE_VALUE"; }\ncd -- ${quote(directory.replace(/\\/g, '/'))}`);
    await ok('state', '[[ "$(aigent_smoke_fn)" == "state preserved" ]] && [[ -f state-marker ]]');
    const quoted = quote('quotes: " and \' and $(literal)');
    const multiline = await ok('state', `value=${quoted}
[[ "$value" == ${quoted} ]] &&
printf '%s\\n' "line one" "line two" | wc -l &&
printf '%s\\n' 'Unicode: 雪 café'`);
    assert.match(multiline.text, /Unicode: 雪 café/);

    // Concurrent terminals must preserve independent state and route output to their own calls.
    await Promise.all([
      ok('state', 'sleep 0.1; [[ "$AIGENT_SMOKE_VALUE" == "state preserved" ]]'),
      ok('other', '[[ -z ${AIGENT_SMOKE_VALUE+x} ]] && ! declare -F aigent_smoke_fn')
    ]);
    assert.equal(launched.length, 2);

    // A timeout or Stop must settle once; the next call uses an idle or replacement shell.
    const timeout = await execute('timeout', 'sleep 30', 100);
    assert.match(timeout.summary!, /timeout/);
    await ok('timeout', 'printf "after-timeout\\n"');
    const controller = new AbortController();
    const stopListener = vscode.window.onDidStartTerminalShellExecution(event => {
      if (event.terminal.name.includes('[stop]')) controller.abort();
    });
    try {
      const stopped = await execute('stop', 'sleep 30', 5000, controller.signal);
      assert.match(stopped.summary!, /interrupted/);
    } finally { stopListener.dispose(); }
    await ok('stop', 'printf "after-stop\\n"');

    // Reset and manual closure discard state and never adopt another terminal by name.
    sessions.reset('state');
    await ok('state', '[[ -z ${AIGENT_SMOKE_VALUE+x} ]] && ! declare -F aigent_smoke_fn');
    const owned = launched.at(-1)!;
    const closed = new Promise<void>((resolveClosed, reject) => {
      const timer = setTimeout(() => { subscription.dispose(); reject(new Error('Terminal close event did not arrive.')); }, 5000);
      const subscription = vscode.window.onDidCloseTerminal(terminal => {
        if (terminal === owned) { clearTimeout(timer); subscription.dispose(); resolveClosed(); }
      });
    });
    owned.dispose();
    await closed;
    await ok('state', 'printf "after-close\\n"');
    output.appendLine('PASS: real terminal smoke suite completed. Also perform the manual-input and selected-chat UI checks in TERMINAL_SMOKE_TESTS.md.');
  } catch (error) {
    output.appendLine(`FAIL: ${error instanceof Error ? error.stack : String(error)}`);
    throw error;
  } finally {
    sessions.dispose(); approvals.dispose();
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')));
    await rm(directory, { recursive: true, force: true });
  }
}
