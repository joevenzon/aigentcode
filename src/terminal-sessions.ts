import { randomUUID } from 'node:crypto';
import { Authorization, CallObserver, PermissionError, ShellExecutionContext } from './approvals';
import { BashSource, bashEnvelope, sameDirectory, TerminalText } from './bash';
import { errorText, ToolResult } from './types';

export interface Disposable { dispose(): void }
export interface ShellExecution { read(): AsyncIterable<string> }
export interface ShellIntegration { cwd?: { fsPath: string }; executeCommand(command: string): ShellExecution }
export interface OwnedTerminal {
  shellIntegration?: ShellIntegration;
  dispose(): void; show(preserveFocus?: boolean): void; sendText(text: string, addNewLine?: boolean): void;
}
export interface TerminalAdapter {
  createTerminal(options: { name: string; shellPath: string; shellArgs: string[]; cwd: string; isTransient: true; env?: Record<string, string> }): OwnedTerminal;
  onClose(listener: (terminal: OwnedTerminal) => void): Disposable;
  onIntegration(listener: (event: { terminal: OwnedTerminal; shellIntegration: ShellIntegration }) => void): Disposable;
  onStart(listener: (event: { terminal: OwnedTerminal; execution: ShellExecution }) => void): Disposable;
  onEnd(listener: (event: { terminal: OwnedTerminal; execution: ShellExecution; exitCode: number | undefined }) => void): Disposable;
}
interface ActiveExecution {
  execution?: ShellExecution;
  end(exitCode: number | undefined): void;
  lost(status: string): void;
}
interface TerminalRecord {
  generation: string; source: BashSource; terminal?: OwnedTerminal;
  lifetime: AbortController; tail: Promise<void>; slot?: AbortController;
  busy?: ShellExecution; dispatching: boolean; active?: ActiveExecution;
}
export interface TerminalLease {
  context: ShellExecutionContext; signal: AbortSignal;
  check(): void;
  execute(command: string, timeout: number, authorization: Authorization, observer?: CallObserver): Promise<ToolResult>;
  release(): void;
}
export interface TerminalLimits { startupMs: number; interruptMs: number; drainMs: number; captureChars: number }
const DEFAULT_LIMITS: TerminalLimits = { startupMs: 10000, interruptMs: 1500, drainMs: 1000, captureChars: 1048576 };

/** Waits for a queued slot or readiness while promptly releasing abort listeners. */
async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** Owns transient terminals for the host lifetime and serializes authorized work per chat. */
export class TerminalSessions implements Disposable {
  private records = new Map<string, TerminalRecord>();
  private subscriptions: Disposable[];
  private disposed = false;
  private limits: TerminalLimits;

  constructor(private adapter: TerminalAdapter, private invalidated: (chatId: string, notice: string) => void,
    limits: Partial<TerminalLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.subscriptions = [
      adapter.onClose(terminal => {
        const entry = this.find(terminal);
        if (entry) this.reset(entry[0], 'terminal_closed');
      }),
      adapter.onStart(({ terminal, execution }) => {
        const entry = this.find(terminal);
        if (!entry) return;
        const [chatId, record] = entry;
        record.busy = execution;
        if (!record.dispatching && record.active?.execution !== execution) {
          record.slot?.abort(new PermissionError('permission_cancelled', 'Manual terminal execution changed the shell context.'));
          this.invalidated(chatId, 'Manual terminal execution invalidated pending Bash decisions and grants.');
        }
      }),
      adapter.onEnd(({ terminal, execution, exitCode }) => {
        const record = this.find(terminal)?.[1];
        if (!record) return;
        if (record.busy === execution) record.busy = undefined;
        if (record.active?.execution === execution) record.active.end(exitCode);
      })
    ];
  }

  /** Finds ownership by object identity; names and the active terminal are never used. */
  private find(terminal: OwnedTerminal): [string, TerminalRecord] | undefined {
    return [...this.records].find(([, record]) => record.terminal === terminal);
  }

  /** Shows only the selected chat's existing terminal without creating a shell. */
  show(chatId: string): boolean {
    const terminal = this.records.get(chatId)?.terminal;
    terminal?.show(true);
    return !!terminal;
  }

  /** Cancels work and replaces runtime identity; every later call needs a fresh generation. */
  reset(chatId: string, reason = 'interrupted'): void {
    const record = this.records.get(chatId);
    if (!record) return;
    this.records.delete(chatId);
    record.active?.lost(reason);
    record.lifetime.abort(new PermissionError('permission_cancelled', 'Bash terminal was reset; shell state was lost.'));
    record.terminal?.dispose();
    this.invalidated(chatId, 'Bash shell state was lost. The next authorized call starts a fresh terminal.');
  }

  /** Invalidates all shells when configuration, workspace identity, or trust changes. */
  resetAll(): void { for (const chatId of [...this.records.keys()]) this.reset(chatId); }

  /** Reserves a generation and exclusive slot before approval without launching a terminal. */
  async acquire(chatId: string, title: string, source: BashSource, signal: AbortSignal, checkSource: () => void): Promise<TerminalLease> {
    signal.throwIfAborted();
    if (this.disposed) throw new Error('Bash terminal service is closed.');
    let record = this.records.get(chatId);
    if (record && record.source.fingerprint !== source.fingerprint) {
      this.reset(chatId);
      record = undefined;
    }
    if (!record) {
      record = { generation: randomUUID(), source, lifetime: new AbortController(), tail: Promise.resolve(), dispatching: false };
      this.records.set(chatId, record);
    }
    const owned = record;
    const previous = owned.tail;
    // Install this gate before awaiting the prior owner, including an immediately aborted wait.
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    owned.tail = previous.then(() => gate);
    const slot = new AbortController();
    const combined = AbortSignal.any([signal, owned.lifetime.signal, slot.signal]);
    try { await abortable(previous, combined); } catch (error) { releaseGate(); throw error; }
    owned.slot = slot;
    let released = false;
    const currentDirectory = owned.terminal?.shellIntegration?.cwd?.fsPath;
    const context: ShellExecutionContext = {
      shellPath: source.shellPath, shellType: source.shellType, host: source.host,
      initialDirectory: source.initialDirectory, ...(currentDirectory ? { currentDirectory } : {}),
      generation: owned.generation, startupRequired: !owned.terminal, persistent: true
    };
    Object.freeze(context);

    const check = () => {
      combined.throwIfAborted();
      checkSource();
      if (released || this.records.get(chatId) !== owned || owned.slot !== slot || owned.busy) {
        throw new PermissionError('permission_cancelled', 'Bash terminal generation or idle ownership changed.');
      }
      const cwd = owned.terminal?.shellIntegration?.cwd?.fsPath;
      const expected = context.currentDirectory ?? (context.startupRequired ? context.initialDirectory : undefined);
      if (expected && cwd && !sameDirectory(expected, cwd) || context.currentDirectory && !cwd) {
        throw new PermissionError('permission_cancelled', 'Bash current directory changed. Request a new decision.');
      }
    };
    const release = () => {
      if (released) return;
      released = true;
      if (owned.slot === slot) owned.slot = undefined;
      releaseGate();
    };

    return { context, signal: combined, check, release,
      execute: async (command, timeout, authorization, observer) => {
        try {
          check();
          authorization.check();
          if (!owned.terminal) {
            // Launching an interactive shell executes startup files and needs its own final check.
            owned.terminal = this.adapter.createTerminal({
              name: `Aigent: ${title.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80)} [${chatId.slice(0, 8)}]`,
              shellPath: source.shellPath, shellArgs: [...source.shellArgs], cwd: source.initialDirectory,
              isTransient: true, env: source.env
            });
          }
          await this.ready(owned, combined);
          return await this.run(chatId, owned, command, timeout, combined, () => { authorization.check(); check(); }, observer);
        } catch (error) {
          // An unready shell must not survive as a seemingly usable execution target.
          if (this.records.get(chatId) === owned && owned.terminal && !owned.terminal.shellIntegration) this.reset(chatId);
          throw error;
        }
      }
    };
  }

  /** Awaits real shell integration with bounded startup, closure, and cancellation handling. */
  private async ready(record: TerminalRecord, signal: AbortSignal): Promise<void> {
    if (record.terminal?.shellIntegration) return;
    let subscription: Disposable | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(new Promise<void>((resolve, reject) => {
        subscription = this.adapter.onIntegration(event => { if (event.terminal === record.terminal) resolve(); });
        timer = setTimeout(() => reject(new Error('Bash shell integration is unavailable. Enable VS Code terminal shell integration and check Bash startup files. No requested script was sent.')), this.limits.startupMs);
        if (record.terminal?.shellIntegration) resolve();
      }), signal);
      if (!record.terminal?.shellIntegration) throw new Error('Bash shell integration was lost before dispatch.');
    } finally {
      subscription?.dispose();
      clearTimeout(timer);
    }
  }

  /** Captures one exact execution, interrupting or discarding uncertain shells without replay. */
  private async run(chatId: string, record: TerminalRecord, command: string, timeout: number, signal: AbortSignal,
    check: () => void, observer?: CallObserver): Promise<ToolResult> {
    const terminal = record.terminal!;
    const integration = terminal.shellIntegration!;
    const parser = new TerminalText();
    let text = '', truncated = false, reading = true, ended = false, exitCode: number | undefined;
    let status: string | undefined;
    let execution: ShellExecution | undefined;
    let dispatchAttempted = false;
    let reader: AsyncIterator<string> | undefined;

    // Completion and drain have independent bounds so neither event ordering can retain the slot.
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    const discard = (reason: string) => {
      if (this.records.get(chatId) === record) this.reset(chatId, reason);
    };

    // Capture a bounded prefix while continuing to parse and drain every subsequent chunk.
    const append = (chunk: string) => {
      if (!reading) return;
      const remaining = this.limits.captureChars - text.length;
      if (chunk.length > remaining) truncated = true;
      text += chunk.slice(0, Math.max(0, remaining));
    };
    const active: ActiveExecution = {
      end: code => {
        if (ended) return;
        ended = true; exitCode = code;
        clearTimeout(timeoutTimer); clearTimeout(interruptTimer);
        finish();
      },
      lost: reason => { status ??= reason; finish(); }
    };
    const stop = (reason: string) => {
      if (ended || status) return;
      status = reason;
      // Ctrl+C is allowed only for this exact owned foreground execution.
      try {
        if (execution && record.busy === execution) terminal.sendText('\x03', false);
      } catch {
        discard(reason);
        finish();
        return;
      }
      interruptTimer = setTimeout(() => {
        discard(reason);
        finish();
      }, this.limits.interruptMs);
    };
    const abort = () => stop('interrupted');
    let drain: Promise<void> = Promise.resolve();
    try {
      observer?.dispatched?.();
      signal.addEventListener('abort', abort, { once: true });
      record.active = active;
      record.dispatching = true;
      // No await or external callback occurs between the final checks and executeCommand.
      check();
      if (terminal.shellIntegration !== integration) throw new Error('Bash shell integration changed before dispatch.');
      const dispatchTime = Date.now();
      dispatchAttempted = true;
      execution = integration.executeCommand(bashEnvelope(command));
      active.execution = execution;
      record.busy = execution;
      record.dispatching = false;

      // Subscribe to output immediately; even the first fast chunk belongs to this execution.
      reader = execution.read()[Symbol.asyncIterator]();
      drain = (async () => {
        try {
          while (reading) {
            const item = await reader!.next();
            if (item.done) break;
            if (reading) append(parser.push(item.value, Math.max(0, this.limits.captureChars - text.length) + 1));
          }
          append(parser.finish());
        } catch { if (reading) { if (ended) status ??= 'capture_failure'; else stop('capture_failure'); } }
      })();
      timeoutTimer = setTimeout(() => stop('timeout'), Math.max(0, timeout - (Date.now() - dispatchTime)));
      if (signal.aborted) abort();
      await completion;

      // End notifications and the final output chunk can arrive in either order.
      await Promise.race([drain, new Promise<void>(resolve => {
        drainTimer = setTimeout(() => { status ??= 'capture_failure'; discard(status); resolve(); }, this.limits.drainMs);
      })]);
      if ((!ended || !terminal.shellIntegration) && this.records.get(chatId) === record) {
        if (!terminal.shellIntegration) status ??= 'integration_lost';
        discard(status ?? 'unknown');
      }
      const outcome = status ?? (exitCode === undefined ? 'unknown' : 'completed');
      // A bounded prefix must not leave half of a UTF-16 character at its cutoff.
      if (truncated && /[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
      const summary = `Bash status: ${outcome}; exit code: ${exitCode ?? 'unknown'}.${truncated ? ' Capture truncated at the in-memory limit.' : ''}`;
      return { text, summary, images: [], isError: outcome !== 'completed' || exitCode !== 0,
        ...(outcome === 'interrupted' ? { outcome: 'permission_cancelled' as const } : {}) };
    } catch (error) {
      // A dispatch/read exception can have an uncertain effect; discard the shell, never retry.
      if (dispatchAttempted) {
        const outcome = execution ? 'capture_failure' : 'dispatch_failure';
        discard(outcome);
        return { text: errorText(error), summary: `Bash status: ${outcome}; exit code: unknown. The script may have started; it was not replayed.`,
          images: [], isError: true };
      }
      throw error;
    } finally {
      reading = false;
      record.dispatching = false;
      if (record.active === active) record.active = undefined;
      signal.removeEventListener('abort', abort);
      clearTimeout(timeoutTimer);
      clearTimeout(interruptTimer);
      clearTimeout(drainTimer);
      void Promise.resolve().then(() => reader?.return?.()).catch(() => undefined);
    }
  }

  /** Disposes every owned terminal and all host event subscriptions. */
  dispose(): void {
    this.disposed = true;
    this.resetAll();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}
