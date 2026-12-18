import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderRequestPreview, settingsForTurn, turnTools } from '../src/request-preview';
import { Session, ToolDefinition, Turn, zeroUsage } from '../src/types';
import { png, settings } from './helpers';

const builtin: ToolDefinition = { name: 'bash', description: 'Run Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } };

/** Builds a completed turn with optional overrides for the fields a test cares about. */
function turn(id: string, text: string, overrides: Partial<Turn> = {}): Turn {
  return { id, text, images: [], createdAt: '2026-01-01T00:00:00.000Z', parts: [], context: [],
    usage: zeroUsage(), status: 'complete', ...overrides };
}

/** Parses the JSON body that follows the comment header of a preview. */
function body(preview: string): any {
  return JSON.parse(preview.split('\n').filter(line => !line.startsWith('//')).join('\n'));
}

test('Request previews include system prompt, workspace instructions, earlier history, and only the selected message', () => {
  const first = turn('t1', 'First question', { context: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First answer', annotations: [] }] }] });
  const second = turn('t2', 'Second question', { images: [{ id: 'i', name: 'pixel', dataUrl: png + 'A'.repeat(200) }],
    context: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Not yet sent', annotations: [] }] }] });
  const session: Session = { version: 1, id: 's', title: 'Chat', createdAt: '', updatedAt: '', turns: [first, second],
    workspaceInstructions: { path: 'AGENTS.md', text: 'Comment your code.' } };

  // Responses mode carries the system prompt as instructions and history as input items.
  const preview = renderRequestPreview(session, 't2', settings, [builtin]);
  const request = body(preview);
  assert.equal(request.instructions, 'Test instructions');
  assert.equal(request.input[0].content[0].text, 'Workspace instructions (AGENTS.md):\n\nComment your code.');
  assert.deepEqual(request.input.map((item: any) => item.content[0].text),
    [request.input[0].content[0].text, 'First question', 'First answer', 'Second question']);
  assert.match(request.input[3].content[1].image_url, /^data:image\/png;base64,… \(\d+ characters omitted\)$/);
  assert.match(preview, /^\/\/ POST https:\/\/example\.test\/v1\/responses$/m);
  assert.doesNotMatch(preview, /Not yet sent/);

  // Chat Completions mode carries the system prompt as the first message.
  const chat = body(renderRequestPreview(session, 't1', { ...settings, apiMode: 'chatCompletions' }, [builtin]));
  assert.deepEqual(chat.messages[0], { role: 'system', content: 'Test instructions' });
  assert.equal(chat.messages.length, 3);

  assert.throws(() => renderRequestPreview(session, 'missing', settings, [builtin]), /Message not found/);
});

test('Request previews use recorded routing and tool selections', () => {
  const recorded = turn('t', 'Hi', {
    modelConfig: { profileId: 'gone', profileName: 'Old', credentialId: 'c', endpointUrl: 'https://other.test/v1',
      apiMode: 'chatCompletions', model: 'recorded-model', reasoningEffort: 'high' },
    enabledTools: ['bash', 'mcp_tool'],
    availableTools: [
      { name: 'bash', label: 'bash', group: 'Built-in tools', description: 'Run Bash' },
      { name: 'read', label: 'read', group: 'Built-in tools', description: 'Read' },
      { name: 'mcp_tool', label: 'tool', group: 'MCP / server', description: 'Remote tool' }] });

  const effective = settingsForTurn(settings, recorded);
  assert.equal(effective.model, 'recorded-model'); assert.equal(effective.apiMode, 'chatCompletions');
  assert.equal(effective.reasoningEffort, 'high');

  // Unselected tools are left out; MCP tools are listed with a placeholder schema.
  const { tools, unknownSchemas } = turnTools(recorded, [builtin]);
  assert.deepEqual(tools.map(tool => tool.name), ['bash', 'mcp_tool']);
  assert.equal(tools[0], builtin);
  assert.deepEqual(unknownSchemas, ['mcp_tool']);
});
