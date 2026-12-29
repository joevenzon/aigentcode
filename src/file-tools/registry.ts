import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { z } from 'zod';
import { CallObserver, PermissionError, ToolAuthorizer } from '../approvals';
import { requestHash } from '../permissions';
import { snapshotArguments } from '../tools';
import { JsonRecord, ToolDefinition, ToolOption, ToolRegistry, ToolResult } from '../types';
import { FileSystem, type FileMutationObserver } from './filesystem';
import { Ripgrep } from './ripgrep';
import { schemas, type ToolName } from './schemas';
import { editTool } from './tools/edit';
import { findTool } from './tools/find';
import { grepTool } from './tools/grep';
import { lsTool } from './tools/ls';
import { readTool } from './tools/read';
import { writeTool } from './tools/write';

/**
 * Builds a model-facing tool definition whose parameters are generated from the schema that validates
 * its calls, so the model sees the same fields, defaults, and descriptions that dispatch enforces.
 */
function defineTool(name: ToolName, description: string): ToolDefinition {
  // Input mode keeps fields with defaults optional. Providers do not need the dialect marker.
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(schemas[name], { io: 'input' });
  return { name, description, parameters };
}

export const FILE_TOOL_DEFINITIONS: ToolDefinition[] = [
  defineTool('read', 'Read a UTF-8 text file by line, or return a supported image. Paths are relative to the workspace folder unless absolute.'),
  defineTool('edit', 'Replace text in a file atomically. Quote short passages with oldText, or select a large block by its startText and endText. '
    + 'All text is matched against the original file. If any edit fails, none are applied and every failure is reported.'),
  defineTool('write', 'Create or replace a UTF-8 text file atomically. Creates missing parent folders as needed.'),
  defineTool('grep', 'Search workspace text files with ripgrep. Honors .gitignore, skips binary files and .git metadata, and limits results.'),
  defineTool('find', 'List regular files matching a glob under a workspace folder, in deterministic path order. Honors .gitignore unless includeIgnored is true, and skips .git metadata.'),
  defineTool('ls', 'List immediate entries in a workspace folder.')
];

/** Provides workspace-confined file tools with the same approval checks as other built-ins. */
export class FileToolRegistry implements ToolRegistry {
  readonly definitions = FILE_TOOL_DEFINITIONS;
  readonly catalog: ToolOption[] = FILE_TOOL_DEFINITIONS.map(tool => ({ name: tool.name, label: tool.name,
    group: 'Built-in tools', description: tool.description }));
  private files?: Promise<FileSystem>;
  private readonly fingerprint: string;
  private readonly controllers = new Set<AbortController>();
  private readonly pending = new Set<Promise<ToolResult>>();
  private closed = false;

  constructor(private workspaceFolder: string, private authorizer: ToolAuthorizer, private timeoutMs = 180_000,
    private changes?: FileMutationObserver) {
    this.fingerprint = requestHash({ id: 'files', workspaceFolder: resolve(workspaceFolder) });
  }

  /** Validates, authorizes, and executes one file operation beneath the selected workspace root. */
  call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    if (this.closed) return Promise.reject(new PermissionError('permission_cancelled', 'File tools were closed.'));

    // Keep approvals and running operations owned by the turn until cleanup completes.
    const controller = new AbortController();
    this.controllers.add(controller);
    const pending = this.execute(name, args, AbortSignal.any([signal, controller.signal]), observer).finally(() => {
      this.controllers.delete(controller);
      this.pending.delete(pending);
    });
    this.pending.add(pending);
    return pending;
  }

  /** Executes approved arguments with a dispatch timeout and releases any search subprocess. */
  private async execute(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    signal.throwIfAborted();
    const definition = this.definitions.find(tool => tool.name === name);
    if (!definition) throw new Error(`Unknown built-in file tool: ${name}`);
    const snapshot = snapshotArguments(args);
    const input = schemas[name as keyof typeof schemas].parse(snapshot);
    const authorization = await this.authorizer.authorize({ source: { kind: 'builtin', id: 'files',
      context: { workspaceFolder: this.workspaceFolder, confined: true } },
      serverId: '@builtin', toolName: name, serverFingerprint: this.fingerprint,
      schemaFingerprint: requestHash(definition.parameters), arguments: snapshot,
      description: definition.description, inputSchema: definition.parameters }, signal, observer);

    // Approval waits do not consume execution time. The bounded signal also stops ripgrep.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error(`File tool execution timed out after ${this.timeoutMs} ms.`)), this.timeoutMs);
    signal = AbortSignal.any([signal, timeout.signal]);
    let ripgrep: Ripgrep | undefined;
    try {
      const files = await (this.files ??= FileSystem.create(this.workspaceFolder, false, this.changes));
      const ripgrepPath = name === 'grep' ? await this.findRipgrep() : 'rg';
      observer?.dispatched?.();
      authorization.check();
      signal.throwIfAborted();

      // Adapt file results to the same text/image shape used by the agent and API replay.
      let text: string;
      let images: ToolResult['images'] = [];
      if (name === 'read') {
        const result = await readTool(files, input as Parameters<typeof readTool>[1], signal);
        const image = result.content.find(part => part.type === 'image');
        if (image?.type === 'image') images = [{ id: randomUUID(), name: basename(String(input.path)),
          dataUrl: `data:${image.mimeType};base64,${image.data}` }];
        text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      } else if (name === 'edit') text = await editTool(files, input as Parameters<typeof editTool>[1], signal);
      else if (name === 'write') text = await writeTool(files, input as Parameters<typeof writeTool>[1], signal);
      else if (name === 'grep') {
        ripgrep = new Ripgrep(ripgrepPath);
        text = await grepTool(files, ripgrep, input as Parameters<typeof grepTool>[2], signal);
      } else if (name === 'find') text = await findTool(files, input as Parameters<typeof findTool>[1], signal);
      else text = await lsTool(files, input as Parameters<typeof lsTool>[1], signal);
      return { text, images, isError: false };
    } catch (error) {
      if (timeout.signal.aborted) throw timeout.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      await ripgrep?.close();
    }
  }

  /** Uses VS Code's bundled ripgrep when available, then falls back to the host PATH. */
  private async findRipgrep(): Promise<string> {
    const executable = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const candidates = [
      join(vscode.env.appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', executable),
      join(vscode.env.appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', executable)
    ];
    for (const candidate of candidates) {
      try { await access(candidate); return candidate; }
      catch { /* Continue to the next bundled location. */ }
    }
    return 'rg';
  }

  /** Cancels owned calls and waits for subprocesses and atomic writes to release their resources. */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) controller.abort(new PermissionError('permission_cancelled', 'File tools were closed.'));
    await Promise.allSettled(this.pending);
    if (this.files) await this.files.then(files => files.drain()).catch(() => undefined);
  }
}
