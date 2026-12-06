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

function documentLocator(args: JsonObject): { url?: string; token?: string; type?: string } {
  const url = optionalString(args, 'url', { maxLength: 8_192 });
  const token = optionalString(args, 'token', { maxLength: 512 });
  const type = optionalString(args, 'documentType', { maxLength: 64 });
  if (Boolean(url) === Boolean(token)) {
    throw new BridgeProtocolError(
      400,
      'invalid_tool_arguments',
      'Provide exactly one of url or token.',
    );
  }
  return { ...(url ? { url } : {}), ...(token ? { token } : {}), ...(type ? { type } : {}) };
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
    objectSchema({ ...MESSAGE_RESOLUTION_PROPERTIES, ...CURSOR_PROPERTIES }, ['messageId']),
    async context => context.client.apiGet({
      path: `${apiPath('/agent/v1/messages/', await resolveMessageId(context))}/thread`,
      query: {
        limit: optionalInteger(context.args, 'limit', 1, 100, 50),
        cursor: optionalString(context.args, 'cursor'),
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
    'Read document, wiki, sheet, or bitable content by exactly one URL or token.',
    objectSchema({
      url: { type: 'string' },
      token: { type: 'string' },
      documentType: { type: 'string', description: 'Optional Open Lark document type hint.' },
    }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/documents/read',
      query: documentLocator(args),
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
    'List comments for a document identified by exactly one URL or token.',
    objectSchema({
      url: { type: 'string' },
      token: { type: 'string' },
      documentType: { type: 'string' },
      ...CURSOR_PROPERTIES,
    }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/documents/comments',
      query: {
        ...documentLocator(args),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
      },
    }),
  ),
  writeTool(
    'open_lark_add_document_comment',
    'Add a text comment to a document.',
    {
      url: { type: 'string' },
      token: { type: 'string' },
      documentType: { type: 'string' },
      text: { type: 'string', minLength: 1, maxLength: 20000 },
      parentId: { type: 'string', description: 'Optional parent comment/thread identifier.' },
    },
    ['text'],
    async ({ client, args }) => client.apiPost({
      path: '/agent/v1/documents/comments',
      body: {
        ...documentLocator(args),
        text: requiredString(args, 'text', { maxLength: 20_000 }),
        parentId: optionalString(args, 'parentId'),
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
    'Read one calendar week, optionally selecting a date and calendar.',
    objectSchema({ date: { type: ['number', 'string'] }, calendarId: { type: 'string' } }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/week',
      query: {
        date: optionalTime(args, 'date'),
        calendarId: optionalString(args, 'calendarId'),
      },
    }),
  ),
  readTool(
    'open_lark_search_calendar',
    'Search calendar events by text and optional bounded time window.',
    objectSchema({
      query: { type: 'string', minLength: 1 },
      startTime: { type: ['number', 'string'] },
      endTime: { type: ['number', 'string'] },
      ...CURSOR_PROPERTIES,
    }, ['query']),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/calendar/search',
      query: {
        q: requiredString(args, 'query', { maxLength: 2_048 }),
        startTime: optionalTime(args, 'startTime'),
        endTime: optionalTime(args, 'endTime'),
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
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
    'Read free/busy intervals for a required time window and optional calendar/user IDs.',
    objectSchema({
      startTime: { type: ['number', 'string'] },
      endTime: { type: ['number', 'string'] },
      calendarIds: { type: 'array', items: { type: 'string' }, maxItems: 50 },
      userIds: { type: 'array', items: { type: 'string' }, maxItems: 50 },
    }, ['startTime', 'endTime']),
    async ({ client, args }) => {
      const startTime = optionalTime(args, 'startTime');
      const endTime = optionalTime(args, 'endTime');
      if (startTime === undefined || endTime === undefined) {
        throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'startTime and endTime are required.');
      }
      return client.apiGet({
        path: '/agent/v1/calendar/free-busy',
        query: {
          startTime,
          endTime,
          calendarIds: stringArray(args, 'calendarIds')?.join(','),
          userIds: stringArray(args, 'userIds')?.join(','),
        },
      });
    },
  ),
  writeTool(
    'open_lark_create_calendar_event',
    'Create one calendar event.',
    {
      title: { type: 'string', minLength: 1, maxLength: 1000 },
      startTime: { type: ['number', 'string'] },
      endTime: { type: ['number', 'string'] },
      calendarId: { type: 'string' },
      description: { type: 'string', maxLength: 100000 },
      location: { type: 'string', maxLength: 2000 },
      attendees: { type: 'array', items: { type: 'string' }, maxItems: 50 },
      timezone: { type: 'string' },
    },
    ['title', 'startTime', 'endTime'],
    async ({ client, args }) => {
      const startTime = optionalTime(args, 'startTime');
      const endTime = optionalTime(args, 'endTime');
      if (startTime === undefined || endTime === undefined) {
        throw new BridgeProtocolError(400, 'invalid_tool_arguments', 'startTime and endTime are required.');
      }
      return client.apiPost({
        path: '/agent/v1/calendar/events',
        body: {
          title: requiredString(args, 'title', { maxLength: 1_000 }),
          startTime,
          endTime,
          calendarId: optionalString(args, 'calendarId'),
          description: optionalString(args, 'description', { allowEmpty: true, maxLength: 100_000 }),
          location: optionalString(args, 'location', { maxLength: 2_000 }),
          attendees: stringArray(args, 'attendees'),
          timezone: optionalString(args, 'timezone'),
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
    'Create a mail draft only; this tool has no send or external-delivery capability.',
    {
      to: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
      cc: { type: 'array', items: { type: 'string' }, maxItems: 50 },
      bcc: { type: 'array', items: { type: 'string' }, maxItems: 50 },
      subject: { type: 'string', maxLength: 998 },
      text: { type: 'string', maxLength: 262144 },
      html: { type: 'string', maxLength: 262144 },
      threadId: { type: 'string' },
    },
    ['to', 'subject'],
    async ({ client, args }) => client.apiPost({
      path: '/agent/v1/mail/drafts',
      body: {
        to: stringArray(args, 'to', { required: true }),
        cc: stringArray(args, 'cc'),
        bcc: stringArray(args, 'bcc'),
        subject: requiredString(args, 'subject', {
          allowEmpty: true,
          maxLength: 998,
          rejectControls: true,
        }),
        text: optionalString(args, 'text', { allowEmpty: true, maxLength: 262_144 }),
        html: optionalString(args, 'html', { allowEmpty: true, maxLength: 262_144 }),
        threadId: optionalString(args, 'threadId'),
      },
    }),
  ),
  readTool(
    'open_lark_list_todos',
    'List Open Lark todos without changing completion state.',
    objectSchema({ ...CURSOR_PROPERTIES, completed: { type: 'boolean' } }),
    async ({ client, args }) => client.apiGet({
      path: '/agent/v1/todos',
      query: {
        limit: optionalInteger(args, 'limit', 1, 100, 20),
        cursor: optionalString(args, 'cursor'),
        completed: optionalBoolean(args, 'completed') === undefined
          ? undefined
          : String(optionalBoolean(args, 'completed')),
      },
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
      title: { type: 'string', minLength: 1, maxLength: 2000 },
      description: { type: 'string', maxLength: 100000 },
      dueTime: { type: ['number', 'string'] },
      memberIds: { type: 'array', items: { type: 'string' }, maxItems: 50 },
    },
    ['title'],
    async ({ client, args }) => client.apiPost({
      path: '/agent/v1/todos/compose',
      body: {
        title: requiredString(args, 'title', { maxLength: 2_000 }),
        description: optionalString(args, 'description', { allowEmpty: true, maxLength: 100_000 }),
        dueTime: optionalTime(args, 'dueTime'),
        memberIds: stringArray(args, 'memberIds'),
      },
    }),
  ),
  writeTool(
    'open_lark_complete_todo',
    'Mark one todo complete by GUID.',
    { guid: { type: 'string', minLength: 1 } },
    ['guid'],
    async ({ client, args }) => client.apiPost({
      path: `${apiPath('/agent/v1/todos/', requiredString(args, 'guid'))}/complete`,
      body: {},
    }),
  ),
];

export const ADDITIONAL_MCP_TOOLS: readonly McpToolDefinition[] = tools.map(tool => tool.definition);
export const ADDITIONAL_MCP_TOOL_MAP: ReadonlyMap<string, AdditionalMcpTool> = new Map(
  tools.map(tool => [tool.definition.name, tool]),
);
