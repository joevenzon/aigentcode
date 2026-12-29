import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ApprovalManager, AuthorizationState, PermissionError, ToolAuthorizer } from '../src/approvals';
import { PermissionEngine, requestHash } from '../src/permissions';
import { JsonRecord } from '../src/types';
import { png } from './helpers';

// Bundle the real registry with an app-root adapter so tests need no VS Code process.
const code = buildSync({ stdin: { contents: `
  export * from './src/file-tools/registry';
  export { FileSystem } from './src/file-tools/filesystem';
  export { Ripgrep } from './src/file-tools/ripgrep';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', target: 'node20',
  external: ['vscode'], write: false }).outputFiles[0]!.text;
const bundledModule = { exports: {} as typeof import('../src/file-tools/registry')
  & typeof import('../src/file-tools/filesystem') & typeof import('../src/file-tools/ripgrep') };
const nativeRequire = createRequire(resolve('dist/extension.js'));
new Function('require', 'module', 'exports', code)((name: string) => name === 'vscode'
  ? { env: { appRoot: process.cwd() } } : nativeRequire(name), bundledModule, bundledModule.exports);
const { FileToolRegistry, FileSystem, Ripgrep } = bundledModule.exports;
const signal = () => new AbortController().signal;

/** Supplies real file dispatch and authorization with isolated workspace and sibling roots. */
async function fixture(t: TestContext, policy: unknown = 'allow', timeoutMs = 5_000) {
  const temporary = await mkdtemp(join(tmpdir(), 'aigent-file-tools-'));
  const base = join(temporary, 'workspace'), outside = join(temporary, 'sibling');
  await mkdir(base); await mkdir(outside);
  const state: AuthorizationState = { workspace: base, trusted: true, revision: 'policy', servers: new Map(),
    builtins: new Map([['files', requestHash({ id: 'files', workspaceFolder: base })]]),
    engine: new PermissionEngine([{ source: 'User', value: policy }]) };
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined);
  const registry = new FileToolRegistry(base, manager.forTurn('chat', 'turn', () => 'normal'), timeoutMs);

  t.after(async () => {
    await registry.close(); manager.dispose();
    assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
    await rm(temporary, { recursive: true, force: true });
  });
  const call = (name: string, args: JsonRecord = {}) => registry.call(name, args, signal());
  return { base, outside, state, manager, registry, call };
}

/** Waits for an approval or process boundary without assuming a particular disk speed. */
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('File tool boundary did not become ready.');
}

test('Built-in file tools preserve atomic edits, text pagination, images, and directory results', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.registry.catalog.map(tool => tool.name), ['read', 'edit', 'write', 'grep', 'find', 'ls']);
  await f.call('write', { path: 'sub/text', content: '\ufeffone\r\ntwo\r\nthree' });
  assert.match((await f.call('read', { path: 'sub/text', offset: 2, limit: 1 })).text, /^two\r\n\n\[Truncated.*Next offset: 3/s);
  await f.call('edit', { path: 'sub/text', edits: [{ oldText: 'one', newText: 'two' }, { oldText: 'two', newText: 'next' }] });
  assert.equal(await readFile(join(f.base, 'sub/text'), 'utf8'), '\ufefftwo\r\nnext\r\nthree');

  // Failed replacements must leave the entire original intact and no temporary files behind.
  await assert.rejects(f.call('edit', { path: 'sub/text', edits: [{ oldText: 'missing', newText: '' }] }), /not found/);
  assert.equal((await f.call('read', { path: join(f.base, 'sub/text') })).text, '\ufefftwo\r\nnext\r\nthree');
  assert.deepEqual(await readdir(join(f.base, 'sub')), ['text']);
  assert.match((await f.call('ls')).text, /sub\//);
  assert.match((await f.call('find', { pattern: '*' })).text, /sub\/text/);

  await writeFile(join(f.base, 'image.dat'), Buffer.from(png.split(',')[1]!, 'base64'));
  const image = await f.call('read', { path: 'image.dat' });
  assert.equal(image.images[0]?.dataUrl, png);
  assert.equal(image.images[0]?.name, 'image.dat');
  await writeFile(join(f.base, 'unsupported.bmp'), Buffer.from('BM\0\0'));
  await assert.rejects(f.call('read', { path: 'unsupported.bmp' }), /binary/);
});

test('Edit matches LF oldText against CRLF files and keeps each region\'s line endings', async t => {
  const f = await fixture(t);
  const content = async (path: string) => readFile(join(f.base, path), 'utf8');

  // LF oldText matches a CRLF file, and LF newText is written back as CRLF.
  await f.call('write', { path: 'crlf', content: 'a\r\nb\r\nc\r\n' });
  await f.call('edit', { path: 'crlf', edits: [{ oldText: 'a\nb\n', newText: 'x\ny\nz\n' }] });
  assert.equal(await content('crlf'), 'x\r\ny\r\nz\r\nc\r\n');

  // Single-line oldText still converts multi-line newText to the file's dominant ending.
  await f.call('edit', { path: 'crlf', edits: [{ oldText: 'c', newText: 'c1\nc2' }] });
  assert.equal(await content('crlf'), 'x\r\ny\r\nz\r\nc1\r\nc2\r\n');

  // CRLF oldText matches an LF file, and CRLF newText is written back as LF.
  await f.call('write', { path: 'lf', content: 'a\nb\nc\n' });
  await f.call('edit', { path: 'lf', edits: [{ oldText: 'b\r\nc', newText: 'B\r\nC' }] });
  assert.equal(await content('lf'), 'a\nB\nC\n');

  // In a mixed file, only the edited region changes and it keeps its own ending.
  await f.call('write', { path: 'mixed', content: 'one\ntwo\nthree\r\nfour\r\n' });
  await f.call('edit', { path: 'mixed', edits: [{ oldText: 'three\nfour', newText: '3\n4' }] });
  assert.equal(await content('mixed'), 'one\ntwo\n3\r\n4\r\n');

  // Text that is unique only by its line endings is ambiguous when no exact match exists.
  await f.call('write', { path: 'dup2', content: 'p\r\nq\np\r\nq\n' });
  await assert.rejects(f.call('edit', { path: 'dup2', edits: [{ oldText: 'p\nq', newText: '' }] }), /ambiguous/);
  assert.equal(await content('dup2'), 'p\r\nq\np\r\nq\n');

  // An exact match wins over line-ending-insensitive candidates.
  await f.call('write', { path: 'exact', content: 'p\nq\np\r\nq\n' });
  await f.call('edit', { path: 'exact', edits: [{ oldText: 'p\nq', newText: 'r' }] });
  assert.equal(await content('exact'), 'r\np\r\nq\n');
});

test('Edit replaces ranges selected by start and end text and reports what was removed', async t => {
  const f = await fixture(t);
  const content = async (path: string) => readFile(join(f.base, path), 'utf8');

  // Both anchors are replaced, endText is the first occurrence after startText, and CRLF is preserved.
  await f.call('write', { path: 'range', content: 'end\r\nbegin\r\nold 1\r\nold 2\r\nend\r\nkeep\r\nend\r\n' });
  const result = await f.call('edit', { path: 'range', edits: [
    { startText: 'begin\nold', endText: '2\nend', newText: 'new 1\nnew 2' }, { oldText: 'keep', newText: 'kept' }] });
  assert.equal(await content('range'), 'end\r\nnew 1\r\nnew 2\r\nkept\r\nend\r\n');
  assert.match(result.text, /Edit 1 removed original lines 2-5:\nbegin\r\nold 1\r\nold 2\r\nend/);
  assert.doesNotMatch(result.text, /Edit 2 removed/);

  // The nearest end wins even when a later occurrence matches the requested line endings exactly.
  await f.call('write', { path: 'mixed', content: 'a\nx\r\ny\nb\nx\ny\n' });
  await f.call('edit', { path: 'mixed', edits: [{ startText: 'a', endText: 'x\ny', newText: 'z' }] });
  assert.equal(await content('mixed'), 'z\nb\nx\ny\n');

  // Large removals are reported with both ends visible and the middle omitted.
  await f.call('write', { path: 'large', content: `first\n${'filler\n'.repeat(5_000)}last\n` });
  const large = (await f.call('edit', { path: 'large', edits: [{ startText: 'first', endText: 'last', newText: '' }] })).text;
  assert.match(large, /first\nfiller[^]*characters omitted[^]*filler\nlast$/);
  assert.ok(large.length < 10_000);

  // An end before the start is not a range, and a repeated start is ambiguous.
  await f.call('write', { path: 'bad', content: 'stop\ngo\ngo\nonly\n' });
  await assert.rejects(f.call('edit', { path: 'bad', edits: [{ startText: 'only', endText: 'stop', newText: '' }] }),
    /endText was not found after startText \(line 4\)/);
  await assert.rejects(f.call('edit', { path: 'bad', edits: [{ startText: 'go', endText: 'only', newText: '' }] }),
    /startText is ambiguous: 2 matches, at lines 2, 3/);

  // Incomplete or conflicting selectors are rejected before any file access.
  for (const edit of [{ newText: '' }, { startText: 'go', newText: '' }, { endText: 'go', newText: '' },
    { oldText: 'go', startText: 'go', endText: 'only', newText: '' }]) {
    await assert.rejects(f.call('edit', { path: 'bad', edits: [edit] }), /Provide either oldText/);
  }
  assert.equal(await content('bad'), 'stop\ngo\ngo\nonly\n');
});

test('Edit reports every failure with line numbers and the closest text', async t => {
  const f = await fixture(t);
  const original = 'function area(w, h) {\r\n\tconst size = w * h;\r\n\treturn size;\r\n}\r\n\r\nlog(1);\r\nlog(1);\r\n';
  await f.call('write', { path: 'code', content: original });
  const failure = async (edits: JsonRecord[]): Promise<string> => {
    try { await f.call('edit', { path: 'code', edits }); }
    catch (error) { return (error as Error).message; }
    assert.fail('The edit should have failed.');
  };

  // Independent failures are reported together, while the valid edit is not applied.
  const message = await failure([
    { oldText: 'function area(w, h) {\n    const size = w * h;\n', newText: '' },
    { oldText: 'log(1);', newText: '' }, { oldText: 'return size', newText: 'return 0' },
    { oldText: 'completely unrelated', newText: '' }]);
  assert.match(message, /^No edits applied: 3 of 4 edits failed\./);
  assert.match(message, /Edit 1: oldText was not found\. The closest text starts at line 1 and first differs at line 2 \(only in whitespace\)/);
  assert.ok(message.includes('expected: "    const size = w * h;"') && message.includes('actual:   "\\tconst size = w * h;"'));
  assert.match(message, /Edit 2: oldText is ambiguous: 2 matches, at lines 6, 7/);
  assert.match(message, /Edit 4: oldText was not found\. No similar text was found\./);
  assert.doesNotMatch(message, /Edit 3/);

  // A typo within one line still finds that line, and intersecting edits are identified.
  assert.match(await failure([{ oldText: 'const sise = w * h', newText: '' }]), /starts at line 2 and first differs at line 2:/);
  assert.match(await failure([{ oldText: 'return size', newText: '' }, { oldText: 'size;', newText: '' }]),
    /Edits 1 and 2 intersect/);
  assert.equal(await readFile(join(f.base, 'code'), 'utf8'), original);
});

test('File tool definitions sent to the model come from the validation schemas', async t => {
  const f = await fixture(t);
  const parameters = (name: string) => f.registry.definitions.find(tool => tool.name === name)!.parameters as any;

  // Every definition is a closed object schema without a dialect marker.
  for (const { parameters } of f.registry.definitions) {
    assert.equal(parameters.type, 'object'); assert.equal(parameters.additionalProperties, false);
    assert.ok(!('$schema' in parameters));
  }

  // Fields with defaults stay optional, and edit documents its line endings and range selectors.
  assert.deepEqual(parameters('read').required, ['path']);
  assert.equal(parameters('read').properties.limit.default, 2_000);
  const edit = parameters('edit').properties.edits.items;
  assert.deepEqual(edit.required, ['newText']);
  assert.match(edit.properties.oldText.description, /CRLF/);
  assert.match(edit.properties.endText.description, /first occurrence after startText/);
});

test('All built-in file tools deny traversal and junction escapes without changing outside files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.outside, 'secret'), 'outside');
  await symlink(f.outside, join(f.base, 'escape'), 'junction');
  for (const path of ['../sibling', 'escape', f.outside]) {
    for (const [name, args] of [
      ['read', { path: join(path, 'secret') }],
      ['write', { path: join(path, 'secret'), content: 'bad' }],
      ['edit', { path: join(path, 'secret'), edits: [{ oldText: 'outside', newText: 'bad' }] }],
      ['find', { path, pattern: '*' }], ['ls', { path }], ['grep', { path, pattern: 'outside' }]
    ] as Array<[string, JsonRecord]>) {
      await assert.rejects(f.call(name, args), /Access denied/);
    }
  }
  assert.equal(await readFile(join(f.outside, 'secret'), 'utf8'), 'outside');
});

test('File requests validate before approval and dispatch only immutable approved arguments', async t => {
  const f = await fixture(t, 'ask');
  for (const [name, args] of [['read', { path: 'x', limit: 0 }], ['ls', { outside: true }],
    ['grep', { pattern: 'a\nb' }], ['write', { path: 'x', content: 1 }]] as Array<[string, JsonRecord]>) {
    await assert.rejects(f.call(name, args));
    assert.equal(f.manager.cards.length, 0);
  }

  const args = { path: 'approved', content: 'original' };
  const pending = f.registry.call('write', args, signal());
  await until(() => f.manager.cards.length === 1);
  args.content = 'mutated';
  const card = f.manager.cards[0]!;
  assert.equal(card.serverId, '@builtin'); assert.equal(card.kind, 'tool');
  assert.deepEqual(card.source, { kind: 'builtin', id: 'files', context: { workspaceFolder: f.base, confined: true } });
  assert.deepEqual(card.arguments, { path: 'approved', content: 'original' });
  assert.ok(Object.isFrozen(card.arguments));
  f.manager.reply('chat', card.id, 'once'); await pending;
  assert.equal(await readFile(join(f.base, 'approved'), 'utf8'), 'original');
});

test('File policy denial, rejection, cancellation, and stale trust never mutate the workspace', async t => {
  for (const behavior of ['deny', 'reject', 'cancel', 'trust']) {
    const f = await fixture(t, behavior === 'deny' ? 'deny' : 'ask');
    const controller = new AbortController();
    const pending = f.registry.call('write', { path: 'target', content: 'bad' }, controller.signal);
    const rejected = assert.rejects(pending);
    if (behavior !== 'deny') {
      await until(() => f.manager.cards.length === 1);
      if (behavior === 'cancel') controller.abort();
      else {
        if (behavior === 'trust') f.state.trusted = false;
        f.manager.reply('chat', f.manager.cards[0]!.id, behavior === 'reject' ? 'reject' : 'once');
      }
    }
    await rejected;
    assert.deepEqual(await readdir(f.base), []);
  }
});

test('File authorization is rechecked after the dispatch observer and before file access', async t => {
  const f = await fixture(t);
  await assert.rejects(f.registry.call('write', { path: 'target', content: 'bad' }, signal(), {
    dispatched: () => f.manager.invalidate()
  }), /Authorization changed/);
  assert.deepEqual(await readdir(f.base), []);
});

test('File timeouts exclude approval waits and cancel execution; closing cancels pending approvals', async t => {
  // The budget leaves room for a real write under a loaded test run; the approval wait clearly exceeds it.
  const timeoutMs = 300;
  const f = await fixture(t, 'ask', timeoutMs);
  const pending = f.call('write', { path: 'approved', content: 'ok' });
  await until(() => f.manager.cards.length === 1);
  await new Promise(resolve => setTimeout(resolve, timeoutMs * 2));
  f.manager.reply('chat', f.manager.cards[0]!.id, 'once'); await pending;

  // Hold directory I/O until the execution signal expires, keeping the test independent of disk size.
  t.mock.method(FileSystem.prototype, 'directory', (_path: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (signal.aborted) reject(signal.reason);
  }));
  f.state.engine = new PermissionEngine([{ source: 'User', value: 'allow' }]);
  await assert.rejects(f.call('ls'), /timed out/);

  f.state.engine = new PermissionEngine([{ source: 'User', value: 'ask' }]);
  const waiting = f.call('write', { path: 'closed', content: 'bad' });
  const rejected = assert.rejects(waiting);
  await until(() => f.manager.cards.length === 1);
  await f.registry.close(); await rejected;
  assert.equal(f.manager.cards.length, 0);
  await assert.rejects(f.call('read', { path: 'approved' }), /closed/);
  await assert.rejects(readFile(join(f.base, 'closed')), { code: 'ENOENT' });
});

test('Built-in grep honors ignores, skips binary files, and terminates a running subprocess on close', async t => {
  const f = await fixture(t);
  await writeFile(join(f.base, '.gitignore'), '*.log\n');
  await writeFile(join(f.base, 'visible.txt'), 'needle\nneedle\n');
  await writeFile(join(f.base, 'hidden.log'), 'needle');
  await writeFile(join(f.base, 'binary'), Buffer.from('needle\0'));
  assert.match((await f.call('grep', { pattern: 'needle' })).text, /2 matching lines/);
  assert.match((await f.call('grep', { pattern: 'needle', limit: 1 })).text, /1 matching lines.*global match limit/);
  await assert.rejects(f.call('grep', { pattern: '[' }), /regex|unclosed/);

  // The search lifecycle is observed so closing happens while a real child is owned.
  const search = Ripgrep.prototype.search;
  let active: InstanceType<typeof Ripgrep> | undefined;
  t.mock.method(Ripgrep.prototype, 'search', function (this: InstanceType<typeof Ripgrep>, ...args: Parameters<typeof search>) {
    active = this;
    return search.apply(this, args);
  });
  const running = f.call('grep', { pattern: 'needle' });
  const rejected = assert.rejects(running, /cancelled|closed/i);
  await until(() => !!active && (active as unknown as { children: Set<unknown> }).children.size > 0);
  await f.registry.close(); await rejected;
  assert.equal((active as unknown as { children: Set<unknown> }).children.size, 0);
});

test('Built-in find honors ignores by default, lists them on request, and never lists .git metadata', async t => {
  const f = await fixture(t);
  await writeFile(join(f.base, '.gitignore'), 'build/\n*.log\n');
  await mkdir(join(f.base, 'build')); await mkdir(join(f.base, '.git'));
  await writeFile(join(f.base, 'visible.txt'), '');
  await writeFile(join(f.base, 'hidden.log'), '');
  await writeFile(join(f.base, 'build', 'output.txt'), '');
  await writeFile(join(f.base, '.git', 'config'), '');

  // Default listing omits ignored files and folders.
  const visible = (await f.call('find', { pattern: '*' })).text;
  assert.match(visible, /visible\.txt/);
  assert.doesNotMatch(visible, /hidden\.log|build\/output\.txt|\.git\/config/);

  // Opting in reveals ignored files, but .git metadata stays excluded.
  const all = (await f.call('find', { pattern: '*', includeIgnored: true })).text;
  assert.match(all, /hidden\.log/);
  assert.match(all, /build\/output\.txt/);
  assert.doesNotMatch(all, /\.git\/config/);
});

test('Read-only file tools skip default asks in every mode while writes and specific asks still prompt', async t => {
  for (const policy of ['ask', { '*': 'ask' }]) {
    const f = await fixture(t, policy);
    await writeFile(join(f.base, 'text'), 'needle');
    for (const mode of ['normal', 'auto', 'always'] as const) {
      const registry = new FileToolRegistry(f.base, f.manager.forTurn('chat', mode, () => mode,
        async () => assert.fail('Read-only calls need no review.')));
      const methods: string[] = [];
      const observer = { decision: (history: { method: string }) => { methods.push(history.method); } };

      // Every read-only tool dispatches without creating an approval card.
      try {
        assert.equal((await registry.call('read', { path: 'text' }, signal(), observer)).text, 'needle');
        await registry.call('grep', { pattern: 'needle' }, signal(), observer);
        await registry.call('find', { pattern: '*' }, signal(), observer);
        await registry.call('ls', {}, signal(), observer);
        assert.deepEqual(methods, ['read-only', 'read-only', 'read-only', 'read-only']);
        assert.equal(f.manager.cards.length, 0);
      } finally { await registry.close(); }
    }

    // Writes keep asking in Normal mode.
    const pending = f.call('write', { path: 'text', content: 'bad' });
    const rejected = assert.rejects(pending, PermissionError);
    await until(() => f.manager.cards.length === 1);
    f.manager.reply('chat', f.manager.cards[0]!.id, 'reject'); await rejected;
  }

  // A specific selector opts a read-only tool back into approval; denies still win.
  const f = await fixture(t, { '*': 'ask', '@builtin/read': 'ask', '@builtin/ls': 'deny' });
  const pending = f.call('read', { path: 'missing' });
  const rejected = assert.rejects(pending, PermissionError);
  await until(() => f.manager.cards.length === 1);
  f.manager.reply('chat', f.manager.cards[0]!.id, 'reject'); await rejected;
  await assert.rejects(f.call('ls'), /denies/);
});

test('Built-in files support Auto and Always without MCP acceptance while retaining explicit denies', async t => {
  const f = await fixture(t, { '*': 'ask', '@builtin/write': 'deny' });
  await writeFile(join(f.base, 'text'), 'hello');
  for (const mode of ['auto', 'always'] as const) {
    const authorizer: ToolAuthorizer = f.manager.forTurn('chat', mode, () => mode, async request => {
      assert.equal(request.source?.kind, 'builtin');
      return { risk: 'low', explanation: 'This reads a file in the workspace.' };
    });
    const registry = new FileToolRegistry(f.base, authorizer);
    try {
      assert.equal((await registry.call('read', { path: 'text' }, signal())).text, 'hello');
      await assert.rejects(registry.call('write', { path: 'text', content: 'bad' }, signal()), PermissionError);
      assert.equal(f.manager.cards.length, 0);
    } finally { await registry.close(); }
  }
});
