import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { findFileReferences } from '../src/file-links';

const code = buildSync({ entryPoints: ['src/active-file.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false }).outputFiles[0]!.text;

/** Loads the module against a stub editor whose document and selection each test sets. */
function host() {
  const position = (line: number, character: number) => ({ line, character });
  const vscode: any = {
    window: { activeTextEditor: undefined },
    workspace: {
      getWorkspaceFolder: (uri: any) => uri.fsPath.startsWith('/work/') ? { uri: { fsPath: '/work' } } : undefined,
      asRelativePath: (uri: any) => uri.fsPath.slice('/work/'.length)
    }
  };
  const module = { exports: {} as any };
  new Function('require', 'module', 'exports', code)((name: string) => name === 'vscode' ? vscode : require(name), module, module.exports);

  // Opens a stub editor with a selection given as [startLine, startChar, endLine, endChar], zero-based.
  const open = (fsPath: string, scheme = 'file', range = [0, 0, 0, 0]) => {
    const [startLine, startChar, endLine, endChar] = range as [number, number, number, number];
    vscode.window.activeTextEditor = { document: { uri: { fsPath, scheme } },
      selection: { start: position(startLine, startChar), end: position(endLine, endChar), isEmpty: startLine === endLine && startChar === endChar } };
  };
  return { reference: module.exports.activeFileReference, format: module.exports.formatFileReference, open };
}

test('Active file references use workspace-relative paths and selected line ranges', () => {
  const h = host();
  assert.match(h.reference().unavailable, /Open a file/);

  // A cursor without a selection references only the file.
  h.open('/work/src/agent.ts');
  assert.deepEqual(h.reference(), { text: '`src/agent.ts`', name: 'agent.ts' });

  // Selections become 1-based lines; one ending at a line start excludes that line.
  h.open('/work/src/agent.ts', 'file', [41, 3, 50, 7]);
  assert.equal(h.reference().text, '`src/agent.ts:42` (lines 42-51)');
  h.open('/work/src/agent.ts', 'file', [41, 0, 42, 0]);
  assert.equal(h.reference().text, '`src/agent.ts:42`');

  // Files outside the workspace use absolute paths; unsaved documents are unavailable.
  h.open('/elsewhere/notes.md');
  assert.equal(h.reference().text, '`/elsewhere/notes.md`');
  h.open('Untitled-1', 'untitled');
  assert.match(h.reference().unavailable, /Save/);
});

test('Formatted references render as clickable file links in chat text', () => {
  const h = host();
  for (const [text, path, line] of [
    [h.format('src/a file.ts'), 'src/a file.ts', undefined],
    [h.format('src/a.ts', { start: 3, end: 9 }), 'src/a.ts', 3],
    [h.format('C:\\work\\a`b.ts'), 'C:\\work\\a`b.ts', undefined]
  ] as const) {
    assert.deepEqual(findFileReferences(text)[0]?.reference, { path, ...(line ? { line } : {}) }, text);
  }
});
