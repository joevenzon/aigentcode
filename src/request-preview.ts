import { apiUrl, requestBody } from './api';
import { portableContext } from './profiles';
import { conversationContext, JsonRecord, Session, Settings, ToolDefinition, Turn } from './types';

/** Longest string kept verbatim; longer data URLs are elided so previews stay readable. */
const MAX_DATA_URL_CHARS = 120;

/**
 * Applies a turn's recorded routing and effort to current settings, so the preview targets the model
 * the turn actually used. Generation controls that turns do not record, such as the system prompt and
 * temperature, come from the current configuration and the turn's profile when it still exists.
 */
export function settingsForTurn(settings: Settings, turn: Turn): Settings {
  const config = turn.modelConfig;
  if (!config) return settings;

  const profile = settings.modelProfiles.find(profile => profile.id === config.profileId);
  return { ...settings, ...(profile ?? {}), endpointUrl: config.endpointUrl, apiMode: config.apiMode,
    model: config.model, reasoningEffort: config.reasoningEffort };
}

/**
 * Lists the tool definitions a turn offered the model, using its recorded catalog and selection.
 * Built-ins found in `builtins` get their real schemas. MCP schemas are not stored with chats, so MCP
 * tools carry their recorded description and a placeholder schema; their names are returned in `unknownSchemas`.
 */
export function turnTools(turn: Turn, builtins: ToolDefinition[]): { tools: ToolDefinition[]; unknownSchemas: string[] } {
  const known = new Map(builtins.map(tool => [tool.name, tool]));
  const enabled = turn.enabledTools && new Set(turn.enabledTools);
  const offered = (turn.availableTools ?? []).filter(tool => !enabled || enabled.has(tool.name));
  const unknownSchemas: string[] = [];

  const tools = offered.map(option => {
    const builtin = known.get(option.name);
    if (builtin && option.group === 'Built-in tools') return builtin;

    unknownSchemas.push(option.name);
    return { name: option.name, description: option.description,
      parameters: { type: 'object', description: `(${option.group} input schema is not recorded in chat history)` } };
  });

  return { tools, unknownSchemas };
}

/** Replaces long data URLs, such as attached images, with a short marker that reports their size. */
function elideDataUrls(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith('data:') || value.length <= MAX_DATA_URL_CHARS) return value;
    const header = value.slice(0, value.indexOf(',') + 1 || 40);
    return `${header}… (${(value.length - header.length).toLocaleString()} characters omitted)`;
  }
  if (Array.isArray(value)) return value.map(elideDataUrls);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, elideDataUrls(item)]));
  }
  return value;
}

/**
 * Recreates the first model request sent for one user message and renders it as JSONC text.
 * The body covers the system prompt, the saved workspace instructions, earlier history adapted for
 * the turn's model, the message itself, tool definitions, and reasoning options. Later requests in the
 * same turn append this turn's tool calls and results. `builtins` supplies the static built-in tool
 * definitions, whose schemas are reproduced exactly. Throws when the turn does not exist.
 */
export function renderRequestPreview(session: Session, turnId: string, settings: Settings,
  builtins: ToolDefinition[]): string {
  const index = session.turns.findIndex(turn => turn.id === turnId);
  if (index < 0) throw new Error('Message not found in this chat.');
  const turn = session.turns[index]!;
  const effective = settingsForTurn(settings, turn);

  // Rebuild the history the agent sent: earlier turns adapted for this model, then this message alone.
  const turns = session.turns.slice(0, index + 1).map((previous, position) => ({ ...previous,
    context: position === index ? [] : turn.modelConfig
      ? portableContext(previous.context, previous.modelConfig, turn.modelConfig) : previous.context }));
  const input = conversationContext({ ...session, turns });

  // Build the body with the same serializer as live requests.
  const { tools, unknownSchemas } = turnTools(turn, builtins);
  const body = elideDataUrls(requestBody(effective, input, tools));

  // Explain where each part comes from and which parts are approximations.
  let url: string;
  try { url = apiUrl(effective.endpointUrl, effective.apiMode); } catch { url = effective.endpointUrl; }
  const notes = [
    `Recreated request for message ${index + 1} of "${session.title}"`,
    `POST ${url}`,
    'Headers: Content-Type: application/json; Authorization: Bearer <redacted>',
    `Model: ${effective.model} (${effective.apiMode === 'responses' ? 'Responses' : 'Chat Completions'})`
      + (turn.modelConfig ? `, profile "${turn.modelConfig.profileName}"` : ''),
    session.workspaceInstructions
      ? `Workspace instructions: ${session.workspaceInstructions.path} (sent as the first user message)`
      : 'Workspace instructions: none saved with this chat',
    'System prompt and temperature reflect current settings; they are not recorded per message.',
    'This is the first request of the turn. Later requests append the turn\'s tool calls and results.',
    ...(turn.availableTools ? [] : ['This message predates tool recording, so its tool list is unknown.']),
    ...(unknownSchemas.length ? [`Input schemas not recorded for: ${unknownSchemas.join(', ')}`] : []),
    'Image data is abbreviated.'
  ];

  return `${notes.map(line => `// ${line}`).join('\n')}\n${JSON.stringify(body as JsonRecord, null, 2)}\n`;
}
