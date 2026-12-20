import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { settings } from './helpers';
import { legacyProfile } from '../src/profiles';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const contributions = manifest.contributes.configuration.properties;

test('Model profiles and the reviewer fallback use only the user catalog and save globally', async () => {
  const first = legacyProfile(settings), second = { ...first, id: 'second', model: 'second-model', endpointUrl: 'https://second.test/v1', apiMode: 'chatCompletions' as const };
  const inspected: Record<string, any> = {
    modelProfiles: { globalValue: [first, second], workspaceValue: [{ ...first, endpointUrl: 'https://project.test/v1' }] },
    defaultProfileId: { globalValue: 'second', workspaceValue: 'default' }
  };
  const writes: Array<{ key: string; target: number }> = [];
  const api = loadSettingsApi({
    get: (key: string, fallback: unknown) => inspected[key]?.workspaceValue ?? inspected[key]?.globalValue ?? fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default, ...inspected[key] }),
    update: async (key: string, _value: unknown, target: number) => { writes.push({ key, target }); }
  });
  assert.deepEqual(api.readSettings().modelProfiles, [first, second]);
  assert.equal(api.readSettings().defaultProfileId, 'second');
  assert.deepEqual(api.readReviewerSettings(), { model: 'second-model', endpointUrl: 'https://second.test/v1', apiMode: 'chatCompletions', reasoningEffort: '', timeoutSeconds: 30 });
  await api.saveSettings(api.readSettings());
  for (const key of ['modelProfiles', 'defaultProfileId']) {
    assert.equal(writes.find(write => write.key === key)!.target, 1);
    assert.equal(contributions[`aigent.${key}`].scope, 'application');
  }
  for (const invalid of [null, {}, '', 'invalid']) assert.throws(() => api.validateSettings({ ...settings, modelProfiles: invalid }));
  assert.throws(() => api.validateSettings({ ...settings, modelProfiles: [first], defaultProfileId: 'missing' }), /default/);
});

function loadSettingsApi(config: unknown): typeof import('../src/settings') {
  const vscode = {
    workspace: { getConfiguration: () => config, workspaceFolders: [], isTrusted: true },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 }
  };
  const code = buildSync({
    entryPoints: ['src/settings.ts'], bundle: true, platform: 'node', format: 'cjs',
    target: 'node20', external: ['vscode'], write: false
  }).outputFiles[0]!.text;
  const module = { exports: {} as any }, nativeRequire = createRequire(resolve('dist/extension.js'));
  new Function('require', 'module', 'exports', code)((name: string) => name === 'vscode' ? vscode : nativeRequire(name), module, module.exports);
  return module.exports;
}

test('Settings preserve scope authority, save permissions globally, and ignore project always mode', async () => {
  const inspected: Record<string, any> = {
    permission: {
      globalValue: { 'files/*': 'allow' }, workspaceValue: { 'files/write': 'ask' },
      workspaceFolderValue: { 'files/delete': 'deny' }
    },
    permissionMode: { globalValue: 'normal', workspaceValue: 'always' },
    model: { workspaceValue: 'project-model' }
  };
  const writes: Array<{ key: string; value: any; target: number }> = [];
  const config = {
    get: (key: string, fallback: unknown) => key === 'permission' ? 'allow' : key === 'permissionMode' ? 'always'
      : (settings as any)[key] ?? fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default, ...inspected[key] }),
    update: async (key: string, value: any, target: number) => { writes.push({ key, value, target }); }
  };
  const api = loadSettingsApi(config);
  assert.deepEqual(api.readSettings().permission, inspected.permission.globalValue);
  assert.equal(api.readSettings().permissionMode, 'normal');
  let state = api.readAuthorizationState();
  assert.equal(state.engine.evaluate('files', 'read', {}).action, 'allow');
  assert.equal(state.engine.evaluate('files', 'write', {}).action, 'ask');
  assert.equal(state.engine.evaluate('files', 'delete', {}).action, 'deny');
  assert.deepEqual(state.engine.evaluate('files', 'write', {}).trace.map(entry => entry.source), ['User', 'Workspace']);
  assert.equal(state.workspace, '(no workspace folder)');
  await api.saveSettings({ ...settings, permission: 'ask' });
  assert.equal(writes.find(write => write.key === 'permission')!.target, 1);
  assert.equal(writes.find(write => write.key === 'permissionMode')!.target, 1);
  assert.equal(writes.find(write => write.key === 'model')!.target, 2);
  inspected.permission.workspaceValue = { '*': { rules: [] } };
  state = api.readAuthorizationState();
  assert.match(state.diagnostics!, /Workspace/);
  assert.equal(state.engine.evaluate('files', 'read', {}).action, 'deny');
  // Invalid policy blocks tools while ordinary chat settings can still be read.
  assert.doesNotThrow(() => api.validateSettings(api.readSettings(), false));
  delete inspected.permission.workspaceValue;
  delete inspected.permission.workspaceFolderValue;
  inspected.permission.globalValue = null;
  assert.match(api.readAuthorizationState().diagnostics!, /User/);
  assert.throws(() => api.validateSettings({ ...settings, permission: null }), /aigent.permission/);
  delete inspected.permission.globalValue;
  delete inspected.permissionMode.globalValue;
  assert.equal(api.readSettings().permission, 'ask');
  assert.equal(api.readSettings().permissionMode, 'normal');
});

test('Remembering a mode updates only the user default and reports unavailable settings registration', async () => {
  const writes: Array<{ key: string; value: unknown; target: number }> = [];
  const config = {
    inspect: () => ({ defaultValue: 'normal', workspaceValue: 'always' }),
    update: async (key: string, value: unknown, target: number) => { writes.push({ key, value, target }); }
  };
  const api = loadSettingsApi(config);
  for (const mode of ['auto', 'normal'] as const) await api.savePermissionMode(mode);
  assert.deepEqual(writes, [
    { key: 'permissionMode', value: 'auto', target: 1 },
    { key: 'permissionMode', value: 'normal', target: 1 }
  ]);

  // An existing user value cannot stand in for missing VS Code registration.
  const stale = loadSettingsApi({ ...config, inspect: () => ({ globalValue: 'auto' }) });
  await assert.rejects(stale.savePermissionMode('auto'), /aigent.permissionMode.*Reload Window/);
  assert.equal(writes.length, 2);
});

test('Permission contributions declare both supported types and retain scalar and granular validation', () => {
  const permission = contributions['aigent.permission'];
  assert.deepEqual(permission.type, ['string', 'object']);
  assert.equal(permission.default, 'ask');
  assert.equal(contributions['aigent.permissionMode'].scope, 'application');

  const validate = new Ajv({ strict: false }).compile(permission);
  for (const value of ['allow', 'ask', 'deny', { '*': 'ask', 'files/read': {
    default: 'ask', rules: [{ arguments: { '/path': { glob: 'docs/*' } }, action: 'allow' }]
  } }]) assert.equal(validate(value), true, JSON.stringify(validate.errors));
  for (const value of [null, [], 'invalid', { '*': { rules: [] } }]) assert.equal(validate(value), false);
});

test('Bash executable overrides come only from user settings and have application scope', () => {
  const inspected: Record<string, any> = {
    'bash.windowsPath': { globalValue: 'C:/User/Git/bin/bash.exe', workspaceValue: 'C:/Repo/bash.exe' },
    'bash.linuxPath': { workspaceValue: '/repo/bash', workspaceFolderValue: '/folder/bash' }
  };
  const api = loadSettingsApi({ get: (_key: string, fallback: unknown) => fallback, inspect: (key: string) => inspected[key] });
  assert.deepEqual(api.readBashConfiguration(), { enabled: true, windowsPath: 'C:/User/Git/bin/bash.exe', linuxPath: '' });
  assert.equal(contributions['aigent.bash.windowsPath'].scope, 'application');
  assert.equal(contributions['aigent.bash.linuxPath'].scope, 'application');
  assert.equal(contributions['aigent.bash.enabled'].default, true);
  assert.match(api.readBashAvailability().status, /unavailable|Unavailable/);
});

test('Reviewer routing and defaults ignore project overrides and save only to user settings', async () => {
  const inspected: Record<string, any> = {
    endpointUrl: { globalValue: 'https://user.test/v1', workspaceValue: 'https://project.test/v1' },
    apiMode: { globalValue: 'chatCompletions', workspaceValue: 'responses' },
    model: { globalValue: 'user-chat-model', workspaceValue: 'project-chat-model' },
    reviewerModel: { globalValue: 'trusted-reviewer', workspaceValue: 'project-reviewer' },
    reviewerEndpointUrl: { workspaceValue: 'https://project-reviewer.test/v1' },
    reviewerApiMode: { workspaceValue: 'responses' },
    reviewerReasoningEffort: { globalValue: 'low', workspaceValue: 'xhigh' },
    reviewerTimeoutSeconds: { globalValue: 5, workspaceValue: 300 },
    permissionMode: { globalValue: 'auto', workspaceValue: 'always' }
  };
  const writes: Array<{ key: string; target: number }> = [];
  const api = loadSettingsApi({
    get: (key: string, fallback: unknown) => inspected[key]?.workspaceValue ?? inspected[key]?.globalValue ?? fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default, ...inspected[key] }),
    update: async (key: string, _value: unknown, target: number) => { writes.push({ key, target }); }
  });
  assert.equal(api.readSettings().reviewerModel, 'trusted-reviewer');
  assert.equal(api.readSettings().reviewerEndpointUrl, '');
  assert.equal(api.readSettings().permissionMode, 'auto');
  assert.deepEqual(api.readReviewerSettings(), { endpointUrl: 'https://user.test/v1', apiMode: 'chatCompletions', model: 'trusted-reviewer', reasoningEffort: 'low', timeoutSeconds: 5 });
  inspected.reviewerEndpointUrl.globalValue = 'https://independent.test/v1';
  inspected.reviewerApiMode.globalValue = 'responses';
  assert.equal(api.readReviewerSettings().endpointUrl, 'https://independent.test/v1');
  assert.equal(api.readReviewerSettings().apiMode, 'responses');
  const keys = ['reviewerModel', 'reviewerEndpointUrl', 'reviewerApiMode', 'reviewerReasoningEffort', 'reviewerTimeoutSeconds', 'reviewerPromptRisk'];
  await api.saveSettings({ ...settings, permissionMode: 'auto' });
  for (const key of keys) {
    assert.equal(writes.find(write => write.key === key)!.target, 1);
    assert.equal(contributions[`aigent.${key}`].scope, 'application');
  }
  for (const key of Object.keys(inspected)) delete inspected[key].globalValue;
  assert.deepEqual(api.readReviewerSettings(), { endpointUrl: 'https://api.openai.com/v1', apiMode: 'responses', model: 'gpt-4.1', reasoningEffort: '', timeoutSeconds: 30 });
  assert.equal(api.readSettings().reviewerModel, '');
  assert.equal(api.readReviewerSettings().model, 'gpt-4.1');
  inspected.reviewerModel.globalValue = '   ';
  assert.equal(api.readReviewerSettings().model, 'gpt-4.1');
  inspected.reviewerModel.globalValue = 'explicit-reviewer';
  assert.equal(api.readReviewerSettings().model, 'explicit-reviewer');
  for (const invalid of [{ reviewerTimeoutSeconds: 0 }, { reviewerTimeoutSeconds: 301 }, { reviewerTimeoutSeconds: '30' },
    { reviewerApiMode: 'unknown' }, { reviewerEndpointUrl: 'file:///bad' }, { reviewerModel: false },
    { reviewerReasoningEffort: 'two words' }, { reviewerReasoningEffort: 3 },
    { reviewerPromptRisk: 'low' }, { reviewerPromptRisk: 'med' }]) {
    assert.throws(() => api.validateSettings({ ...settings, ...invalid }));
    assert.doesNotThrow(() => api.validateSettings({ ...settings, ...invalid }, false));
  }

  // Effort is free text: blank keeps provider defaults and surrounding whitespace is dropped.
  assert.equal(api.validateSettings({ ...settings, reviewerReasoningEffort: '' }).reviewerReasoningEffort, '');
  assert.equal(api.validateSettings({ ...settings, reviewerReasoningEffort: '  high ' }).reviewerReasoningEffort, 'high');

  // Prompt risk accepts only medium or high and defaults to medium.
  assert.equal(api.validateSettings({ ...settings, reviewerPromptRisk: 'high' }).reviewerPromptRisk, 'high');
  assert.equal(api.readSettings().reviewerPromptRisk, 'medium');
});

test('A stale settings registry stops the entire save before writes and explains how to reload', async () => {
  for (const missing of ['permission', 'permissionMode', 'maxContextTokens']) {
    const writes: string[] = [];
    const api = loadSettingsApi({
      // Existing user values do not prove that a setting has been registered.
      inspect: (key: string) => key === missing ? { globalValue: 'allow' }
        : { defaultValue: contributions[`aigent.${key}`].default },
      update: async (key: string) => { writes.push(key); }
    });
    await assert.rejects(api.saveSettings(settings), error => {
      assert.match((error as Error).message, new RegExp(`aigent\\.${missing}`));
      assert.match((error as Error).message, /Developer: Reload Window/);
      return true;
    });
    assert.deepEqual(writes, []);
  }
});

test('Maximum context defaults to unset, validates whole positive tokens, and saves or clears', async () => {
  const writes: Array<{ key: string; value: unknown }> = [];
  const api = loadSettingsApi({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default }),
    update: async (key: string, value: unknown) => { writes.push({ key, value }); }
  });
  assert.equal(api.readSettings().maxContextTokens, null);
  const { maxContextTokens: _omitted, ...legacySettings } = settings;
  assert.equal(api.validateSettings(legacySettings).maxContextTokens, null);
  const validate = new Ajv({ strict: false }).compile(contributions['aigent.maxContextTokens']);
  for (const value of [null, 1, 65000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validate(value), true);
    assert.equal(api.validateSettings({ ...settings, maxContextTokens: value }).maxContextTokens, value);
  }
  for (const value of [0, -1, 1.5, '65000', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.equal(validate(value), false);
    assert.throws(() => api.validateSettings({ ...settings, maxContextTokens: value }), /Maximum context/);
  }
  await api.saveSettings({ ...settings, maxContextTokens: 65000 });
  await api.saveSettings({ ...settings, maxContextTokens: null });
  assert.deepEqual(writes.filter(write => write.key === 'maxContextTokens').map(write => write.value), [65000, null]);
});

test('Completion collapse defaults off, validates booleans, and saves both choices', async () => {
  const writes: Array<{ key: string; value: unknown }> = [];
  const api = loadSettingsApi({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default }),
    update: async (key: string, value: unknown) => { writes.push({ key, value }); }
  });
  assert.equal(api.readSettings().collapseDetailsOnComplete, false);
  const { collapseDetailsOnComplete: _omitted, ...legacySettings } = settings;
  assert.equal(api.validateSettings(legacySettings).collapseDetailsOnComplete, false);

  const validate = new Ajv({ strict: false }).compile(contributions['aigent.collapseDetailsOnComplete']);
  for (const value of [true, false]) {
    assert.equal(validate(value), true);
    await api.saveSettings({ ...settings, collapseDetailsOnComplete: value });
  }
  for (const value of [null, 'true', 0]) {
    assert.equal(validate(value), false);
    assert.throws(() => api.validateSettings({ ...settings, collapseDetailsOnComplete: value }), /collapseDetailsOnComplete/);
  }
  assert.deepEqual(writes.filter(write => write.key === 'collapseDetailsOnComplete').map(write => write.value), [true, false]);
});

test('Other-workspace chats default to shown, validate booleans, and save both choices', async () => {
  const writes: Array<{ key: string; value: unknown }> = [];
  const api = loadSettingsApi({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default }),
    update: async (key: string, value: unknown) => { writes.push({ key, value }); }
  });
  assert.equal(api.readSettings().showOtherWorkspaceChats, true);
  const { showOtherWorkspaceChats: _omitted, ...legacySettings } = settings;
  assert.equal(api.validateSettings(legacySettings).showOtherWorkspaceChats, true);

  const validate = new Ajv({ strict: false }).compile(contributions['aigent.showOtherWorkspaceChats']);
  for (const value of [false, true]) {
    assert.equal(validate(value), true);
    await api.saveSettings({ ...settings, showOtherWorkspaceChats: value });
  }
  for (const value of [null, 'false', 1]) {
    assert.equal(validate(value), false);
    assert.throws(() => api.validateSettings({ ...settings, showOtherWorkspaceChats: value }), /showOtherWorkspaceChats/);
  }
  assert.deepEqual(writes.filter(write => write.key === 'showOtherWorkspaceChats').map(write => write.value), [false, true]);
});

test('Display preferences save alone and reject other keys or non-booleans without writing', async () => {
  const writes: Array<{ key: string; value: unknown }> = [];
  const api = loadSettingsApi({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`]?.default }),
    update: async (key: string, value: unknown) => { writes.push({ key, value }); }
  });
  await api.saveDisplayPreferences({ expandDetails: true, collapseDetailsOnComplete: false, showOtherWorkspaceChats: false });
  assert.deepEqual(writes, [{ key: 'expandDetails', value: true }, { key: 'collapseDetailsOnComplete', value: false },
    { key: 'showOtherWorkspaceChats', value: false }]);

  writes.length = 0;
  for (const preferences of [{ expandDetails: true, model: 'other' }, { expandDetails: 'true' }, null, []]) {
    await assert.rejects(api.saveDisplayPreferences(preferences));
  }
  assert.deepEqual(writes, []);
});

test('Save errors explain a stale workbench registry while preserving unrelated failures', async () => {
  const stale = new Error('Unable to write to User Settings because aigent.permission is not a registered configuration.');
  const unrelated = new Error('Settings file is read only.');
  for (const failure of [stale, unrelated]) {
    const api = loadSettingsApi({
      inspect: (key: string) => ({ defaultValue: contributions[`aigent.${key}`].default }),
      update: async () => { throw failure; }
    });
    await assert.rejects(api.saveSettings(settings), error => {
      if (failure === unrelated) assert.equal(error, failure);
      else {
        assert.match((error as Error).message, /Developer: Reload Window/);
        assert.equal((error as Error).cause, stale);
      }
      return true;
    });
  }
});
