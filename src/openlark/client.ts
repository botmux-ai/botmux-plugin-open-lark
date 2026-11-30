import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type {
  BridgeUserInfo,
  OpenLarkConversationInfo,
  OpenLarkMemberItem,
  OpenLarkMention,
  OpenLarkMessageItem,
} from '../types.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';

export interface HttpResponseResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export class OpenLarkHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly responseBody?: unknown;

  constructor(status: number, code: string, message: string, responseBody?: unknown) {
    super(message);
    this.name = 'OpenLarkHttpError';
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export class OpenLarkNetworkError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OpenLarkNetworkError';
    this.code = code;
  }
}

function readBoundedResponse(
  res: http.IncomingMessage,
  maxBytes: number,
): Promise<HttpResponseResult> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };

    res.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(new OpenLarkNetworkError('RESPONSE_TOO_LARGE', `HTTP response exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });

    res.on('error', err => fail(err));
    res.on('aborted', () =>
      fail(new OpenLarkNetworkError('RESPONSE_ABORTED', 'HTTP response aborted prematurely')),
    );
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total),
      });
    });
  });
}

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

/**
 * Direct-only loopback HTTP request using node:http (bypasses proxy env vars and
 * Bun's fetch $http_proxy CIDR quirks).
 */
export function loopbackHttpRequest(opts: {
  host?: '127.0.0.1' | '::1';
  port: number;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}): Promise<HttpResponseResult> {
  const host = opts.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') {
    return Promise.reject(new Error(`loopbackHttpRequest refuses non-loopback host: ${host}`));
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    return Promise.reject(new Error(`loopbackHttpRequest invalid port: ${opts.port}`));
  }

  const timeoutMs = opts.timeoutMs ?? 8_000;
  const maxResponseBytes = opts.maxResponseBytes ?? 2 * 1024 * 1024;
  const bodyBuf =
    opts.body === undefined
      ? undefined
      : Buffer.isBuffer(opts.body)
        ? opts.body
        : Buffer.from(opts.body, 'utf8');

  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (bodyBuf !== undefined) {
    headers['Content-Length'] = String(bodyBuf.length);
  }

  return new Promise<HttpResponseResult>((resolvePromise, reject) => {
    let settled = false;
    const finish = (err: Error | null, res?: HttpResponseResult) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(res!);
    };

    const req = http.request(
      {
        host,
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      res => {
        if (res.statusCode === 204 || res.statusCode === 304) {
          res.resume();
          finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        readBoundedResponse(res, maxResponseBytes).then(
          r => finish(null, r),
          e => finish(e as Error),
        );
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(new OpenLarkNetworkError('ETIMEDOUT', `Loopback request timed out after ${timeoutMs}ms`));
    });
    req.on('error', err => finish(err));
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

function directHttpRequest(opts: {
  url: URL;
  method: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes: number;
}): Promise<HttpResponseResult> {
  const isHttps = opts.url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bareHost = stripIpv6Brackets(opts.url.hostname);
  const port = opts.url.port ? Number(opts.url.port) : isHttps ? 443 : 80;
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.body !== undefined) {
    headers['Content-Length'] = String(opts.body.length);
  }

  return new Promise<HttpResponseResult>((resolvePromise, reject) => {
    let settled = false;
    const finish = (err: Error | null, res?: HttpResponseResult) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(res!);
    };

    const reqOpts: https.RequestOptions = {
      hostname: bareHost,
      port,
      path: `${opts.url.pathname}${opts.url.search}`,
      method: opts.method,
      headers,
      agent: false,
      timeout: opts.timeoutMs,
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            servername: net.isIP(bareHost) ? undefined : bareHost,
          }
        : {}),
    };

    const req = transport.request(reqOpts, res => {
      if (res.statusCode === 204 || res.statusCode === 304) {
        res.resume();
        finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
        return;
      }
      readBoundedResponse(res, opts.maxResponseBytes).then(
        r => finish(null, r),
        e => finish(e as Error),
      );
    });

    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      finish(new OpenLarkNetworkError('UNEXPECTED_UPGRADE', 'Unexpected HTTP upgrade response'));
    });
    req.on('timeout', () => {
      req.destroy();
      finish(new OpenLarkNetworkError('ETIMEDOUT', `Open Lark request timed out after ${opts.timeoutMs}ms`));
    });
    req.on('error', err => {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'NETWORK_ERROR';
      finish(new OpenLarkNetworkError(code, err.message));
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unwrapData(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw);
  if (!rec) return {};
  const data = asRecord(rec.data);
  return data ? { ...rec, ...data } : rec;
}

function pickString(...candidates: unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    if (typeof val === 'bigint') return val.toString();
  }
  return undefined;
}

function pickNumericId(...candidates: unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^\d+$/.test(trimmed)) return trimmed;
    } else if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) {
      return String(val);
    } else if (typeof val === 'bigint' && val > 0n) {
      return val.toString();
    }
  }
  return undefined;
}

function normalizeTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function extractMessageText(raw: Record<string, unknown>): string | undefined {
  const direct = pickString(
    raw.text,
    raw.plainText,
    raw.plain_text,
    raw.contentText,
    raw.content_text,
    raw.snippet,
    raw.summary,
  );
  if (direct) return direct;

  if (typeof raw.content === 'string') {
    const trimmed = raw.content.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        const nested = pickString(parsed?.text, parsed?.title, parsed?.content);
        if (nested) return nested;
      } catch {
        // Use raw string
      }
    }
    return trimmed || undefined;
  }

  const contentObj = asRecord(raw.content);
  if (contentObj) {
    return pickString(contentObj.text, contentObj.title, contentObj.plainText);
  }
  return undefined;
}

export interface OpenLarkClientOptions {
  baseUrl: string;
  token: string;
  accountIndex?: number;
  registry?: SecretRegistry;
}

export interface ListMessagesResult {
  messages: OpenLarkMessageItem[];
  hasMore: boolean;
  nextCursor?: string;
  before?: string;
}

export interface ListMembersResult {
  members: OpenLarkMemberItem[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface SendMessageResult {
  messageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt: number;
}

/**
 * Thin, zero-dependency HTTP JSON client for a user's self-hosted Open Lark `/agent/v1/...` service.
 * Strictly read-only on listing endpoints (never invokes any mark-read/ack route) and blocks
 * cross-origin redirects so the Agent Token can never leak to another host.
 */
export class OpenLarkClient {
  readonly baseUrl: string;
  private readonly baseParsed: URL;
  private readonly token: string;
  private readonly accountIndex?: number;
  private readonly registry: SecretRegistry;

  constructor(opts: OpenLarkClientOptions) {
    this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
    this.baseParsed = new URL(this.baseUrl);
    this.token = opts.token.trim();
    this.accountIndex = opts.accountIndex;
    this.registry = opts.registry ?? defaultSecretRegistry;
    this.registry.register(this.token);
  }

  private buildUrl(apiPath: string, query?: Record<string, string | number | undefined>): URL {
    const basePath = this.baseParsed.pathname.replace(/\/+$/, '');
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const url = new URL(`${this.baseParsed.origin}${basePath}${normalizedPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return url;
  }

  private async requestJson(opts: {
    method: 'GET' | 'POST' | 'DELETE';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    timeoutMs?: number;
    maxResponseBytes?: number;
  }): Promise<{ status: number; json: unknown }> {
    const url = this.buildUrl(opts.path, opts.query);
    const bodyBuf =
      opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      ...(bodyBuf !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(this.accountIndex !== undefined
        ? { 'X-Open-Lark-Account': String(this.accountIndex) }
        : {}),
    };

    const res = await directHttpRequest({
      url,
      method: opts.method,
      headers,
      body: bodyBuf,
      timeoutMs: opts.timeoutMs ?? 8_000,
      maxResponseBytes: opts.maxResponseBytes ?? 4 * 1024 * 1024,
    });

    // Reject redirects fail-closed so the Agent Token is never forwarded to an untrusted target
    if (res.status >= 300 && res.status < 400) {
      throw new OpenLarkHttpError(
        res.status,
        'unexpected_redirect',
        `Refused redirect (HTTP ${res.status}) from Open Lark endpoint ${opts.path}`,
      );
    }

    let parsed: unknown = null;
    if (res.body.length > 0) {
      const text = res.body.toString('utf8');
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: this.registry.redactString(text.slice(0, 500)) };
      }
    }

    if (res.status < 200 || res.status >= 300) {
      const rec = asRecord(parsed);
      const errObj = asRecord(rec?.error);
      const rawCode = pickString(rec?.code, errObj?.code) ?? `http_${res.status}`;
      const rawMsg =
        pickString(rec?.message, errObj?.message, rec?.error) ??
        `Open Lark returned HTTP ${res.status} for ${opts.method} ${opts.path}`;
      throw new OpenLarkHttpError(
        res.status,
        rawCode,
        this.registry.redactString(rawMsg),
        this.registry.redactUnknown(parsed),
      );
    }

    return { status: res.status, json: parsed };
  }

  async getCapabilities(opts?: { timeoutMs?: number }): Promise<Record<string, unknown>> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/capabilities',
      timeoutMs: opts?.timeoutMs ?? 4_000,
    });
    return unwrapData(json);
  }

  async getMe(opts?: { timeoutMs?: number }): Promise<{
    authenticated: boolean;
    user: BridgeUserInfo | null;
    raw: Record<string, unknown>;
  }> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/me',
      timeoutMs: opts?.timeoutMs ?? 4_000,
    });
    const unwrapped = unwrapData(json);
    const userObj = asRecord(unwrapped.user) ?? unwrapped;

    if (unwrapped.authenticated === false || unwrapped.loggedIn === false || unwrapped.logged_in === false) {
      return { authenticated: false, user: null, raw: unwrapped };
    }

    const id = pickString(
      userObj.id,
      userObj.userId,
      userObj.user_id,
      userObj.openId,
      userObj.open_id,
    );
    const name = pickString(
      userObj.name,
      userObj.displayName,
      userObj.display_name,
      userObj.enName,
      userObj.en_name,
      userObj.nickname,
    );
    const avatarUrl = pickString(userObj.avatarUrl, userObj.avatar_url, userObj.avatar);

    if (!id && !name) {
      return { authenticated: false, user: null, raw: unwrapped };
    }

    return {
      authenticated: true,
      user: {
        id: id ?? name ?? 'open-lark-user',
        name: name ?? id ?? 'Open Lark User',
        ...(avatarUrl ? { avatarUrl } : {}),
      },
      raw: unwrapped,
    };
  }

  async resolveOpenChat(
    openChatId: string,
    opts?: { timeoutMs?: number },
  ): Promise<OpenLarkConversationInfo> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/conversations/open-chat/${encodeURIComponent(openChatId)}`,
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });
    const unwrapped = unwrapData(json);
    const conv = asRecord(unwrapped.conversation) ?? unwrapped;
    const feedId = pickNumericId(
      conv.feedId,
      conv.feed_id,
      conv.conversationId,
      conv.conversation_id,
      conv.chatId,
      conv.chat_id,
      conv.id,
    );
    if (!feedId) {
      throw new OpenLarkHttpError(
        404,
        'chat_not_found',
        `Open Lark did not return a numeric feedId for openChatId ${openChatId}`,
      );
    }

    const chatType = pickString(conv.chatType, conv.chat_type, conv.type)?.toLowerCase();
    const isP2p =
      conv.isP2p === true ||
      conv.is_p2p === true ||
      chatType === 'p2p' ||
      chatType === 'dm' ||
      chatType === 'direct'
        ? true
        : conv.isP2p === false || conv.is_p2p === false
          ? false
          : undefined;
    const memberCount =
      typeof conv.memberCount === 'number'
        ? conv.memberCount
        : typeof conv.member_count === 'number'
          ? conv.member_count
          : undefined;

    return {
      feedId,
      openChatId,
      ...(chatType ? { chatType } : {}),
      ...(isP2p !== undefined ? { isP2p } : {}),
      ...(memberCount !== undefined ? { memberCount } : {}),
      ...(pickString(conv.name, conv.title) ? { name: pickString(conv.name, conv.title) } : {}),
    };
  }

  /**
   * Optional read-only probe for direct `om_... -> numeric messageId` lookup if the
   * Open Lark instance exposes it. Returns `null` cleanly on 404/405/501 so callers
   * fall back to anchor-based message matching.
   */
  async tryResolveOpenMessage(
    openMessageId: string,
    opts?: { feedId?: string; timeoutMs?: number },
  ): Promise<{ messageId: string; feedId?: string } | null> {
    try {
      const { json } = await this.requestJson({
        method: 'GET',
        path: `/agent/v1/messages/open-message/${encodeURIComponent(openMessageId)}`,
        query: opts?.feedId ? { feedId: opts.feedId } : undefined,
        timeoutMs: opts?.timeoutMs ?? 4_000,
      });
      const unwrapped = unwrapData(json);
      const msg = asRecord(unwrapped.message) ?? unwrapped;
      const messageId = pickNumericId(msg.messageId, msg.message_id, msg.id);
      if (!messageId) return null;
      const feedId = pickNumericId(msg.feedId, msg.feed_id, msg.conversationId, msg.conversation_id);
      return { messageId, ...(feedId ? { feedId } : {}) };
    } catch (err) {
      if (err instanceof OpenLarkHttpError && (err.status === 404 || err.status === 405 || err.status === 501)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Strictly read-only message listing. NEVER invokes any mark-read or read-receipt API.
   */
  async listMessages(
    feedId: string,
    opts?: {
      tail?: boolean;
      limit?: number;
      cursor?: string;
      before?: string;
      timeoutMs?: number;
    },
  ): Promise<ListMessagesResult> {
    const query: Record<string, string | number | undefined> = {
      limit: opts?.limit ?? 100,
    };
    if (opts?.cursor) {
      query.cursor = opts.cursor;
    } else if (opts?.before) {
      query.before = opts.before;
    } else if (opts?.tail !== false) {
      query.tail = 1;
    }

    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/messages`,
      query,
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });

    const unwrapped = unwrapData(json);
    const rawList = Array.isArray(json)
      ? json
      : Array.isArray(unwrapped.messages)
        ? unwrapped.messages
        : Array.isArray(unwrapped.items)
          ? unwrapped.items
          : Array.isArray(unwrapped.data)
            ? unwrapped.data
            : [];

    const messages: OpenLarkMessageItem[] = [];
    for (const item of rawList) {
      const rec = asRecord(item);
      if (!rec) continue;
      const messageId = pickNumericId(rec.messageId, rec.message_id, rec.id);
      if (!messageId) continue;
      const senderObj = asRecord(rec.sender) ?? asRecord(rec.author) ?? asRecord(rec.from);
      const openMessageId = pickString(rec.openMessageId, rec.open_message_id);
      const createTimeMs = normalizeTimestampMs(
        rec.createTimeMs ??
          rec.create_time_ms ??
          rec.createTime ??
          rec.create_time ??
          rec.timestampMs ??
          rec.timestamp ??
          rec.createdAt ??
          rec.created_at,
      );
      const senderName = pickString(
        rec.senderName,
        rec.sender_name,
        senderObj?.name,
        senderObj?.displayName,
        senderObj?.display_name,
      );
      const senderId = pickString(
        rec.senderId,
        rec.sender_id,
        senderObj?.userId,
        senderObj?.user_id,
        senderObj?.id,
      );
      const senderOpenId = pickString(
        rec.senderOpenId,
        rec.sender_open_id,
        senderObj?.openId,
        senderObj?.open_id,
      );
      const text = extractMessageText(rec);
      const position =
        typeof rec.position === 'number'
          ? rec.position
          : typeof rec.position === 'string' && /^\d+$/.test(rec.position)
            ? Number(rec.position)
            : undefined;

      messages.push({
        messageId,
        ...(openMessageId ? { openMessageId } : {}),
        ...(createTimeMs !== undefined ? { createTimeMs } : {}),
        ...(senderName ? { senderName } : {}),
        ...(senderId ? { senderId } : {}),
        ...(senderOpenId ? { senderOpenId } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(position !== undefined ? { position } : {}),
      });
    }

    const nextCursor = pickString(
      unwrapped.prevCursor,
      unwrapped.prev_cursor,
      unwrapped.nextCursor,
      unwrapped.next_cursor,
      unwrapped.cursor,
    );
    const before = pickString(
      unwrapped.before,
      unwrapped.beforeId,
      unwrapped.before_id,
      unwrapped.beforePosition,
      unwrapped.before_position,
    );
    const hasMore =
      unwrapped.hasMore === true ||
      unwrapped.has_more === true ||
      Boolean(nextCursor) ||
      Boolean(before);

    return {
      messages,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
      ...(before ? { before } : {}),
    };
  }

  async listMembers(
    feedId: string,
    opts?: { limit?: number; cursor?: string; timeoutMs?: number },
  ): Promise<ListMembersResult> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/members`,
      query: {
        limit: opts?.limit ?? 50,
        ...(opts?.cursor ? { cursor: opts.cursor } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });

    const unwrapped = unwrapData(json);
    const rawList = Array.isArray(json)
      ? json
      : Array.isArray(unwrapped.members)
        ? unwrapped.members
        : Array.isArray(unwrapped.items)
          ? unwrapped.items
          : Array.isArray(unwrapped.data)
            ? unwrapped.data
            : [];

    const members: OpenLarkMemberItem[] = [];
    for (const item of rawList) {
      const rec = asRecord(item);
      if (!rec) continue;
      const userId = pickNumericId(rec.userId, rec.user_id, rec.id);
      if (!userId) continue;
      const openId = pickString(rec.openId, rec.open_id);
      const name =
        pickString(rec.name, rec.displayName, rec.display_name, rec.enName, rec.nickname) ?? userId;
      const rawType = pickString(rec.userType, rec.user_type, rec.type)?.toLowerCase();
      const isBot =
        rec.isBot === true ||
        rec.is_bot === true ||
        rawType === 'bot' ||
        rawType === 'agent' ||
        rawType === 'app';

      members.push({
        userId,
        ...(openId ? { openId } : {}),
        name,
        ...(rawType ? { userType: rawType } : {}),
        ...(isBot ? { isBot: true } : {}),
      });
    }

    const nextCursor = pickString(unwrapped.nextCursor, unwrapped.next_cursor, unwrapped.cursor);
    const hasMore =
      unwrapped.hasMore === true || unwrapped.has_more === true || Boolean(nextCursor);

    return {
      members,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  async sendChatMessage(
    feedId: string,
    payload: {
      text: string;
      mentions: OpenLarkMention[];
      editorType: 'rich';
      replyToMessageId?: string;
    },
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/messages`,
      body: {
        text: payload.text,
        mentions: payload.mentions,
        editorType: payload.editorType,
        ...(payload.replyToMessageId ? { replyToMessageId: payload.replyToMessageId } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? 12_000,
    });
    return this.parseSendResult(json);
  }

  async sendThreadReply(
    rootMessageId: string,
    payload: {
      replyMode: 'thread';
      text: string;
      mentions: OpenLarkMention[];
      editorType: 'rich';
      replyToMessageId?: string;
    },
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/messages/${encodeURIComponent(rootMessageId)}/replies`,
      body: {
        replyMode: payload.replyMode,
        text: payload.text,
        mentions: payload.mentions,
        editorType: payload.editorType,
        ...(payload.replyToMessageId ? { replyToMessageId: payload.replyToMessageId } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? 12_000,
    });
    return this.parseSendResult(json);
  }

  async addReaction(
    messageId: string,
    emoji: string,
    opts?: { timeoutMs?: number },
  ): Promise<void> {
    await this.requestJson({
      method: 'POST',
      path: `/agent/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      body: {
        emojiType: emoji,
        emoji,
      },
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });
  }

  async removeReaction(
    messageId: string,
    emoji: string,
    opts?: { timeoutMs?: number },
  ): Promise<void> {
    await this.requestJson({
      method: 'DELETE',
      path: `/agent/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });
  }

  private parseSendResult(json: unknown): SendMessageResult {
    const unwrapped = unwrapData(json);
    const msg = asRecord(unwrapped.message) ?? unwrapped;
    const messageId =
      pickNumericId(msg.messageId, msg.message_id, msg.id) ??
      pickString(msg.messageId, msg.message_id, msg.id);
    if (!messageId) {
      throw new OpenLarkHttpError(
        502,
        'invalid_send_response',
        'Open Lark send response did not include a messageId',
      );
    }
    const openMessageId = pickString(msg.openMessageId, msg.open_message_id);
    const senderObj = asRecord(msg.sender);
    const senderName = pickString(msg.senderName, msg.sender_name, senderObj?.name);
    const rawTime = normalizeTimestampMs(
      msg.sentAt ?? msg.sent_at ?? msg.createTimeMs ?? msg.createTime ?? msg.createdAt,
    );
    const sentAt = rawTime ?? Date.now();
    return {
      messageId,
      ...(openMessageId ? { openMessageId } : {}),
      ...(senderName ? { senderName } : {}),
      sentAt,
    };
  }

  formatError(err: unknown): string {
    return formatSafeError(err, this.registry);
  }
}
