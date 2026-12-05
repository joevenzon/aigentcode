import * as vscode from 'vscode';
import { isAbsolute } from 'node:path';
import { parseFileReference, type FileReference } from './file-links';

/** Resolve exact paths only, and only after a user clicks. */
export async function openFileReference(input: FileReference): Promise<void> {
  const reference = parseFileReference(input.path, true);
  if (!reference || reference.line !== undefined || reference.path !== input.path) throw new Error('Invalid file path.');
  for (const value of [input.line, input.column]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('File lines and columns must be positive integers.');
  }
  if (input.column !== undefined && input.line === undefined) throw new Error('A column requires a line number.');
  const folders = vscode.workspace.workspaceFolders ?? [];
  const path = reference.path.replaceAll('\\', '/');
  const absolute = isAbsolute(path) || /^[a-z]:\//i.test(path);
  // Workspace URIs preserve the remote/virtual filesystem scheme.
  const candidates = absolute ? [vscode.Uri.file(path)] : folders.map(folder => vscode.Uri.joinPath(folder.uri, path));
  if (!candidates.length) throw new Error('Open a workspace folder to follow relative file links.');
  const checks = await Promise.all(candidates.map(async uri => {
    try { return (await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File ? uri : undefined; }
    catch (error) { if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return undefined; throw error; }
  }));
  const found = [...new Map(checks.filter((uri): uri is vscode.Uri => !!uri).map(uri => [uri.toString(), uri])).values()];
  if (!found.length) throw new Error(`File not found: ${input.path}`);
  const selected = found.length === 1 ? { uri: found[0]! } : await vscode.window.showQuickPick(
    found.map(uri => ({ label: vscode.workspace.asRelativePath(uri, true), description: uri.toString(), uri })),
    { placeHolder: 'Choose the file to open' });
  if (!selected) return;
  const document = await vscode.workspace.openTextDocument(selected.uri);
  const selection = input.line === undefined ? undefined : document.validateRange(new vscode.Range(input.line - 1, (input.column ?? 1) - 1, input.line - 1, (input.column ?? 1) - 1));
  await vscode.window.showTextDocument(document, { preview: true, ...(selection ? { selection } : {}) });
}
