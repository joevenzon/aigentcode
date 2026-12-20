import { ContextItem, JsonRecord, Settings } from '../src/types';
export const settings: Settings = {
  modelProfiles: [], defaultProfileId: 'default',
  endpointUrl: 'https://example.test/v1', apiMode: 'responses', model: 'test-model', temperature: null,
  maxContextTokens: null,
  reasoningEffort: 'medium', reasoningSummary: true, expandDetails: false, maxIterations: 10,
  collapseDetailsOnComplete: false, showOtherWorkspaceChats: true,
  requestTimeoutSeconds: 30, maxToolResultChars: 20000, systemPrompt: 'Test instructions', mcpServers: {},
  permission: 'ask', permissionMode: 'normal',
  reviewerModel: '', reviewerEndpointUrl: '', reviewerApiMode: 'inherit', reviewerReasoningEffort: '', reviewerTimeoutSeconds: 30, reviewerPromptRisk: 'medium'
};
export const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=';
export function sse(events: (JsonRecord | string)[], chunkSize = 11): Response {
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) controller.enqueue(bytes.slice(offset, offset + chunkSize));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
export const outputMessage = (text: string): ContextItem => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
