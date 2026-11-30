import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ImUserBridgeReactRequest, ImUserBridgeSendRequest } from '../types.ts';
import { PACKAGE_NAME } from '../types.ts';
import { loadPluginSettings, resolvePluginHome } from '../config/store.ts';
import { registerSettingsSecrets } from '../config/schema.ts';
import { PersistentIdCache } from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { OpenLarkClient } from '../openlark/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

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
        cursor: { type: 'string', description: 'Optional pagination cursor.' },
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
        text: { type: 'string', minLength: 1, description: 'Message text to send.' },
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
];

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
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

    if (name === 'open_lark_status') {
      const status = await engine.getStatus({ bypassCache: args.fresh === true });
      return {
        content: [{ type: 'text', text: JSON.stringify(registry.redactUnknown(status), null, 2) }],
      };
    }

    if (name === 'open_lark_resolve_chat') {
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const info = await engine.resolveConversation(chatId);
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }

    if (name === 'open_lark_list_messages') {
      if (!settings.token) {
        throw new Error('Open Lark Agent Token is not configured.');
      }
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const conv = await engine.resolveConversation(chatId);
      const client = new OpenLarkClient({
        baseUrl: settings.config.openLark.baseUrl,
        token: settings.token,
        accountIndex: settings.config.openLark.accountIndex,
        registry,
      });
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 20;
      const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
      const listed = await client.listMessages(conv.feedId, {
        tail: !cursor,
        limit,
        cursor,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              registry.redactUnknown({
                feedId: conv.feedId,
                ...listed,
              }),
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'open_lark_list_members') {
      if (!settings.token) {
        throw new Error('Open Lark Agent Token is not configured.');
      }
      const chatId = typeof args.chatId === 'string' ? args.chatId : '';
      const conv = await engine.resolveConversation(chatId);
      const client = new OpenLarkClient({
        baseUrl: settings.config.openLark.baseUrl,
        token: settings.token,
        accountIndex: settings.config.openLark.accountIndex,
        registry,
      });
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 50;
      const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
      const listed = await client.listMembers(conv.feedId, { limit, cursor });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              registry.redactUnknown({
                feedId: conv.feedId,
                ...listed,
              }),
              null,
              2,
            ),
          },
        ],
      };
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
        ...(args.mentionBot && typeof args.mentionBot === 'object'
          ? { mentionBot: args.mentionBot as ImUserBridgeSendRequest['mentionBot'] }
          : {}),
        ...(typeof args.clientRequestId === 'string'
          ? { clientRequestId: args.clientRequestId }
          : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(registry.redactUnknown(result), null, 2) }],
      };
    }

    if (name === 'open_lark_add_reaction') {
      const result = await engine.react({
        platform: 'lark',
        messageId: String(args.messageId ?? ''),
        emoji: String(args.emoji ?? ''),
        ...(typeof args.chatId === 'string' ? { chatId: args.chatId } : {}),
        ...(args.messageAnchor && typeof args.messageAnchor === 'object'
          ? { messageAnchor: args.messageAnchor as ImUserBridgeReactRequest['messageAnchor'] }
          : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: formatSafeError(err, registry) }],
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
          version: '0.1.1',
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
