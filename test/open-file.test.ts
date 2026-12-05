import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { posix } from 'node:path';

const code = buildSync({ entryPoints: ['src/open-file.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false }).outputFiles[0]!.text;
function host() {
  const uri = (path: string, scheme = 'file') => ({ path, scheme, toString: () => `${scheme}://${path}` });
  const files = new Set(['/one/src/a.ts', '/two/src/a.ts', '/work/a file.ts']);
  const stats: string[] = [], opened: any[] = [], shown: any[] = [], picks: any[] = [];
  class FileSystemError extends Error { code = 'FileNotFound'; }
  class Range { constructor(public startLine: number, public startColumn: number, public endLine: number, public endColumn: number) {} }
  const vscode: any = {
    Uri: { file: uri, joinPath: (base: any, path: string) => uri(posix.join(base.path, path), base.scheme) }, FileType: { File: 1 }, FileSystemError, Range,
    workspace: {
      workspaceFolders: [{ uri: uri('/one', 'vscode-remote') }, { uri: uri('/two', 'vscode-remote') }],
      fs: { stat: async (value: any) => { stats.push(value.path); if (!files.has(value.path)) throw new FileSystemError(); return { type: 1 }; } },
      asRelativePath: (value: any) => value.path,
      openTextDocument: async (value: any) => { opened.push(value); return { uri: value, validateRange: (range: any) => range }; }
    },
    window: { showQuickPick: async (items: any[]) => { picks.push(items); return items[1]; }, showTextDocument: async (...args: any[]) => { shown.push(args); } }
  };
  const module = { exports: {} as any };
  new Function('require', 'module', 'exports', code)((name: string) => name === 'vscode' ? vscode : require(name), module, module.exports);
  return { open: module.exports.openFileReference, vscode, stats, opened, shown, picks };
}

test('File clicks resolve exact paths lazily, disambiguate workspace roots, and use zero-based selections', async () => {
  const h = host();
  assert.deepEqual(h.stats, []);
  await h.open({ path: 'src/a.ts', line: 30, column: 5 });
  assert.deepEqual(h.stats, ['/one/src/a.ts', '/two/src/a.ts']);
  assert.equal(h.picks.length, 1); assert.equal(h.opened[0].scheme, 'vscode-remote'); assert.equal(h.opened[0].path, '/two/src/a.ts');
  assert.deepEqual({ ...h.shown[0][1].selection }, { startLine: 29, startColumn: 4, endLine: 29, endColumn: 4 });
  await h.open({ path: '/work/a file.ts' });
  assert.equal(h.shown[1][1].selection, undefined);
});

test('File clicks reject malformed messages and missing files without opening a document', async () => {
  const h = host();
  for (const input of [{ path: 'command:run' }, { path: 'file:///private' }, { path: '//host/a.ts' }, { path: 'src/a.ts:30' }, { path: 'src/a.ts', line: 0 }, { path: 'src/a.ts', line: '30' }, { path: 'src/a.ts', column: 5 }]) await assert.rejects(h.open(input));
  assert.deepEqual(h.stats, []);
  await assert.rejects(h.open({ path: 'missing.ts' }), /File not found/);
  h.vscode.workspace.workspaceFolders = [];
  await assert.rejects(h.open({ path: 'src/a.ts' }), /workspace folder/);
  assert.equal(h.opened.length, 0);
});
