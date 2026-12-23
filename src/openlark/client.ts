import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type {
  BridgeUserInfo,
  ImUserBridgeEditorType,
  ImUserBridgeEmoji,
  OpenLarkConversationInfo,
  OpenLarkEmojiCatalog,
  OpenLarkEmojiCatalogItem,
  OpenLarkInboundMention,
  OpenLarkInboundMessage,
  OpenLarkMemberItem,
  OpenLarkMention,
  OpenLarkMessageChange,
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

  if (Array.isArray(raw.parts)) {
    const text = raw.parts
      .map(part => asRecord(part)?.text)
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join('');
    if (text.trim()) return text;
  }

  const textPreview = pickString(raw.textPreview, raw.text_preview);
  if (textPreview) return textPreview;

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

function pickBoolean(...candidates: unknown[]): boolean | undefined {
  for (const value of candidates) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/**
 * Resolve the external-scope boolean from every wire spelling Open Lark may
 * emit. The detail DTO is sparse: internal conversations omit all of these
 * fields, while cross-tenant p2p chats set `isExternal` and cross-tenant
 * groups set `isExternalGroup` (snake_case aliases for older builds).
 * Returns `true` if any flag is explicitly true, `false` if the only explicit
 * booleans are false, and `undefined` when no flag is present.
 */
function pickExternalScope(rec: Record<string, unknown>): boolean | undefined {
  const candidates = [
    rec.isExternal,
    rec.is_external,
    rec.external,
    rec.isExternalGroup,
    rec.is_external_group,
  ];
  if (candidates.some(value => value === true)) return true;
  if (candidates.some(value => value === false)) return false;
  return undefined;
}

/**
 * Normalize one tag value (string or `{ name | label | tagName | text | value }`
 * object) to a trimmed, lower-cased label.
 */
function normalizeConversationTag(tag: unknown): string | undefined {
  let label: unknown = tag;
  const tagRecord = asRecord(tag);
  if (tagRecord) {
    label =
      tagRecord.name ??
      tagRecord.label ??
      tagRecord.tagName ??
      tagRecord.text ??
      tagRecord.value;
  }
  if (typeof label !== 'string') return undefined;
  return label.trim().toLowerCase();
}

/**
 * Exact match against the canonical localized external labels the Open Lark
 * serializer emits (`外部` in zh-CN, `External`/`external` elsewhere). Matching
 * is exact after trim + lower-case so custom relationship tags such as
 * `非外部` / `外部协作组` are NOT misclassified.
 */
function isCanonicalExternalTag(label: string | undefined): boolean {
  return label === '外部' || label === 'external';
}

function tagListMarksExternal(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(tag => isCanonicalExternalTag(normalizeConversationTag(tag)));
  }
  if (typeof value === 'string') {
    // Tolerate comma/semicolon/pipe separated legacy strings.
    return value.split(/[,;|]/).some(tag => isCanonicalExternalTag(tag.trim().toLowerCase()));
  }
  return false;
}

/**
 * Check BOTH `groupTags` and `group_tags` independently. Using `??` would let
 * an empty camelCase array shadow a populated snake_case alias, which is a
 * security-relevant short-circuit.
 */
function conversationTagsMarkExternal(rec: Record<string, unknown>): boolean {
  return tagListMarksExternal(rec.groupTags) || tagListMarksExternal(rec.group_tags);
}

/**
 * Compact agent-view projection (`ol_view=agent`) moves boolean flags into a
 * `flags: string[]` array (e.g. `flags: ["isExternal"]`). Read the external
 * flag names there as an additional authoritative signal.
 */
function compactFlagsMarkExternal(rec: Record<string, unknown>): boolean {
  if (!Array.isArray(rec.flags)) return false;
  return rec.flags.some(flag => flag === 'isExternal' || flag === 'isExternalGroup');
}

/**
 * Validate the SHAPE of a complete GET /agent/v1/conversations/:feedId DTO.
 * The real serializer always emits a boolean `isGroup` and a non-empty
 * `chatMode`; groups additionally always carry a `groupTags` array (empty for
 * internal groups). A record missing these (e.g. only `{ feedId, chatMode }`)
 * is a degraded/partial response and must stay unknown -> fail closed.
 */
function isCompleteConversationDetail(
  rec: Record<string, unknown>,
  isGroup: boolean | undefined,
  chatMode: string | undefined,
): boolean {
  if (typeof isGroup !== 'boolean' || !chatMode) return false;
  if (isGroup) {
    return Array.isArray(rec.groupTags) || Array.isArray(rec.group_tags);
  }
  // p2p conversations omit groupTags by contract; isGroup:false + chatMode is enough.
  return true;
}

export function cleanInboundMessageText(value: string | undefined): string {
  if (!value) return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .trim();
}

function normalizeInboundSenderType(...values: unknown[]): 'user' | 'bot' | 'system' | undefined {
  for (const value of values) {
    const normalized = pickString(value)?.toLowerCase();
    if (!normalized) continue;
    if (['bot', 'agent', 'app', 'application'].includes(normalized)) return 'bot';
    if (normalized === 'system') return 'system';
    if (['user', 'person', 'human'].includes(normalized)) return 'user';
  }
  return undefined;
}

function parseInboundMention(value: unknown): OpenLarkInboundMention | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const nestedMention = asRecord(rec.mention);
  const source = nestedMention ? { ...rec, ...nestedMention } : rec;
  const idObject = asRecord(source.id) ?? asRecord(source.user) ?? asRecord(source.userInfo);
  const plainId = pickString(source.id);
  const refId = pickString(source.refId, source.ref_id);
  const userId = pickString(
    source.userId,
    source.user_id,
    idObject?.userId,
    idObject?.user_id,
    plainId && !plainId.startsWith('ou_') && !plainId.startsWith('on_') ? plainId : undefined,
    refId && !refId.startsWith('ou_') && !refId.startsWith('on_') ? refId : undefined,
  );
  const openId = pickString(
    source.openId,
    source.open_id,
    idObject?.openId,
    idObject?.open_id,
    plainId?.startsWith('ou_') ? plainId : undefined,
    refId?.startsWith('ou_') ? refId : undefined,
  );
  const unionId = pickString(
    source.unionId,
    source.union_id,
    idObject?.unionId,
    idObject?.union_id,
    plainId?.startsWith('on_') ? plainId : undefined,
    refId?.startsWith('on_') ? refId : undefined,
  );
  const text = pickString(source.text);
  const name = pickString(
    source.name,
    source.userName,
    source.user_name,
    source.displayName,
    source.display_name,
    idObject?.name,
    text?.startsWith('@') ? text.slice(1) : undefined,
  );
  const key = pickString(source.key, source.mentionKey, source.mention_key);
  const isSelf = pickBoolean(
    source.isSelf,
    source.is_self,
    source.isMine,
    source.is_mine,
    source.isAtMe,
    source.is_at_me,
  ) === true;
  if (!userId && !openId && !unionId && !name && !key && !isSelf) return null;
  return {
    ...(key ? { key } : {}),
    ...(userId ? { userId } : {}),
    ...(openId ? { openId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(name ? { name } : {}),
    ...(isSelf ? { isSelf: true } : {}),
  };
}

/**
 * Parse a conversation record. Used both for the strict GET conversation
 * detail and for the compact conversation objects embedded in change/message
 * payloads. A complete detail record with no external marker resolves to
 * `isExternal: false` (Open Lark omits the flags for internal chats); partial
 * records leave `isExternal` undefined so the engine can fail closed.
 */
export function parseOpenLarkConversation(
  value: unknown,
  fallbackFeedId?: string,
): OpenLarkConversationInfo | null {
  const unwrapped = unwrapData(value);
  const nested = asRecord(unwrapped.conversation) ?? asRecord(unwrapped.chat) ?? asRecord(unwrapped.where);
  const rec = nested ? { ...unwrapped, ...nested } : unwrapped;
  const feedId = pickNumericId(
    rec.feedId,
    rec.feed_id,
    rec.conversationId,
    rec.conversation_id,
    rec.chatId,
    rec.chat_id,
    rec.id,
  ) ?? fallbackFeedId;
  if (!feedId) return null;
  const chatType = pickString(rec.chatType, rec.chat_type, rec.type, nested ? rec.kind : undefined)?.toLowerCase();
  const chatMode = pickString(rec.chatMode, rec.chat_mode, rec.mode)?.toLowerCase();
  const openChatId = pickString(
    rec.openChatId,
    rec.open_chat_id,
    rec.openChatID,
    typeof rec.chatId === 'string' && rec.chatId.startsWith('oc_') ? rec.chatId : undefined,
    typeof rec.chat_id === 'string' && rec.chat_id.startsWith('oc_') ? rec.chat_id : undefined,
  );
  const direct =
    chatMode === 'direct' ||
    chatMode === 'p2p' ||
    chatType === 'p2p' ||
    chatType === 'dm' ||
    chatType === 'direct' ||
    chatType === 'single';
  const explicitP2p = pickBoolean(rec.isP2p, rec.is_p2p);
  const isP2p = explicitP2p ?? (direct ? true : chatType === 'group' ? false : undefined);
  const isGroup = pickBoolean(rec.isGroup, rec.is_group);
  const memberCount =
    typeof rec.memberCount === 'number' && Number.isFinite(rec.memberCount)
      ? rec.memberCount
      : typeof rec.member_count === 'number' && Number.isFinite(rec.member_count)
        ? rec.member_count
        : undefined;
  const name = pickString(rec.name, rec.title, rec.displayName, rec.display_name);
  const externalFlag = pickExternalScope(rec);
  const externalTag = conversationTagsMarkExternal(rec);
  const externalCompactFlag = compactFlagsMarkExternal(rec);
  const detailComplete = isCompleteConversationDetail(rec, isGroup, chatMode);
  let isExternal: boolean | undefined;
  if (externalFlag === true || externalTag || externalCompactFlag) {
    isExternal = true;
  } else if (externalFlag === false) {
    isExternal = false;
  } else if (detailComplete) {
    // Sparse-boolean contract: a complete detail without an external marker is
    // an internal conversation. Partial feed-only records stay undefined.
    isExternal = false;
  }
  return {
    feedId,
    ...(openChatId ? { openChatId } : {}),
    ...(chatType ? { chatType } : {}),
    ...(chatMode ? { chatMode } : {}),
    ...(isP2p !== undefined ? { isP2p } : {}),
    ...(isGroup !== undefined ? { isGroup } : {}),
    ...(isExternal !== undefined ? { isExternal } : {}),
    detailComplete,
    ...(memberCount !== undefined ? { memberCount } : {}),
    ...(name ? { name } : {}),
  };
}

function extractInboundText(rec: Record<string, unknown>): string | undefined {
  if (Array.isArray(rec.parts)) {
    const chunks: string[] = [];
    for (const value of rec.parts) {
      const part = asRecord(value);
      if (!part) continue;
      const text = typeof part.text === 'string' ? part.text : undefined;
      if (text !== undefined) {
        chunks.push(text);
        continue;
      }
      const type = pickString(part.type, part.kind, part.partType, part.part_type)?.toLowerCase();
      if (
      type === 'mention' || type === 'at' || part.mention ||
      ((part.refId || part.ref_id) && (part.isAtMe !== undefined || part.is_at_me !== undefined))
    ) {
        const mention = parseInboundMention(part);
        if (mention?.name) chunks.push(`@${mention.name}`);
      }
    }
    const fromParts = cleanInboundMessageText(chunks.join(''));
    if (fromParts) return fromParts;
  }
  return cleanInboundMessageText(extractMessageText(rec)) || undefined;
}

/** Parse the richer read-only message shape used by changes and message-detail routes. */
export function parseOpenLarkInboundMessage(value: unknown): OpenLarkInboundMessage | null {
  const unwrapped = unwrapData(value);
  const nested = asRecord(unwrapped.message) ?? asRecord(unwrapped.item);
  const rec = nested ? { ...unwrapped, ...nested } : unwrapped;
  const nestedRawId = pickString(nested?.id);
  const compactMessageId = nestedRawId && /^msg:\d+$/.test(nestedRawId)
    ? nestedRawId.slice(4)
    : undefined;
  // A changes envelope's numeric id is authoritative; item.id is often "msg:<id>".
  const messageId = pickNumericId(unwrapped.messageId, unwrapped.message_id, unwrapped.id) ??
    pickNumericId(nested?.messageId, nested?.message_id) ??
    pickNumericId(nested?.id) ??
    compactMessageId;
  if (!messageId) return null;
  const signals = asRecord(rec.signals) ?? {};
  const conversation = parseOpenLarkConversation(rec);
  const feedId = pickNumericId(
    unwrapped.feedId,
    unwrapped.feed_id,
    unwrapped.conversationId,
    unwrapped.conversation_id,
    rec.feedId,
    rec.feed_id,
    rec.conversationId,
    rec.conversation_id,
  ) ?? conversation?.feedId;
  const sender = asRecord(rec.sender) ?? asRecord(rec.author) ?? asRecord(rec.from) ?? {};
  const senderPlainId = pickString(sender.id);
  const senderUserId = pickString(
    rec.senderUserId,
    rec.sender_user_id,
    rec.senderId,
    rec.sender_id,
    sender.userId,
    sender.user_id,
    senderPlainId && !senderPlainId.startsWith('ou_') && !senderPlainId.startsWith('on_')
      ? senderPlainId
      : undefined,
  );
  const senderOpenId = pickString(
    rec.senderOpenId,
    rec.sender_open_id,
    sender.openId,
    sender.open_id,
    senderPlainId?.startsWith('ou_') ? senderPlainId : undefined,
  );
  const senderUnionId = pickString(
    rec.senderUnionId,
    rec.sender_union_id,
    sender.unionId,
    sender.union_id,
    senderPlainId?.startsWith('on_') ? senderPlainId : undefined,
  );
  const senderName = pickString(
    rec.senderName,
    rec.sender_name,
    sender.name,
    sender.displayName,
    sender.display_name,
    typeof rec.author === 'string' ? rec.author : undefined,
  );
  const senderType = normalizeInboundSenderType(
    rec.senderType,
    rec.sender_type,
    signals.senderType,
    signals.sender_type,
    sender.senderType,
    sender.sender_type,
    sender.userType,
    sender.user_type,
    sender.type,
    pickBoolean(rec.isBot, rec.is_bot, sender.isBot, sender.is_bot) === true ? 'bot' : undefined,
  );
  const messageTypeName = pickString(
    rec.messageTypeName,
    rec.message_type_name,
    rec.messageType,
    rec.message_type,
    signals.messageTypeName,
    signals.message_type_name,
    signals.messageType,
    signals.message_type,
  );
  const stateText = [
    rec.op,
    rec.action,
    rec.status,
    rec.changeType,
    rec.change_type,
    rec.eventType,
    rec.event_type,
  ].map(value => pickString(value)?.toLowerCase() ?? '').join(' ');
  const isRemoved =
    pickBoolean(
      rec.isRemoved,
      rec.is_removed,
      rec.gone,
      signals.gone,
      rec.deleted,
      rec.isDeleted,
      rec.is_deleted,
      rec.revoked,
      rec.isRevoked,
      rec.is_revoked,
      rec.recalled,
      rec.isRecalled,
      rec.is_recalled,
      rec.withdrawn,
      rec.isWithdrawn,
      rec.is_withdrawn,
    ) === true || /delete|recall|revoke|withdraw/.test(stateText);
  const isSystem =
    pickBoolean(rec.isSystem, rec.is_system, signals.isSystem, signals.is_system) === true ||
    messageTypeName?.trim().toUpperCase() === 'SYSTEM' ||
    senderType === 'system';

  const mentions: OpenLarkInboundMention[] = [];
  const mentionKeys = new Set<string>();
  const addMention = (mention: OpenLarkInboundMention | null) => {
    if (!mention) return;
    const key = mention.userId
      ? `user:${mention.userId}`
      : mention.openId
        ? `open:${mention.openId}`
        : mention.unionId
          ? `union:${mention.unionId}`
          : mention.key
            ? `key:${mention.key}`
            : `name:${mention.name ?? ''}`;
    if (mentionKeys.has(key)) return;
    mentionKeys.add(key);
    mentions.push(mention);
  };
  const rawMentions = [
    ...(Array.isArray(rec.mentions) ? rec.mentions : []),
    ...(Array.isArray(rec.mentionList) ? rec.mentionList : []),
    ...(Array.isArray(signals.mentions) ? signals.mentions : []),
  ];
  for (const mention of rawMentions) addMention(parseInboundMention(mention));
  const parts = Array.isArray(rec.parts) ? rec.parts : [];
  for (const value of parts) {
    const part = asRecord(value);
    if (!part) continue;
    const type = pickString(part.type, part.kind, part.partType, part.part_type)?.toLowerCase();
    if (
      type === 'mention' || type === 'at' || part.mention ||
      ((part.refId || part.ref_id) && (part.isAtMe !== undefined || part.is_at_me !== undefined))
    ) {
      addMention(parseInboundMention(part));
    }
  }
  const attachmentPart = parts.some(value => {
    const part = asRecord(value);
    if (!part) return false;
    const type = pickString(part.type, part.kind, part.partType, part.part_type)?.toLowerCase();
    return Boolean(
      part.imageKey || part.image_key || part.fileKey || part.file_key ||
      (type && ['image', 'file', 'audio', 'video', 'media', 'attachment', 'sticker'].includes(type)),
    );
  });
  const hasAttachments =
    pickBoolean(rec.hasAttachments, rec.has_attachments, signals.hasAttachments, signals.has_attachments) === true ||
    (Array.isArray(rec.attachments) && rec.attachments.length > 0) ||
    attachmentPart ||
    ['IMAGE', 'FILE', 'AUDIO', 'VIDEO', 'MEDIA'].includes(messageTypeName?.trim().toUpperCase() ?? '');
  const openMessageId = pickString(
    rec.openMessageId,
    rec.open_message_id,
    signals.openMessageId,
    signals.open_message_id,
  );
  const createTimeMs = normalizeTimestampMs(
    rec.createTimeMs ?? rec.create_time_ms ?? rec.createTime ?? rec.create_time ??
      rec.timestampMs ?? rec.timestamp ?? rec.createdAt ?? rec.created_at ?? rec.time ?? rec.at,
  );
  const rootMessageId = pickString(
    rec.rootMessageId,
    rec.root_message_id,
    rec.rootId,
    rec.root_id,
    rec.threadRootId,
    rec.thread_root_id,
    signals.rootMessageId,
    signals.root_message_id,
  );
  const parentMessageId = pickString(
    rec.parentMessageId,
    rec.parent_message_id,
    rec.parentId,
    rec.parent_id,
    signals.parentMessageId,
    signals.parent_message_id,
  );
  const threadId = pickString(rec.threadId, rec.thread_id, signals.threadId, signals.thread_id);
  const isMine = pickBoolean(
    rec.isMine,
    rec.is_mine,
    sender.isMine,
    sender.is_mine,
    signals.isMine,
    signals.is_mine,
  );
  const text = extractInboundText(rec);
  return {
    messageId,
    ...(feedId ? { feedId } : {}),
    ...(openMessageId ? { openMessageId } : {}),
    ...(createTimeMs !== undefined ? { createTimeMs } : {}),
    ...(senderUserId ? { senderUserId } : {}),
    ...(senderOpenId ? { senderOpenId } : {}),
    ...(senderUnionId ? { senderUnionId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(senderType ? { senderType } : {}),
    ...(isMine !== undefined ? { isMine } : {}),
    isSystem,
    isRemoved,
    ...(text !== undefined ? { text } : {}),
    mentions,
    hasAttachments,
    hasFullContent: Array.isArray(rec.parts),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(conversation ? { conversation } : {}),
  };
}

function parseOpenLarkMessageRecord(value: unknown): OpenLarkMessageItem | null {
  const original = asRecord(value);
  if (!original) return null;
  const nested = asRecord(original.message) ?? asRecord(original.item);
  const rec = nested ? { ...original, ...nested } : original;
  const messageId = pickNumericId(rec.messageId, rec.message_id, rec.id);
  if (!messageId) return null;
  const senderObj = asRecord(rec.sender) ?? asRecord(rec.author) ?? asRecord(rec.from);
  const openMessageId = pickString(rec.openMessageId, rec.open_message_id);
  const feedId = pickNumericId(rec.feedId, rec.feed_id, rec.conversationId, rec.conversation_id);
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
  const rawPosition = rec.position;
  const position =
    typeof rawPosition === 'number' && Number.isFinite(rawPosition)
      ? rawPosition
      : typeof rawPosition === 'string' && /^\d+$/.test(rawPosition)
        ? Number(rawPosition)
        : undefined;
  return {
    messageId,
    ...(feedId ? { feedId } : {}),
    ...(openMessageId ? { openMessageId } : {}),
    ...(createTimeMs !== undefined ? { createTimeMs } : {}),
    ...(senderName ? { senderName } : {}),
    ...(senderId ? { senderId } : {}),
    ...(senderOpenId ? { senderOpenId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(position !== undefined ? { position } : {}),
  };
}

export function parseOpenLarkMessage(value: unknown): OpenLarkMessageItem | null {
  return parseOpenLarkMessageRecord(unwrapData(value));
}

export function parseOpenLarkMessageList(value: unknown): OpenLarkMessageItem[] {
  if (Array.isArray(value)) {
    return value.map(parseOpenLarkMessageRecord).filter((m): m is OpenLarkMessageItem => m !== null);
  }
  const unwrapped = unwrapData(value);
  const page = asRecord(unwrapped.page);
  const candidates = [
    unwrapped.messages,
    unwrapped.items,
    unwrapped.results,
    unwrapped.hits,
    unwrapped.data,
    page?.messages,
    page?.items,
    page?.results,
  ];
  const rawList = candidates.find(Array.isArray);
  if (!Array.isArray(rawList)) {
    const single = parseOpenLarkMessageRecord(unwrapped);
    return single ? [single] : [];
  }
  return rawList.map(parseOpenLarkMessageRecord).filter((m): m is OpenLarkMessageItem => m !== null);
}

export interface OpenLarkClientOptions {
  baseUrl: string;
  token: string;
  accountIndex?: number;
  registry?: SecretRegistry;
}

export interface PollMessageChangesResult {
  changes: OpenLarkMessageChange[];
  cursor: string;
  more: boolean;
  telemetry: {
    received: number;
    parseNull: number;
    filteredSystem: number;
    filteredRemoved: number;
  };
}

export const INBOUND_DEFAULT_WAIT_SEC = 20;
export const INBOUND_DEFAULT_LIMIT = 30;

export function clampInboundWaitSec(value: number | undefined): number {
  return Math.min(25, Math.max(0, Math.trunc(value ?? INBOUND_DEFAULT_WAIT_SEC)));
}

export function clampInboundLimit(value: number | undefined): number {
  return Math.min(50, Math.max(1, Math.trunc(value ?? INBOUND_DEFAULT_LIMIT)));
}

export function inboundPollTimeoutMs(waitSec: number | undefined): number {
  return (clampInboundWaitSec(waitSec) + 10) * 1_000;
}

export interface ListMessagesResult {
  messages: OpenLarkMessageItem[];
  hasMore: boolean;
  nextCursor?: string;
  before?: string;
  beforePosition?: string;
  minPosition?: string;
}

export interface ListMembersResult {
  members: OpenLarkMemberItem[];
  hasMore: boolean;
  nextCursor?: string;
}

export const OPEN_LARK_ATTACHMENT_TIMEOUT_MS = 25_000;

export interface SendMessageResult {
  messageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt: number;
}

export interface OpenLarkImageReference {
  id: string;
  key: string;
  name: string;
  width?: number;
  height?: number;
}

export interface OpenLarkRichMessagePayload {
  text: string;
  mentions: OpenLarkMention[];
  editorType: ImUserBridgeEditorType;
  clientId: string;
  title?: string;
  emojis?: ImUserBridgeEmoji[];
  images?: OpenLarkImageReference[];
}

export const OPEN_LARK_EMOJI_MEDIA_MAX_BYTES = 512 * 1024;
const SAFE_ICON_KEY_RE = /^[A-Za-z0-9._-]{1,128}\.(?:png|webp|gif|jpg|jpeg)$/i;
const ALLOWED_EMOJI_MEDIA_TYPES = new Set(['image/png', 'image/webp', 'image/gif', 'image/jpeg']);

function safeIconKeyFromImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const imageUrl = raw.trim();
  const iconKey = imageUrl.slice(imageUrl.lastIndexOf('/') + 1);
  if (!SAFE_ICON_KEY_RE.test(iconKey) || iconKey.includes('..')) return undefined;
  return iconKey;
}

export function parseOpenLarkEmojiCatalog(value: unknown): OpenLarkEmojiCatalog {
  const unwrapped = unwrapData(value);
  if (!Array.isArray(unwrapped.items) || !Array.isArray(unwrapped.groups)) {
    throw new OpenLarkHttpError(
      502,
      'invalid_emoji_catalog_response',
      'Open Lark emoji catalog response must contain items and groups arrays.',
    );
  }

  const items: OpenLarkEmojiCatalogItem[] = [];
  for (const value of unwrapped.items) {
    const rec = asRecord(value);
    if (!rec) continue;
    const key = pickString(rec.key);
    const label = pickString(rec.label);
    if (!key || !label) continue;
    const iconKey = safeIconKeyFromImageUrl(rec.imageUrl ?? rec.image_url);
    const rawSkinKeys = rec.skinKeys ?? rec.skin_keys;
    const skinKeys = Array.isArray(rawSkinKeys)
      ? rawSkinKeys.map(key => pickString(key)).filter((key): key is string => Boolean(key))
      : undefined;
    items.push({
      key,
      label,
      ...(iconKey ? { iconKey, resourceKey: iconKey } : {}),
      ...(skinKeys ? { skinKeys } : {}),
    });
  }

  const groups: OpenLarkEmojiCatalog['groups'] = [];
  for (const value of unwrapped.groups) {
    const rec = asRecord(value);
    if (!rec) continue;
    const id = pickString(rec.id, rec.key);
    if (!id || !Array.isArray(rec.keys)) continue;
    groups.push({
      id,
      keys: rec.keys.map(key => pickString(key)).filter((key): key is string => Boolean(key)),
    });
  }
  return { items, groups };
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
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(JSON.stringify(opts.body), 'utf8');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      ...(bodyBuf !== undefined
        ? { 'Content-Type': Buffer.isBuffer(opts.body) ? 'application/octet-stream' : 'application/json' }
        : {}),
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

  async apiGet(opts: {
    path: string;
    query?: Record<string, string | number | undefined>;
    timeoutMs?: number;
    maxResponseBytes?: number;
  }): Promise<unknown> {
    if (!opts.path.startsWith('/agent/v1/')) {
      throw new Error('Open Lark API path must be under /agent/v1/.');
    }
    const { json } = await this.requestJson({ method: 'GET', ...opts });
    return json;
  }

  async apiPost(opts: {
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    timeoutMs?: number;
    maxResponseBytes?: number;
  }): Promise<unknown> {
    if (!opts.path.startsWith('/agent/v1/')) {
      throw new Error('Open Lark API path must be under /agent/v1/.');
    }
    const { json } = await this.requestJson({ method: 'POST', ...opts });
    return json;
  }

  async getEmojiCatalog(opts?: { timeoutMs?: number }): Promise<OpenLarkEmojiCatalog> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/resources/emojis',
      timeoutMs: opts?.timeoutMs ?? 8_000,
    });
    return parseOpenLarkEmojiCatalog(json);
  }

  async getEmojiMedia(
    resourceKey: string,
    opts?: { timeoutMs?: number },
  ): Promise<{ bytes: Buffer; contentType: string }> {
    if (!SAFE_ICON_KEY_RE.test(resourceKey) || resourceKey.includes('..')) {
      throw new OpenLarkHttpError(400, 'invalid_media_key', 'Invalid emoji media resource key.');
    }
    const url = this.buildUrl(`/agent/v1/media/${encodeURIComponent(resourceKey)}`);
    let res: HttpResponseResult;
    try {
      res = await directHttpRequest({
        url,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'image/png,image/webp,image/gif,image/jpeg',
          ...(this.accountIndex !== undefined
            ? { 'X-Open-Lark-Account': String(this.accountIndex) }
            : {}),
        },
        timeoutMs: opts?.timeoutMs ?? 8_000,
        maxResponseBytes: OPEN_LARK_EMOJI_MEDIA_MAX_BYTES,
      });
    } catch (err) {
      if (err instanceof OpenLarkNetworkError && err.code === 'RESPONSE_TOO_LARGE') {
        throw new OpenLarkHttpError(
          502,
          'emoji_media_too_large',
          `Open Lark emoji media exceeded ${OPEN_LARK_EMOJI_MEDIA_MAX_BYTES} bytes.`,
        );
      }
      throw err;
    }

    if (res.status >= 300 && res.status < 400) {
      throw new OpenLarkHttpError(
        res.status,
        'unexpected_redirect',
        'Refused redirect from Open Lark emoji media endpoint.',
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new OpenLarkHttpError(
        res.status,
        `http_${res.status}`,
        `Open Lark emoji media returned HTTP ${res.status}.`,
      );
    }
    const rawContentType = res.headers['content-type'];
    const contentType = typeof rawContentType === 'string'
      ? rawContentType.split(';', 1)[0]!.trim().toLowerCase()
      : '';
    if (!ALLOWED_EMOJI_MEDIA_TYPES.has(contentType)) {
      throw new OpenLarkHttpError(
        502,
        'invalid_emoji_media_type',
        'Open Lark emoji media did not return an allowed image Content-Type.',
      );
    }
    if (res.body.length === 0) {
      throw new OpenLarkHttpError(502, 'empty_emoji_media', 'Open Lark returned empty emoji media.');
    }
    return { bytes: res.body, contentType };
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

    const genericId = pickString(userObj.id);
    const userId = pickString(
      userObj.userId,
      userObj.user_id,
      genericId && /^\d+$/.test(genericId) ? genericId : undefined,
    );
    const openId = pickString(
      userObj.openId,
      userObj.open_id,
      genericId?.startsWith('ou_') ? genericId : undefined,
    );
    const unionId = pickString(
      userObj.unionId,
      userObj.union_id,
      genericId?.startsWith('on_') ? genericId : undefined,
    );
    const id = userId ?? openId ?? unionId ?? genericId;
    const name = pickString(
      userObj.name,
      userObj.displayName,
      userObj.display_name,
      userObj.enName,
      userObj.en_name,
      userObj.nickname,
    );
    const email = pickString(userObj.email, userObj.mail);
    const avatarUrl = pickString(userObj.avatarUrl, userObj.avatar_url, userObj.avatar);

    if (!id && !name) {
      return { authenticated: false, user: null, raw: unwrapped };
    }

    return {
      authenticated: true,
      user: {
        id: id ?? name ?? 'open-lark-user',
        name: name ?? id ?? 'Open Lark User',
        ...(userId ? { userId } : {}),
        ...(openId ? { openId } : {}),
        ...(unionId ? { unionId } : {}),
        ...(email ? { email } : {}),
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
    const info = parseOpenLarkConversation(json);
    if (!info) {
      throw new OpenLarkHttpError(
        404,
        'chat_not_found',
        `Open Lark did not return a numeric feedId for openChatId ${openChatId}`,
      );
    }
    return { ...info, openChatId: info.openChatId ?? openChatId };
  }

  /** Strictly read-only conversation metadata used by inbound event enrichment. */
  async getConversation(
    feedId: string,
    opts?: { timeoutMs?: number },
  ): Promise<OpenLarkConversationInfo> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}`,
      timeoutMs: opts?.timeoutMs ?? 3_000,
    });
    const info = parseOpenLarkConversation(json, feedId);
    if (!info) {
      throw new OpenLarkHttpError(
        502,
        'invalid_conversation_response',
        'Open Lark conversation response did not include a valid feedId.',
      );
    }
    return info;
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
   * Long-poll message changes without acknowledging, reading, pinning, or mutating anything.
   * Open Lark's real schema uses since/wait/limit/items; items=0 requests thin envelopes.
   */
  async pollMessageChanges(opts: {
    since?: string;
    waitSec?: number;
    limit?: number;
    items?: 0 | 1;
  }): Promise<PollMessageChangesResult> {
    const waitSec = clampInboundWaitSec(opts.waitSec);
    const limit = clampInboundLimit(opts.limit);
    const since = opts.since?.trim() || 'now';
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/changes',
      query: {
        kinds: 'message',
        since,
        wait: waitSec,
        limit,
        items: opts.items ?? 0,
      },
      timeoutMs: inboundPollTimeoutMs(waitSec),
    });
    const unwrapped = unwrapData(json);
    const rawList = Array.isArray(json)
      ? json
      : Array.isArray(unwrapped.changes)
        ? unwrapped.changes
        : Array.isArray(unwrapped.items)
          ? unwrapped.items
          : Array.isArray(unwrapped.events)
            ? unwrapped.events
            : Array.isArray(unwrapped.data)
              ? unwrapped.data
              : [];
    let lastSeq: string | undefined;
    for (const value of rawList) {
      const rec = asRecord(value);
      lastSeq = rec ? pickString(rec.seq) ?? lastSeq : lastSeq;
    }
    const nextCursor = pickString(
      unwrapped.nextCursor,
      unwrapped.next_cursor,
      unwrapped.cursor,
      unwrapped.next,
      unwrapped.nextSeq,
      unwrapped.next_seq,
      unwrapped.seq,
      unwrapped.watermark,
      unwrapped.watermarkCursor,
      unwrapped.watermark_cursor,
      lastSeq,
    );
    if (!nextCursor) {
      throw new OpenLarkHttpError(
        502,
        'invalid_changes_response',
        'Open Lark changes response did not include a cursor.',
      );
    }
    const changes: OpenLarkMessageChange[] = [];
    const telemetry = { received: rawList.length, parseNull: 0, filteredSystem: 0, filteredRemoved: 0 };
    for (const value of rawList) {
      const rec = asRecord(value);
      if (!rec) {
        telemetry.parseNull++;
        continue;
      }
      const message = parseOpenLarkInboundMessage(rec);
      if (!message) {
        telemetry.parseNull++;
        continue;
      }
      if (message.isSystem) {
        telemetry.filteredSystem++;
        continue;
      }
      if (message.isRemoved) {
        telemetry.filteredRemoved++;
        continue;
      }
      const nested = asRecord(rec.message) ?? asRecord(rec.item);
      const changeId = pickString(
        rec.changeId,
        rec.change_id,
        rec.eventId,
        rec.event_id,
        rec.seq,
        nested ? rec.id : undefined,
      );
      changes.push({ ...(changeId ? { changeId } : {}), message });
    }
    if (changes.length > limit) {
      throw new OpenLarkHttpError(
        502,
        'invalid_changes_response',
        `Open Lark returned ${changes.length} message changes above the requested limit ${limit}.`,
      );
    }
    return {
      changes,
      cursor: nextCursor,
      more: unwrapped.more === true || unwrapped.hasMore === true || unwrapped.has_more === true,
      telemetry,
    };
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
      beforePosition?: string;
      timeoutMs?: number;
    },
  ): Promise<ListMessagesResult> {
    const query: Record<string, string | number | undefined> = {
      limit: opts?.limit ?? 100,
    };
    if (opts?.beforePosition) {
      query.beforePosition = opts.beforePosition;
    } else if (opts?.cursor) {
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

    const messages = parseOpenLarkMessageList(rawList).map(message => ({
      ...message,
      feedId: message.feedId ?? feedId,
    }));

    const nextCursor = pickString(
      unwrapped.prevCursor,
      unwrapped.prev_cursor,
      unwrapped.nextCursor,
      unwrapped.next_cursor,
      unwrapped.cursor,
    );
    const before = pickString(unwrapped.before, unwrapped.beforeId, unwrapped.before_id);
    const minPosition = pickString(unwrapped.minPosition, unwrapped.min_position);
    const nextOlderCursor = pickString(
      unwrapped.nextOlderCursor,
      unwrapped.next_older_cursor,
    );
    const hasOlder = unwrapped.hasOlder === true || unwrapped.has_older === true;
    const beforePosition = nextOlderCursor ?? (hasOlder ? minPosition : undefined);
    const hasMore =
      unwrapped.hasMore === true ||
      unwrapped.has_more === true ||
      hasOlder ||
      Boolean(nextCursor) ||
      Boolean(before) ||
      Boolean(beforePosition);

    return {
      messages,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
      ...(before ? { before } : {}),
      ...(beforePosition ? { beforePosition } : {}),
      ...(minPosition ? { minPosition } : {}),
    };
  }

  /** Read-only indexed message search. This endpoint uses POST for query parameters only. */
  async searchMessagesPage(
    feedId: string,
    opts: {
      query: string;
      startTime?: number;
      endTime?: number;
      allHistory?: boolean;
      limit?: number;
      timeoutMs?: number;
    },
  ): Promise<OpenLarkMessageItem[]> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: '/agent/v1/search/page',
      body: {
        tab: 'messages',
        feedId,
        query: opts.query,
        ...(opts.startTime !== undefined ? { startTime: opts.startTime } : {}),
        ...(opts.endTime !== undefined ? { endTime: opts.endTime } : {}),
        allHistory: opts.allHistory ?? true,
        limit: opts.limit ?? 50,
      },
      timeoutMs: opts.timeoutMs ?? 5_000,
    });
    return parseOpenLarkMessageList(json).map(message => ({
      ...message,
      feedId: message.feedId ?? feedId,
    }));
  }

  /** Strictly read-only in-conversation text search. */
  async searchInChat(
    feedId: string,
    query: string,
    opts?: { limit?: number; timeoutMs?: number },
  ): Promise<OpenLarkMessageItem[]> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/search/in-chat',
      query: { feedId, q: query, limit: opts?.limit ?? 30 },
      timeoutMs: opts?.timeoutMs ?? 5_000,
    });
    return parseOpenLarkMessageList(json).map(message => ({
      ...message,
      feedId: message.feedId ?? feedId,
    }));
  }

  /** Strictly read-only stored-message text search. */
  async searchStored(
    feedId: string,
    query: string,
    opts?: { limit?: number; timeoutMs?: number },
  ): Promise<OpenLarkMessageItem[]> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: '/agent/v1/search/stored',
      query: { feedId, q: query, limit: opts?.limit ?? 50 },
      timeoutMs: opts?.timeoutMs ?? 5_000,
    });
    return parseOpenLarkMessageList(json).map(message => ({
      ...message,
      feedId: message.feedId ?? feedId,
    }));
  }

  /** Read-only full detail lookup for inbound parts, mentions, and attachments. */
  async getMessageForInbound(
    messageId: string,
    opts?: { timeoutMs?: number },
  ): Promise<OpenLarkInboundMessage | null> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/messages/${encodeURIComponent(messageId)}`,
      timeoutMs: opts?.timeoutMs ?? 2_000,
    });
    return parseOpenLarkInboundMessage(json);
  }

  /** Read-only detail lookup used to hydrate a small number of search candidates. */
  async getMessageForResolution(
    messageId: string,
    opts?: { timeoutMs?: number },
  ): Promise<OpenLarkMessageItem | null> {
    const { json } = await this.requestJson({
      method: 'GET',
      path: `/agent/v1/messages/${encodeURIComponent(messageId)}`,
      timeoutMs: opts?.timeoutMs ?? 2_000,
    });
    return parseOpenLarkMessage(json);
  }

  async listMembers(
    feedId: string,
    opts?: { limit?: number; cursor?: string; q?: string; timeoutMs?: number },
  ): Promise<ListMembersResult> {
    const queryText = opts?.q?.trim();
    const { json } = await this.requestJson({
      method: 'GET',
      path: queryText
        ? `/agent/v1/conversations/${encodeURIComponent(feedId)}/members/search`
        : `/agent/v1/conversations/${encodeURIComponent(feedId)}/members`,
      query: {
        limit: opts?.limit ?? 50,
        ...(opts?.cursor && !queryText ? { cursor: opts.cursor } : {}),
        ...(queryText ? { q: queryText } : {}),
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
      const userId = pickString(rec.userId, rec.user_id, rec.id);
      if (!userId) continue;
      const openId = pickString(rec.openId, rec.open_id);
      const enName = pickString(rec.enName, rec.en_name);
      const pinyin = pickString(rec.namePinyin, rec.name_pinyin, rec.pinyin);
      const name =
        pickString(rec.displayName, rec.display_name, rec.name, rec.enName, rec.en_name, rec.nickname) ?? userId;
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
        ...(enName ? { enName } : {}),
        ...(pinyin ? { pinyin } : {}),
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
    payload: OpenLarkRichMessagePayload,
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/messages`,
      body: {
        text: payload.text,
        mentions: payload.mentions,
        editorType: payload.editorType,
        clientId: payload.clientId,
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.emojis?.length ? { emojis: payload.emojis } : {}),
        ...(payload.images?.length ? { images: payload.images } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? 20_000,
    });
    return this.parseSendResult(json);
  }

  async sendMessageReply(
    targetMessageId: string,
    payload: OpenLarkRichMessagePayload & { replyMode: 'direct' | 'thread' },
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/messages/${encodeURIComponent(targetMessageId)}/replies`,
      body: {
        replyMode: payload.replyMode,
        text: payload.text,
        mentions: payload.mentions,
        editorType: payload.editorType,
        clientId: payload.clientId,
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.emojis?.length ? { emojis: payload.emojis } : {}),
        ...(payload.images?.length ? { images: payload.images } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? 20_000,
    });
    return this.parseSendResult(json);
  }

  async uploadImage(
    payload: { clientId: string; data: string; mimeType: string; name: string },
    opts?: { timeoutMs?: number },
  ): Promise<string> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: '/agent/v1/image-uploads',
      body: payload,
      timeoutMs: opts?.timeoutMs ?? OPEN_LARK_ATTACHMENT_TIMEOUT_MS,
    });
    const unwrapped = unwrapData(json);
    const image = asRecord(unwrapped.image);
    const key = pickString(unwrapped.key, unwrapped.imageKey, unwrapped.image_key, image?.key);
    if (!key) {
      throw new OpenLarkHttpError(
        502,
        'invalid_image_upload_response',
        'Open Lark image upload response did not include a key.',
      );
    }
    return key;
  }

  async sendConversationImage(
    feedId: string,
    payload: {
      data: string;
      mimeType: string;
      name: string;
      clientId: string;
      replyTo?: string;
      replyMode?: 'direct' | 'thread';
    },
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/images`,
      body: payload,
      timeoutMs: opts?.timeoutMs ?? OPEN_LARK_ATTACHMENT_TIMEOUT_MS,
    });
    return this.parseSendResult(json);
  }

  async sendConversationFile(
    feedId: string,
    payload: {
      clientId: string;
      name: string;
      mimeType: string;
      bytes: Buffer;
      replyTo?: string;
      threadRootId?: string;
    },
    opts?: { timeoutMs?: number },
  ): Promise<SendMessageResult> {
    const { json } = await this.requestJson({
      method: 'POST',
      path: `/agent/v1/conversations/${encodeURIComponent(feedId)}/files`,
      query: {
        clientId: payload.clientId,
        name: payload.name,
        mime: payload.mimeType,
        replyTo: payload.replyTo,
        threadRootId: payload.threadRootId,
      },
      body: payload.bytes,
      timeoutMs: opts?.timeoutMs ?? OPEN_LARK_ATTACHMENT_TIMEOUT_MS,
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
      body: { key: emoji },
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
