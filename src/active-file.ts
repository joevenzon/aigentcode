import * as vscode from 'vscode';

/** What the composer's "Reference active file" item inserts, or why it is unavailable. */
export type ActiveFileReference = { text: string; name: string } | { unavailable: string };

/**
 * Formats a file path, plus an optional 1-based inclusive line range, as message text
 * that the chat renders as a clickable file link and the model can pass to file tools.
 * A multi-line range links to its first line and names the full range after it.
 */
export function formatFileReference(path: string, lines?: { start: number; end: number }): string {
  // Inline code keeps paths with spaces intact; a path containing a backtick falls back to quotes.
  const quote = (value: string) => value.includes('`') ? `"${value}"` : `\`${value}\``;
  if (!lines) return quote(path);
  if (lines.start === lines.end) return quote(`${path}:${lines.start}`);
  return `${quote(`${path}:${lines.start}`)} (lines ${lines.start}-${lines.end})`;
}

/**
 * Describes the editor the user last focused, for inserting into a chat message.
 * The chat is a sidebar view, so the editor stays active while the user clicks in it.
 * Paths inside a workspace folder are relative to that folder, matching the file tools;
 * other local files use their absolute path. Unsaved and virtual documents are unavailable
 * because the model could not open them by path.
 */
export function activeFileReference(): ActiveFileReference {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return { unavailable: 'Open a file in the editor first.' };
  const uri = editor.document.uri;

  // Only files the agent can reach by path are offered.
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder && uri.scheme !== 'file') return { unavailable: 'Save the active file before referencing it.' };
  const path = folder ? vscode.workspace.asRelativePath(uri, false) : uri.fsPath;
  const name = path.split(/[\\/]/).at(-1) || path;

  // A selection ending at the start of a line does not include that line.
  const selection = editor.selection;
  if (selection.isEmpty) return { text: formatFileReference(path), name };
  const start = selection.start.line + 1;
  const end = Math.max(start, selection.end.line + (selection.end.character === 0 ? 0 : 1));
  return { text: formatFileReference(path, { start, end }), name };
}
