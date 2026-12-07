import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from '../../package.json' with { type: 'json' };
import type {
  ImUserBridgeAttachment,
  ImUserBridgeReactRequest,
  ImUserBridgeSendRequest,
} from '../types.ts';
import {
  IM_USER_BRIDGE_MAX_ATTACHMENTS,
  IM_USER_BRIDGE_MAX_FILE_BYTES,
  IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  PACKAGE_NAME,
} from '../types.ts';
import { loadPluginSettings, resolvePluginHome } from '../config/store.ts';
import { registerSettingsSecrets } from '../config/schema.ts';
import { PersistentIdCache } from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { OpenLarkClient } from '../openlark/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';
import { readSecureFile } from '../security/fs.ts';
import {
  ADDITIONAL_MCP_TOOLS,
  ADDITIONAL_MCP_TOOL_MAP,
  type McpToolDefinition,
} from './catalog.ts';

export type { McpToolDefinition } from './catalog.ts';

const MAX_MCP_OUTPUT_BYTES = 64 * 1024;
const MAX_MCP_ERROR_BYTES = 8 * 1024;

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'open_lark_status',
    description:
      'Check connectivity and authenticated user identity on the configured self-hosted Open Lark /agent/v1 service.',
    inputSchema: {
      type: 'object',
      properties: {
        fresh: { type: 'boolean', description: 'Bypass short-lived status cache.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_lark_resolve_chat',
    description:
      'Resolve a Lark open chat ID (oc_...) into its numeric feedId and conversation metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', minLength: 1, description: 'Lark oc_... openChatId or numeric feedId.' },
      },
      required: ['chatId'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_lark_list_messages',
    description:
      'Read recent messages from an Open Lark conversation (strictly read-only; never marks messages read).',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', minLength: 1, description: 'Lark oc_... openChatId or numeric feedId.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        cursor: { type: 'string', description: 'Optional legacy pagination cursor.' },
        beforePosition: { type: 'string', description: 'Optional Open Lark older-message position cursor.' },
      },
      required: ['chatId'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_lark_list_members',
    description: 'List members of an Open Lark conversation to inspect user/bot numeric IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', minLength: 1, description: 'Lark oc_... openChatId or numeric feedId.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        cursor: { type: 'string', description: 'Optional pagination cursor.' },
      },
      required: ['chatId'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_lark_send_message',
    description:
      'Send a message to a Lark chat or reply inside a thread via the user\'s Open Lark /agent/v1 service.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', minLength: 1, description: 'Lark oc_... openChatId or numeric feedId.' },
        scope: { type: 'string', enum: ['chat', 'thread'], description: 'Top-level chat or thread reply.' },
        text: { type: 'string', description: 'Message text; may be empty when attachments are present.' },
        rootMessageId: {
          type: 'string',
          description: 'Required when scope="thread": om_... or numeric thread root message ID.',
        },
        rootMessageAnchor: {
          type: 'object',
          description: 'Optional anchor (createTimeMs, senderName, textSnippet) to resolve om_... rootMessageId.',
          properties: {
            createTimeMs: { type: ['number', 'string'] },
            senderName: { type: 'string' },
            textSnippet: { type: 'string' },
          },
        },
        replyToMessageId: {
          type: 'string',
          description: 'Optional single message to quote; uses the direct/thread replies route.',
        },
        replyToAnchor: {
          type: 'object',
          description: 'Optional high-confidence anchor for replyToMessageId resolution.',
        },
        attachments: {
          type: 'array',
          maxItems: IM_USER_BRIDGE_MAX_ATTACHMENTS,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['image', 'file'] },
              name: { type: 'string', description: 'Safe filename; inferred from path when omitted.' },
              mimeType: { type: 'string' },
              dataBase64: { type: 'string', description: 'Canonical base64 without a data: prefix.' },
              path: { type: 'string', description: 'Absolute local regular-file path; mutually exclusive with dataBase64.' },
              size: { type: 'integer', minimum: 0 },
              width: { type: 'integer', minimum: 1, maximum: 100000 },
              height: { type: 'integer', minimum: 1, maximum: 100000 },
            },
            required: ['kind', 'mimeType'],
            additionalProperties: false,
          },
        },
        mentionBot: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            botName: { type: 'string' },
            botUserId: { type: 'string' },
            botOpenId: { type: 'string' },
            isDirectMessage: { type: 'boolean' },
          },
        },
        clientRequestId: { type: 'string', description: 'Optional idempotency key.' },
      },
      required: ['chatId', 'scope', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_lark_add_reaction',
    description: 'Add an emoji reaction to a message in Open Lark.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', minLength: 1, description: 'Numeric messageId or om_... openMessageId.' },
        chatId: { type: 'string', description: 'Optional chatId when resolving om_... with messageAnchor.' },
        emoji: { type: 'string', minLength: 1, description: 'Emoji type or symbol (e.g. THUMBSUP).' },
        messageAnchor: {
          type: 'object',
          properties: {
            createTimeMs: { type: ['number', 'string'] },
            senderName: { type: 'string' },
            textSnippet: { type: 'string' },
          },
        },
      },
      required: ['messageId', 'emoji'],
      additionalProperties: false,
    },
  },
  ...ADDITIONAL_MCP_TOOLS,
];

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function formatMcpOutput(value: unknown, registry: SecretRegistry): string {
  const serialized = JSON.stringify(registry.redactUnknown(value) ?? null, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_MCP_OUTPUT_BYTES) return serialized;

  const originalBytes = Buffer.byteLength(serialized, 'utf8');
  let low = 0;
  let high = Math.min(serialized.length, MAX_MCP_OUTPUT_BYTES);
  let best = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({
      truncated: true,
      originalBytes,
      preview: `${serialized.slice(0, middle)}\n...[truncated]`,
    }, null, 2);
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_MCP_OUTPUT_BYTES) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best || JSON.stringify({ truncated: true, originalBytes, preview: '' });
}

function mcpSuccess(value: unknown, registry: SecretRegistry): McpToolCallResult {
  return { content: [{ type: 'text', text: formatMcpOutput(value, registry) }] };
}

function safeMcpError(err: unknown, registry: SecretRegistry): string {
  const message = formatSafeError(err, registry);
  if (Buffer.byteLength(message, 'utf8') <= MAX_MCP_ERROR_BYTES) return message;
  let end = Math.min(message.length, MAX_MCP_ERROR_BYTES);
  while (end > 0 && Buffer.byteLength(`${message.slice(0, end)}...[truncated]`, 'utf8') > MAX_MCP_ERROR_BYTES) {
    end = Math.floor(end / 2);
  }
  return `${message.slice(0, end)}...[truncated]`;
}

async function loadMcpAttachments(raw: unknown): Promise<ImUserBridgeAttachment[] | undefined> {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > IM_USER_BRIDGE_MAX_ATTACHMENTS) {
    throw new Error(`attachments must be an array with at most ${IM_USER_BRIDGE_MAX_ATTACHMENTS} items.`);
  }
  const loaded: ImUserBridgeAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each attachment must be an object.');
    }
    const candidate = item as Record<string, unknown>;
    const kind = candidate.kind;
    if (kind !== 'image' && kind !== 'file') throw new Error('Attachment kind must be image or file.');
    if (typeof candidate.mimeType !== 'string') throw new Error('Attachment mimeType is required.');
    const hasPath = candidate.path !== undefined;
    const hasBase64 = candidate.dataBase64 !== undefined;
    if (hasPath === hasBase64) {
      throw new Error('Provide exactly one of attachment path or dataBase64.');
    }
    let dataBase64: string;
    let name: string;
    let size = candidate.size;
    if (hasPath) {
      if (
        typeof candidate.path !== 'string' ||
        !isAbsolute(candidate.path) ||
        candidate.path.length > 4_096 ||
        candidate.path.includes('\0')
      ) {
        throw new Error('Attachment path must be a bounded absolute local path.');
      }
      const filePath = resolvePath(candidate.path);
      const bytes = await readSecureFile(filePath, {
        maxBytes: kind === 'image' ? IM_USER_BRIDGE_MAX_IMAGE_BYTES : IM_USER_BRIDGE_MAX_FILE_BYTES,
        rejectHardlinks: true,
      });
      dataBase64 = bytes.toString('base64');
      name = typeof candidate.name === 'string' ? candidate.name : basename(filePath);
      size = bytes.length;
    } else {
      if (typeof candidate.dataBase64 !== 'string' || typeof candidate.name !== 'string') {
        throw new Error('Base64 attachments require string dataBase64 and name fields.');
      }
      dataBase64 = candidate.dataBase64;
      name = candidate.name;
    }
    loaded.push({
      kind,
      name,
      mimeType: candidate.mimeType,
      dataBase64,
      ...(typeof size === 'number' ? { size } : {}),
      ...(typeof candidate.width === 'number' ? { width: candidate.width } : {}),
      ...(typeof candidate.height === 'number' ? { height: candidate.height } : {}),
    });
  }
  return loaded;
}

export async function executeMcpTool(
  name: string,
  rawArgs: unknown,
  opts?: { pluginHome?: string },
): Promise<McpToolCallResult> {
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  const pluginHome = resolvePluginHome({ pluginHome: opts?.pluginHome });
  const registry = new SecretRegistry();

  try {
    const settings = await loadPluginSettings(pluginHome);
    registerSettingsSecrets(settings.token, registry);
    const idCache = new PersistentIdCache(pluginHome);
    const engine = new ImUserBridgeEngine({
      settings,
      idCache,
      registry,
    });
    const client = settings.token
      ? new OpenLarkClient({
          baseUrl: settings.config.openLark.baseUrl,
          token: settings.token,
          accountIndex: settings.config.openLark.accountIndex,
          registry,
        })
      : null;
    const requireClient = (): OpenLarkClient => {
      if (!client) throw new Error('Open Lark Agent Token is not configured.');
      return client;
    };

    if (name === 'open_lark_status') {
      const status = await engine.getStatus({ bypassCache: args.fresh === true });
      return mcpSuccess(status, registry);
    }

    if (name === 'open_lark_resolve_chat') {
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const info = await engine.resolveConversation(chatId);
      return mcpSuccess(info, registry);
    }

    if (name === 'open_lark_list_messages') {
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const conv = await engine.resolveConversation(chatId);
      const client = requireClient();
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 20;
      const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
      const beforePosition = typeof args.beforePosition === 'string' ? args.beforePosition : undefined;
      const listed = await client.listMessages(conv.feedId, {
        tail: !cursor && !beforePosition,
        limit,
        cursor,
        beforePosition,
      });
      return mcpSuccess({ feedId: conv.feedId, ...listed }, registry);
    }

    if (name === 'open_lark_list_members') {
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const conv = await engine.resolveConversation(chatId);
      const client = requireClient();
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 50;
      const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
      const listed = await client.listMembers(conv.feedId, { limit, cursor });
      return mcpSuccess({ feedId: conv.feedId, ...listed }, registry);
    }

    if (name === 'open_lark_send_message') {
      const result = await engine.send({
        platform: 'lark',
        chatId: String(args.chatId ?? ''),
        scope: args.scope === 'thread' ? 'thread' : 'chat',
        text: String(args.text ?? ''),
        ...(typeof args.rootMessageId === 'string' ? { rootMessageId: args.rootMessageId } : {}),
        ...(args.rootMessageAnchor && typeof args.rootMessageAnchor === 'object'
          ? { rootMessageAnchor: args.rootMessageAnchor as ImUserBridgeSendRequest['rootMessageAnchor'] }
          : {}),
        ...(typeof args.replyToMessageId === 'string' ? { replyToMessageId: args.replyToMessageId } : {}),
        ...(args.replyToAnchor && typeof args.replyToAnchor === 'object'
          ? { replyToAnchor: args.replyToAnchor as ImUserBridgeSendRequest['replyToAnchor'] }
          : {}),
        ...(args.attachments !== undefined
          ? { attachments: await loadMcpAttachments(args.attachments) }
          : {}),
        ...(args.mentionBot && typeof args.mentionBot === 'object'
          ? { mentionBot: args.mentionBot as ImUserBridgeSendRequest['mentionBot'] }
          : {}),
        ...(typeof args.clientRequestId === 'string'
          ? { clientRequestId: args.clientRequestId }
          : {}),
      });
      return mcpSuccess(result, registry);
    }

    if (name === 'open_lark_add_reaction') {
      const result = await engine.react({
        platform: 'lark',
        action: 'add',
        messageId: String(args.messageId ?? ''),
        emoji: String(args.emoji ?? ''),
        ...(typeof args.chatId === 'string' ? { chatId: args.chatId } : {}),
        ...(args.messageAnchor && typeof args.messageAnchor === 'object'
          ? { messageAnchor: args.messageAnchor as ImUserBridgeReactRequest['messageAnchor'] }
          : {}),
      });
      return mcpSuccess(result, registry);
    }

    const additionalTool = ADDITIONAL_MCP_TOOL_MAP.get(name);
    if (additionalTool) {
      const result = await additionalTool.execute({
        args,
        client: requireClient(),
        engine,
      });
      return mcpSuccess(result, registry);
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: safeMcpError(err, registry) }],
    };
  }
}

export async function handleJsonRpcMessage(
  msg: Record<string, unknown>,
  opts?: { pluginHome?: string },
): Promise<Record<string, unknown> | null> {
  const id = Object.hasOwn(msg, 'id') ? msg.id : undefined;
  const method = typeof msg.method === 'string' ? msg.method : '';

  // Notifications have no id and expect no response
  if (id === undefined) {
    return null;
  }

  if (method === 'initialize') {
    const params =
      msg.params && typeof msg.params === 'object'
        ? (msg.params as Record<string, unknown>)
        : {};
    const requestedVersion =
      typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: PACKAGE_NAME,
          version: packageJson.version,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const params =
      msg.params && typeof msg.params === 'object'
        ? (msg.params as Record<string, unknown>)
        : {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const result = await executeMcpTool(toolName, params.arguments, opts);
    return {
      jsonrpc: '2.0',
      id,
      result,
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

export function runStdioMcpServer(opts?: { pluginHome?: string }): void {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })}\n`,
      );
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    void handleJsonRpcMessage(parsed as Record<string, unknown>, opts)
      .then(response => {
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      })
      .catch(err => {
        const reqId = (parsed as Record<string, unknown>).id;
        if (reqId !== undefined) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: reqId,
              error: { code: -32603, message: formatSafeError(err) },
            })}\n`,
          );
        }
      });
  });
}

function isExecutedDirectly(): boolean {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolvePath(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}

if (isExecutedDirectly()) {
  runStdioMcpServer();
}
