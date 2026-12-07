import type { MessageAnchor } from '../types.ts';
import type { ImUserBridgeEngine } from '../bridge/engine.ts';
import { BridgeProtocolError } from '../bridge/errors.ts';
import type { OpenLarkClient } from '../openlark/client.ts';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AdditionalMcpToolContext {
  args: Record<string, unknown>;
  client: OpenLarkClient;
  engine: ImUserBridgeEngine;
}

export interface AdditionalMcpTool {
  definition: McpToolDefinition;
  execute(context: AdditionalMcpToolContext): Promise<unknown>;
}

type JsonObject = Record<string, unknown>;

const ANCHOR_SCHEMA: JsonObject = {
  type: 'object',
  description: 'High-confidence message anchor used for read-only ID resolution.',
  properties: {
    createTimeMs: { type: ['number', 'string'] },
    timestampMs: { type: ['number', 'string'] },
    createdAt: { type: ['number', 'string'] },
    senderName: { type: 'string' },
    senderId: { type: 'string' },
    senderOpenId: { type: 'string' },
    textSnippet: { type: 'string' },
    text: { type: 'string' },
    openMessageId: { type: 'string' },
  },
  additionalProperties: false,
};

const MAIL_RECIPIENT_ITEM_SCHEMA: JsonObject = {
  type: 'object',
  properties: {
    address: { type: 'string', format: 'email', maxLength: 320 },
    name: { type: 'string', maxLength: 200 },
  },
  required: ['address'],
  additionalProperties: false,
};

const MESSAGE_RESOLUTION_PROPERTIES: JsonObject = {
  messageId: {
    type: 'string',
    minLength: 1,
    description: 'Numeric messageId or om_... openMessageId.',
  },
  chatId: {
    type: 'string',
    description: 'Conversation ID required for anchored om_... resolution.',
  },
  messageAnchor: ANCHOR_SCHEMA,
};

const CURSOR_PROPERTIES: JsonObject = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  cursor: { type: 'string', description: 'Opaque pagination cursor returned by Open Lark.' },
};

function objectSchema(properties: JsonObject, required: string[] = []): JsonObject {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function readTool(
  name: string,
  description: string,
  inputSchema: JsonObject,
  execute: AdditionalMcpTool['execute'],
): AdditionalMcpTool {
  return { definition: { name, description, inputSchema }, execute };
}

function writeTool(
  name: string,
  description: string,
  properties: JsonObject,
  required: string[],
  execute: AdditionalMcpTool['execute'],
): AdditionalMcpTool {
  const schema = objectSchema(
    {
      ...properties,
      confirm: {
        const: true,
        description: 'Must be true only after the user has explicitly approved this write.',
      },
    },
    [...required, 'confirm'],
  );
  return {
    definition: {
      name,
      description: `${description} Requires confirm=true after explicit user approval.`,
      inputSchema: schema,
    },
    async execute(context) {
      if (context.args.confirm !== true) {
        throw new BridgeProtocolError(
          400,
          'confirmation_required',
          'Set confirm=true only after the user explicitly approves this write.',
        );
      }
      return execute(context);
    },
  };
}

function requiredString(
  args: JsonObject,
  key: string,
  opts?: { allowEmpty?: boolean; maxLength?: number; rejectControls?: boolean },
): string {
  const value = args[key];
  const maxLength = opts?.maxLength ?? 16_384;
  if (
    typeof value !== 'string' ||
    (!opts?.allowEmpty && !value.trim()) ||
    value.length > maxLength ||
    (opts?.rejectControls && /[\r\n\x00]/.test(value))
  ) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is invalid.`);
  }
  return value.trim();
}

function optionalString(
  args: JsonObject,
  key: string,
  opts?: { allowEmpty?: boolean; maxLength?: number; rejectControls?: boolean },
): string | undefined {
  if (args[key] === undefined) return undefined;
  return requiredString(args, key, opts);
}

function optionalRawString(
  args: JsonObject,
  key: string,
  opts?: { maxLength?: number },
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > (opts?.maxLength ?? 16_384)) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is invalid.`);
  }
  return value;
}

function optionalInteger(
  args: JsonObject,
  key: string,
  min: number,
  max: number,
  fallback?: number,
): number | undefined {
  const raw = args[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new BridgeProtocolError(
      400,
      'invalid_tool_arguments',
      `${key} must be an integer between ${min} and ${max}.`,
    );
  }
  return raw;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} must be boolean.`);
  }
  return raw;
}

function optionalTime(args: JsonObject, key: string): string | number | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim() && raw.length <= 128) return raw.trim();
  throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is invalid.`);
}

function unixSeconds(args: JsonObject, key: string): number | undefined {
  const raw = optionalTime(args, key);
  if (raw === undefined) return undefined;
  let value: number;
  if (typeof raw === 'number') value = raw;
  else if (/^\d+$/.test(raw)) value = Number(raw);
  else value = Date.parse(raw) / 1000;
  if (!Number.isFinite(value) || value < 0) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is invalid.`);
  }
  return Math.floor(value > 100_000_000_000 ? value / 1000 : value);
}

function stringArray(args: JsonObject, key: string, opts?: { required?: boolean; maxItems?: number }): string[] | undefined {
  const raw = args[key];
  if (raw === undefined) {
    if (opts?.required) {
      throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is required.`);
    }
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > (opts?.maxItems ?? 50) || (opts?.required && raw.length === 0)) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} must be a bounded string array.`);
  }
  return raw.map(item => {
    if (typeof item !== 'string' || !item.trim() || item.length > 2_048 || /[\x00-\x1f\x7f]/.test(item)) {
      throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} contains an invalid value.`);
    }
    return item.trim();
  });
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

function requiredIsoTime(args: JsonObject, key: string, opts?: { allowDate?: boolean }): string {
  const value = requiredString(args, key, { maxLength: 64 });
  if (
    !(ISO_DATE_TIME_RE.test(value) || (opts?.allowDate && ISO_DATE_RE.test(value))) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new BridgeProtocolError(
      400,
      'invalid_tool_arguments',
      `${key} must be an ISO ${opts?.allowDate ? 'date or ' : ''}datetime with a timezone.`,
    );
  }
  return value;
}

function optionalIsoTime(args: JsonObject, key: string, opts?: { allowDate?: boolean }): string | undefined {
  return args[key] === undefined ? undefined : requiredIsoTime(args, key, opts);
}

function isoRange(
  args: JsonObject,
  startKey: string,
  endKey: string,
  opts?: { required?: boolean; maxDays?: number; allowDate?: boolean },
): { start?: string; end?: string } {
  if (args[startKey] === undefined && args[endKey] === undefined && !opts?.required) return {};
  const allowDate = opts?.allowDate !== false;
  const start = requiredIsoTime(args, startKey, { allowDate });
  const end = requiredIsoTime(args, endKey, { allowDate });
  const durationMs = Date.parse(end) - Date.parse(start);
  if (
    durationMs <= 0 ||
    (opts?.maxDays !== undefined && durationMs > opts.maxDays * 86_400_000)
  ) {
    throw new BridgeProtocolError(
      400,
      'invalid_tool_arguments',
      `${endKey} must be after ${startKey}${opts?.maxDays ? ` and within ${opts.maxDays} days` : ''}.`,
    );
  }
  return { start, end };
}

function numericIdArray(
  args: JsonObject,
  key: string,
  opts?: { required?: boolean; maxItems?: number },
): string[] | undefined {
  const values = stringArray(args, key, opts);
  if (values?.some(value => !/^\d+$/.test(value))) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} must contain numeric IDs.`);
  }
  return values;
}

function emailArray(args: JsonObject, key: string): string[] | undefined {
  const values = stringArray(args, key);
  if (values?.some(value => value.length > 320 || !EMAIL_RE.test(value))) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} contains an invalid email address.`);
  }
  return values;
}

function mailRecipients(
  args: JsonObject,
  key: string,
  opts?: { required?: boolean },
): Array<{ address: string; name?: string }> | undefined {
  const raw = args[key];
  if (raw === undefined) {
    if (opts?.required) {
      throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} is required.`);
    }
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > 50 || (opts?.required && raw.length === 0)) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} must be a bounded recipient array.`);
  }
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} recipients must be objects.`);
    }
    const recipient = item as JsonObject;
    const address = requiredString(recipient, 'address', { maxLength: 320, rejectControls: true });
    const name = optionalString(recipient, 'name', { maxLength: 200, rejectControls: true });
    if (!EMAIL_RE.test(address)) {
      throw new BridgeProtocolError(400, 'invalid_tool_arguments', `${key} contains an invalid address.`);
    }
    return { address, ...(name ? { name } : {}) };
  });
}

function plainTextToHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>');
}

function anchorFrom(args: JsonObject): MessageAnchor | undefined {
  const raw = args.messageAnchor;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'messageAnchor must be an object.');
  }
  return raw as MessageAnchor;
}

async function resolveMessageId(context: AdditionalMcpToolContext): Promise<string> {
  const messageId = requiredString(context.args, 'messageId');
  const chatId = optionalString(context.args, 'chatId');
  const feedId = chatId ? (await context.engine.resolveConversation(chatId)).feedId : undefined;
  const resolved = await context.engine.resolveMessageId({
    messageId,
    feedId,
    anchor: anchorFrom(context.args),
  });
  if (!resolved) {
    throw new BridgeProtocolError(404, 'message_not_found', 'The target message could not be resolved.');
  }
  return resolved;
}

async function optionalFeedId(context: AdditionalMcpToolContext): Promise<string | undefined> {
  const chatId = optionalString(context.args, 'chatId');
  return chatId ? (await context.engine.resolveConversation(chatId)).feedId : undefined;
}

function requiredDocumentUrl(args: JsonObject): string {
  const url = requiredString(args, 'url', { maxLength: 8_192 });
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'url must be a valid document URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'Document URL must use HTTP or HTTPS.');
  }
  return url;
}

function apiPath(prefix: string, id: string): string {
  return `${prefix}${encodeURIComponent(id)}`;
}

const tools: AdditionalMcpTool[] = [
  readTool(
    'open_lark_list_conversations',
    'List visible Open Lark conversations without changing read or unread state.',
    objectSchema({
      ...CURSOR_PROPERTIES,
      query: { type: 'string', description: 'Optional conversation name filter.' },
    }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/conversations',
      query: {
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
        q: optionalString(args, 'query'),
      },
    }),
  ),
  readTool(
    'open_lark_get_message',
    'Get full details for one message using read-only GET /agent/v1/messages/:messageId.',
    objectSchema(MESSAGE_RESOLUTION_PROPERTIES, ['messageId']),
    async context => context.client.apiGet({
      path: apiPath('/agent/v1/messages/', await resolveMessageId(context)),
    }),
  ),
  readTool(
    'open_lark_get_thread',
    'Read the message flow of the thread containing a message; never updates thread read position.',
    objectSchema({
      ...MESSAGE_RESOLUTION_PROPERTIES,
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      beforePosition: { type: 'string', description: 'Return thread messages before this position.' },
    }, ['messageId']),
    async context => context.client.apiGet({
      path: `${apiPath('/agent/v1/messages/', await resolveMessageId(context))}/thread`,
      query: {
        limit: optionalInteger(context.args, 'limit', 1, 100, 50),
        beforePosition: optionalString(context.args, 'beforePosition'),
      },
    }),
  ),
  readTool(
    'open_lark_get_message_context',
    'Read bounded surrounding context for a message without marking it read.',
    objectSchema({
      ...MESSAGE_RESOLUTION_PROPERTIES,
      before: { type: 'integer', minimum: 0, maximum: 50 },
      after: { type: 'integer', minimum: 0, maximum: 50 },
    }, ['messageId']),
    async context => context.client.apiGet({
      path: `${apiPath('/agent/v1/messages/', await resolveMessageId(context))}/context`,
      query: {
        before: optionalInteger(context.args, 'before', 0, 50),
        after: optionalInteger(context.args, 'after', 0, 50),
      },
    }),
  ),
  writeTool(
    'open_lark_remove_reaction',
    'Remove one emoji reaction from a message.',
    { ...MESSAGE_RESOLUTION_PROPERTIES, emoji: { type: 'string', minLength: 1, maxLength: 64 } },
    ['messageId', 'emoji'],
    async context => context.engine.react({
      platform: 'lark',
      action: 'remove',
      messageId: requiredString(context.args, 'messageId'),
      emoji: requiredString(context.args, 'emoji', { maxLength: 64 }),
      ...(optionalString(context.args, 'chatId') ? { chatId: optionalString(context.args, 'chatId') } : {}),
      ...(anchorFrom(context.args) ? { messageAnchor: anchorFrom(context.args) } : {}),
    }),
  ),
  readTool(
    'open_lark_search',
    'Run a read-only general search, or in-chat search when chatId is supplied.',
    objectSchema({
      query: { type: 'string', minLength: 1 },
      chatId: { type: 'string' },
      ...CURSOR_PROPERTIES,
    }, ['query']),
    async context => {
      const query = requiredString(context.args, 'query', { maxLength: 2_048 });
      const feedId = await optionalFeedId(context);
      return context.client.apiGet({
        path: feedId ? '/agent/v1/search/in-chat' : '/agent/v1/search',
        query: {
          q: query,
          feedId,
          limit: optionalInteger(context.args, 'limit', 1, 100, feedId ? 30 : 20),
          cursor: optionalString(context.args, 'cursor'),
        },
      });
    },
  ),
  readTool(
    'open_lark_search_messages',
    'Search messages with optional conversation, Unix-time window, all-history and cursor filters (read-only POST /search/page).',
    objectSchema({
      query: { type: 'string', description: 'May be empty when a time window is supplied.' },
      chatId: { type: 'string' },
      startTime: { type: ['number', 'string'], description: 'Unix seconds/ms or ISO timestamp.' },
      endTime: { type: ['number', 'string'], description: 'Unix seconds/ms or ISO timestamp.' },
      allHistory: { type: 'boolean', default: true },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
      cursor: { type: 'string' },
    }),
    async context => {
      const startTime = unixSeconds(context.args, 'startTime');
      const endTime = unixSeconds(context.args, 'endTime');
      if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
        throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'startTime must not exceed endTime.');
      }
      return context.client.apiPost({
        path: '/agent/v1/search/page',
        body: {
          tab: 'messages',
          query: context.args.query === undefined
            ? ''
            : requiredString(context.args, 'query', { allowEmpty: true, maxLength: 2_048 }),
          feedId: await optionalFeedId(context),
          startTime,
          endTime,
          allHistory: optionalBoolean(context.args, 'allHistory') ?? true,
          limit: optionalInteger(context.args, 'limit', 1, 50, 50),
          cursor: optionalString(context.args, 'cursor'),
        },
      });
    },
  ),
  readTool(
    'open_lark_search_people',
    'Search people through the read-only Open Lark people search route.',
    objectSchema({ query: { type: 'string', minLength: 1 }, ...CURSOR_PROPERTIES }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/search/people',
      query: {
        q: requiredString(args, 'query', { maxLength: 2_048 }),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_search_documents',
    'Search documents through read-only GET /agent/v1/search/documents.',
    objectSchema({ query: { type: 'string', minLength: 1 }, ...CURSOR_PROPERTIES }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/search/documents',
      query: {
        q: requiredString(args, 'query', { maxLength: 2_048 }),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_read_document',
    'Read document, wiki, sheet, or bitable content by its document URL.',
    objectSchema({ url: { type: 'string', format: 'uri' } }, ['url']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/documents/read',
      query: { url: requiredDocumentUrl(args) },
    }),
  ),
  readTool(
    'open_lark_list_recent_documents',
    'List recently accessible documents without modifying their state.',
    objectSchema(CURSOR_PROPERTIES),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/documents/recent',
      query: {
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_list_document_comments',
    'List comments for a document identified by URL.',
    objectSchema({ url: { type: 'string', format: 'uri' }, ...CURSOR_PROPERTIES }, ['url']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/documents/comments',
      query: {
        url: requiredDocumentUrl(args),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  writeTool(
    'open_lark_add_document_comment',
    'Add a text comment to a document URL.',
    {
      url: { type: 'string', format: 'uri' },
      content: { type: 'string', minLength: 1, maxLength: 20000 },
    },
    ['url', 'content'],
    async ({ client, args }) => client.apiPost({
      path: '/agent/v1/documents/comments',
      body: {
        url: requiredDocumentUrl(args),
        content: requiredString(args, 'content', { maxLength: 20_000 }),
      },
    }),
  ),
  readTool(
    'open_lark_list_calendars',
    'List calendars visible to the configured Open Lark user.',
    objectSchema(CURSOR_PROPERTIES),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/calendars',
      query: {
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_get_calendar_week',
    'Read an account-scoped calendar range using an explicit ISO start/end of at most 62 days.',
    objectSchema({
      start: { type: 'string', description: 'ISO date or timezone-qualified datetime.' },
      end: { type: 'string', description: 'ISO date or timezone-qualified datetime.' },
    }, ['start', 'end']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/week',
      query: isoRange(args, 'start', 'end', { required: true, maxDays: 62 }),
    }),
  ),
  readTool(
    'open_lark_search_calendar',
    'Search calendar events with q (1..200 chars) and an optional ISO start/end window.',
    objectSchema({
      query: { type: 'string', minLength: 1, maxLength: 200 },
      start: { type: 'string' },
      end: { type: 'string' },
    }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/search',
      query: {
        q: requiredString(args, 'query', { maxLength: 200 }),
        ...isoRange(args, 'start', 'end'),
      },
    }),
  ),
  readTool(
    'open_lark_get_calendar_event',
    'Read one calendar event by event ID.',
    objectSchema({ eventId: { type: 'string', minLength: 1 }, calendarId: { type: 'string' } }, ['eventId']),
    async ({ client, args }) => client.apiGet({
      path: apiPath('/agent/v1/calendar/event/', requiredString(args, 'eventId')),
      query: { calendarId: optionalString(args, 'calendarId') },
    }),
  ),
  readTool(
    'open_lark_get_free_busy',
    'Read free/busy for 1..20 numeric user IDs over a required ISO window of at most 14 days.',
    objectSchema({
      start: { type: 'string' },
      end: { type: 'string' },
      userIds: {
        type: 'array',
        items: { type: 'string', pattern: '^\\d+$' },
        minItems: 1,
        maxItems: 20,
      },
    }, ['start', 'end', 'userIds']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/free-busy',
      query: {
        ...isoRange(args, 'start', 'end', { required: true, maxDays: 14 }),
        userIds: numericIdArray(args, 'userIds', { required: true, maxItems: 20 })?.join(','),
      },
    }),
  ),
  writeTool(
    'open_lark_create_calendar_event',
    'Create one calendar event using the exact Open Lark calendar event contract.',
    {
      calendarId: { type: 'string', minLength: 1 },
      title: { type: 'string', minLength: 1, maxLength: 500 },
      startAt: { type: 'string', description: 'ISO datetime with timezone.' },
      endAt: { type: 'string', description: 'ISO datetime with timezone.' },
      description: { type: 'string', maxLength: 4000 },
      location: { type: 'string', maxLength: 500 },
      attendeeUserIds: {
        type: 'array',
        items: { type: 'string', pattern: '^\\d+$' },
        maxItems: 50,
      },
      attendeeEmails: { type: 'array', items: { type: 'string', format: 'email' }, maxItems: 50 },
    },
    ['calendarId', 'title', 'startAt', 'endAt'],
    async ({ client, args }) => {
      const range = isoRange(args, 'startAt', 'endAt', { required: true, allowDate: false });
      return client.apiPost({
        path: '/agent/v1/calendar/events',
        body: {
          calendarId: requiredString(args, 'calendarId'),
          title: requiredString(args, 'title', { maxLength: 500 }),
          startAt: range.start,
          endAt: range.end,
          description: optionalString(args, 'description', { allowEmpty: true, maxLength: 4_000 }),
          location: optionalString(args, 'location', { maxLength: 500 }),
          attendeeUserIds: numericIdArray(args, 'attendeeUserIds'),
          attendeeEmails: emailArray(args, 'attendeeEmails'),
        },
      });
    },
  ),
  readTool(
    'open_lark_list_mail_threads',
    'List mail threads without sending or marking messages read.',
    objectSchema(CURSOR_PROPERTIES),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/mail/threads',
      query: {
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_search_mail',
    'Search mail through read-only GET /agent/v1/mail/search.',
    objectSchema({ query: { type: 'string', minLength: 1 }, ...CURSOR_PROPERTIES }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/mail/search',
      query: {
        q: requiredString(args, 'query', { maxLength: 2_048 }),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_get_mail_thread',
    'Read one mail thread by thread ID.',
    objectSchema({ threadId: { type: 'string', minLength: 1 } }, ['threadId']),
    async ({ client, args }) => client.apiGet({
      path: apiPath('/agent/v1/mail/threads/', requiredString(args, 'threadId')),
    }),
  ),
  readTool(
    'open_lark_get_mail_message',
    'Read one mail message by message ID.',
    objectSchema({ messageId: { type: 'string', minLength: 1 } }, ['messageId']),
    async ({ client, args }) => client.apiGet({
      path: apiPath('/agent/v1/mail/messages/', requiredString(args, 'messageId')),
    }),
  ),
  writeTool(
    'open_lark_create_mail_draft',
    'Create a mail draft only; recipients are {address, name?} objects and this tool cannot deliver mail.',
    {
      to: {
        type: 'array',
        items: MAIL_RECIPIENT_ITEM_SCHEMA,
        minItems: 1,
        maxItems: 50,
      },
      cc: {
        type: 'array',
        items: MAIL_RECIPIENT_ITEM_SCHEMA,
        maxItems: 50,
      },
      bcc: {
        type: 'array',
        items: MAIL_RECIPIENT_ITEM_SCHEMA,
        maxItems: 50,
      },
      subject: { type: 'string', maxLength: 998 },
      text: { type: 'string', maxLength: 262144 },
      html: { type: 'string', maxLength: 262144 },
      threadId: { type: 'string' },
    },
    ['to', 'subject'],
    async ({ client, args }) => {
      const htmlInput = optionalRawString(args, 'html', { maxLength: 262_144 });
      const textInput = optionalRawString(args, 'text', { maxLength: 262_144 });
      const html = htmlInput !== undefined
        ? htmlInput
        : textInput !== undefined ? plainTextToHtml(textInput) : undefined;
      return client.apiPost({
        path: '/agent/v1/mail/drafts',
        body: {
          to: mailRecipients(args, 'to', { required: true }),
          cc: mailRecipients(args, 'cc'),
          bcc: mailRecipients(args, 'bcc'),
          subject: requiredString(args, 'subject', {
            allowEmpty: true,
            maxLength: 998,
            rejectControls: true,
          }),
          html,
          threadId: optionalString(args, 'threadId'),
        },
      });
    },
  ),
  readTool(
    'open_lark_list_todos',
    'List Open Lark todos with the count query used by the service.',
    objectSchema({ count: { type: 'integer', minimum: 1, maximum: 100, default: 20 } }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/todos',
      query: { count: optionalInteger(args, 'count', 1, 100, 20) },
    }),
  ),
  readTool(
    'open_lark_search_todos',
    'Search todos through read-only GET /agent/v1/todos/search.',
    objectSchema({ query: { type: 'string', minLength: 1 }, ...CURSOR_PROPERTIES }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/todos/search',
      query: {
        q: requiredString(args, 'query', { maxLength: 2_048 }),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  readTool(
    'open_lark_get_todo',
    'Read one todo detail by GUID.',
    objectSchema({ guid: { type: 'string', minLength: 1 } }, ['guid']),
    async ({ client, args }) => client.apiGet({
      path: `${apiPath('/agent/v1/todos/', requiredString(args, 'guid'))}/detail`,
    }),
  ),
  writeTool(
    'open_lark_create_todo',
    'Create a todo through the Open Lark compose route.',
    {
      summary: { type: 'string', minLength: 1, maxLength: 2000 },
      description: { type: 'string', maxLength: 10000 },
      dueAt: { type: 'string', description: 'ISO datetime with timezone offset.' },
      assigneeIds: {
        type: 'array',
        items: { type: 'string', pattern: '^\\d+$' },
        maxItems: 50,
      },
    },
    ['summary'],
    async ({ client, args }) => client.apiPost({
      path: '/agent/v1/todos/compose',
      body: {
        summary: requiredString(args, 'summary', { maxLength: 2_000 }),
        description: optionalString(args, 'description', { allowEmpty: true, maxLength: 10_000 }),
        dueAt: optionalIsoTime(args, 'dueAt'),
        assigneeIds: numericIdArray(args, 'assigneeIds'),
      },
    }),
  ),
  writeTool(
    'open_lark_complete_todo',
    'Mark one todo complete by GUID with explicit completed and scope fields.',
    {
      guid: { type: 'string', minLength: 1 },
      completed: { type: 'boolean', default: true },
      scope: { type: 'string', enum: ['all', 'self', 'assignee'], default: 'all' },
      assigneeId: {
        type: 'string',
        pattern: '^\\d+$',
        description: 'Required numeric assignee ID when scope is "assignee".',
      },
    },
    ['guid'],
    async ({ client, args }) => {
      const scope = optionalString(args, 'scope') ?? 'all';
      if (scope !== 'all' && scope !== 'self' && scope !== 'assignee') {
        throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'scope must be all, self, or assignee.');
      }
      const assigneeId = optionalString(args, 'assigneeId');
      if (assigneeId !== undefined && !/^\d+$/.test(assigneeId)) {
        throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'assigneeId must be a numeric ID.');
      }
      if (scope === 'assignee' && !assigneeId) {
        throw new BridgeProtocolError(
          400,
          'invalid_tool_arguments',
          'assigneeId is required when scope is "assignee".',
        );
      }
      return client.apiPost({
        path: `${apiPath('/agent/v1/todos/', requiredString(args, 'guid'))}/complete`,
        body: {
          completed: optionalBoolean(args, 'completed') ?? true,
          scope,
          ...(assigneeId ? { assigneeId } : {}),
        },
      });
    },
  ),
];

export const ADDITIONAL_MCP_TOOLS: readonly McpToolDefinition[] = tools.map(tool => tool.definition);
export const ADDITIONAL_MCP_TOOL_MAP: ReadonlyMap<string, AdditionalMcpTool> = new Map(
  tools.map(tool => [tool.definition.name, tool]),
);
