import http from 'node:http';
import type { OpenLarkMemberItem, OpenLarkMessageItem } from '../../src/types.ts';

export interface RecordedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  rawBody?: Buffer;
}

export type MockOpenLarkMemberItem = Omit<OpenLarkMemberItem, 'name'> & {
  name?: string;
  displayName?: string;
  namePinyin?: string;
  avatarUrl?: string;
  description?: string;
};

export interface MockOpenLarkUser {
  id: string;
  name: string;
  userId?: string;
  openId?: string;
  unionId?: string;
  email?: string;
  avatarUrl?: string;
}

export interface MockConversationData {
  feedId: string;
  openChatId: string;
  chatType?: string;
  chatMode?: string;
  isP2p?: boolean;
  isExternal?: boolean;
  name?: string;
  messages: OpenLarkMessageItem[];
  members: MockOpenLarkMemberItem[];
}

export interface MockOpenLarkOptions {
  validToken?: string;
  expectedAccountIndex?: number;
  authMode?: 'ok' | 'expired' | 'unauthenticated';
  user?: MockOpenLarkUser;
  enableDirectOpenMessageRoute?: boolean;
  pageSizeOverride?: number;
  sendDelayMs?: number;
  paginationStyle?: 'legacy' | 'position';
  distinctOlderCursor?: boolean;
}

export interface MockMessageChangeBatch {
  cursor: string;
  changes: Array<Record<string, unknown>>;
  more?: boolean;
  delayMs?: number;
}

interface MockResponse {
  status: number;
  body: unknown;
}

const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function isIsoDateTime(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE_TIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isIsoDateOrDateTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (ISO_DATE_RE.test(value) || ISO_DATE_TIME_RE.test(value)) &&
    Number.isFinite(Date.parse(value))
  );
}

function validRange(start: unknown, end: unknown, maxDays?: number, dateTimeOnly = false): boolean {
  if (dateTimeOnly) {
    if (!isIsoDateTime(start) || !isIsoDateTime(end)) return false;
  } else if (!isIsoDateOrDateTime(start) || !isIsoDateOrDateTime(end)) {
    return false;
  }
  const duration = Date.parse(end as string) - Date.parse(start as string);
  return duration > 0 && (maxDays === undefined || duration <= maxDays * 86_400_000);
}

function validNumericIds(value: unknown, min = 0, max = 50): boolean {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(item => typeof item === 'string' && /^\d+$/.test(item));
}

function validRecipients(value: unknown, required: boolean): boolean {
  if (!Array.isArray(value) || value.length > 50 || (required && value.length === 0)) return false;
  return value.every(item =>
    isRecord(item) &&
    hasOnlyKeys(item, ['address', 'name']) &&
    typeof item.address === 'string' && item.address.length <= 320 && EMAIL_RE.test(item.address) &&
    (item.name === undefined || (typeof item.name === 'string' && item.name.length <= 200)),
  );
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8_192) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export class MockOpenLarkServer {
  readonly server: http.Server;
  port = 0;
  baseUrl = '';

  validToken: string;
  expectedAccountIndex?: number;
  authMode: 'ok' | 'expired' | 'unauthenticated';
  user: MockOpenLarkUser;
  enableDirectOpenMessageRoute: boolean;
  pageSizeOverride?: number;
  sendDelayMs: number;
  paginationStyle: 'legacy' | 'position';
  distinctOlderCursor: boolean;

  readonly requests: RecordedRequest[] = [];
  readonly conversationsByOpenChat = new Map<string, MockConversationData>();
  readonly conversationsByFeedId = new Map<string, MockConversationData>();
  readonly openMessageIndex = new Map<string, { messageId: string; feedId: string }>();
  readonly searchPageResults = new Map<string, OpenLarkMessageItem[]>();
  readonly inChatSearchResults = new Map<string, OpenLarkMessageItem[]>();
  readonly storedSearchResults = new Map<string, OpenLarkMessageItem[]>();
  readonly responseOverrides = new Map<string, MockResponse>();
  readonly changeBatches: MockMessageChangeBatch[] = [];
  coldChangeCursor = 'cursor-cold';
  changesDelayMs = 0;
  /**
   * Optional latency injected into matching requests, used by deadline/timing
   * regression tests. Match is `${method} ${pathnamePrefix}`; longest prefix
   * wins. Empty by default so existing tests are unaffected.
   */
  readonly routeDelays: Array<{ method: string; pathPrefix: string; delayMs: number }> = [];

  setRouteDelay(method: string, pathPrefix: string, delayMs: number): void {
    this.routeDelays.push({ method: method.toUpperCase(), pathPrefix, delayMs });
  }
  emojiItems: Array<Record<string, unknown>> = [
    { key: 'OK', label: 'OK', imageUrl: '/agent/v1/media/emoji_ok_v2.png', skinKeys: [] },
    { key: 'THUMBSUP', label: 'Thumbs up', imageUrl: '/agent/v1/media/emoji_thumbsup_v2.png', skinKeys: [] },
    { key: 'NEW', label: 'New', imageUrl: '/agent/v1/media/v2_extensionless', skinKeys: [] },
  ];
  emojiGroups: Array<Record<string, unknown>> = [
    { id: 'default', keys: ['OK', 'THUMBSUP', 'NEW'] },
  ];
  readonly emojiMedia = new Map<string, {
    body: Buffer;
    contentType: string;
    status?: number;
    headers?: Record<string, string>;
  }>([
    ['emoji_ok_v2.png', { body: Buffer.from([0x89, 0x50, 0x4e, 0x47]), contentType: 'image/png' }],
    ['emoji_thumbsup_v2.png', { body: Buffer.from([0x47, 0x49, 0x46, 0x38]), contentType: 'image/gif' }],
  ]);
  readonly sentMessages: Array<{
    kind: 'chat' | 'thread' | 'direct';
    targetId: string;
    body: Record<string, unknown>;
    messageId: string;
  }> = [];
  readonly uploadedImages: Array<{
    body: Record<string, unknown>;
    key: string;
  }> = [];
  readonly sentImages: Array<{
    feedId: string;
    body: Record<string, unknown>;
    messageId: string;
  }> = [];
  readonly sentFiles: Array<{
    feedId: string;
    query: Record<string, string>;
    bytes: Buffer;
    messageId: string;
  }> = [];
  readonly reactions: Array<{
    action: 'add' | 'remove';
    messageId: string;
    emoji: string;
  }> = [];

  private nextMessageSeq = 7620761272321200001n;
  private nextImageSeq = 1;

  constructor(opts: MockOpenLarkOptions = {}) {
    this.validToken = opts.validToken ?? 'ol_test_secret_token_9876543210';
    this.expectedAccountIndex = opts.expectedAccountIndex;
    this.authMode = opts.authMode ?? 'ok';
    this.user = opts.user ?? {
      id: '7001002003004005001',
      name: 'Test User',
      avatarUrl: 'https://example.invalid/avatar.png',
    };
    this.enableDirectOpenMessageRoute = opts.enableDirectOpenMessageRoute ?? false;
    this.pageSizeOverride = opts.pageSizeOverride;
    this.sendDelayMs = opts.sendDelayMs ?? 0;
    this.paginationStyle = opts.paginationStyle ?? 'legacy';
    this.distinctOlderCursor = opts.distinctOlderCursor ?? false;

    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        if (!res.headersSent) this.sendJson(res, 500, { code: 'mock_error', message: String(err) });
      });
    });
  }

  addConversation(conv: MockConversationData): void {
    this.conversationsByOpenChat.set(conv.openChatId, conv);
    this.conversationsByFeedId.set(conv.feedId, conv);
    for (const msg of conv.messages) {
      if (msg.openMessageId) {
        this.openMessageIndex.set(msg.openMessageId, {
          messageId: msg.messageId,
          feedId: conv.feedId,
        });
      }
    }
  }

  setResponse(method: string, pathname: string, body: unknown, status = 200): void {
    this.responseOverrides.set(`${method.toUpperCase()} ${pathname}`, { status, body });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
          this.baseUrl = `http://127.0.0.1:${this.port}`;
        }
        resolve();
      });
    });
    return this.baseUrl;
  }

  async close(): Promise<void> {
    await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      if (typeof this.server.closeIdleConnections === 'function') {
        this.server.closeIdleConnections();
      }
    });
  }

  resetRequests(): void {
    this.requests.length = 0;
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private async readBody(req: http.IncomingMessage): Promise<{ body: unknown; rawBody?: Buffer }> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    const contentType = String(req.headers['content-type'] ?? '');
    if (!contentType.includes('application/json')) {
      return { body: undefined, rawBody };
    }
    const raw = rawBody.toString('utf8').trim();
    if (!raw) return { body: {}, rawBody };
    return { body: JSON.parse(raw) as Record<string, unknown>, rawBody };
  }

  private checkAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (this.authMode === 'expired') {
      this.sendJson(res, 401, { code: 'auth_expired', message: 'Session expired' });
      return false;
    }
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${this.validToken}`) {
      this.sendJson(res, 401, { code: 'unauthorized', message: 'Invalid Agent Token' });
      return false;
    }
    if (this.expectedAccountIndex !== undefined) {
      const acct = req.headers['x-open-lark-account'];
      if (acct !== String(this.expectedAccountIndex)) {
        this.sendJson(res, 403, { code: 'wrong_account', message: 'Unexpected X-Open-Lark-Account' });
        return false;
      }
    }
    return true;
  }

  private validateRequestContracts(
    method: string,
    pathname: string,
    query: Record<string, string>,
    body: Record<string, unknown> | undefined,
    res: http.ServerResponse,
  ): boolean {
    const fail = (code: string, message: string): false => {
      this.sendJson(res, 400, { code, message });
      return false;
    };

    const bodyUuidRoute = method === 'POST' && (
      pathname === '/agent/v1/image-uploads' ||
      /^\/agent\/v1\/conversations\/[^/]+\/(?:messages|images)$/.test(pathname) ||
      /^\/agent\/v1\/messages\/[^/]+\/replies$/.test(pathname)
    );
    if (bodyUuidRoute && (typeof body?.clientId !== 'string' || !UUID_V5_RE.test(body.clientId))) {
      return fail('INVALID_CLIENT_ID', 'clientId must be a deterministic RFC-4122 UUIDv5');
    }
    if (
      method === 'POST' &&
      /^\/agent\/v1\/conversations\/[^/]+\/files$/.test(pathname) &&
      !UUID_V5_RE.test(query.clientId ?? '')
    ) {
      return fail('INVALID_FILE_UPLOAD', 'file query clientId must be a UUIDv5');
    }

    if (method === 'POST' && pathname === '/agent/v1/image-uploads') {
      if (
        !body ||
        !hasOnlyKeys(body, ['clientId', 'data', 'mimeType', 'name']) ||
        typeof body.data !== 'string' || !body.data ||
        typeof body.mimeType !== 'string' || !body.mimeType.startsWith('image/') ||
        typeof body.name !== 'string' || !body.name.trim()
      ) {
        return fail('INVALID_IMAGE_UPLOAD', 'image upload requires clientId, base64 data, mimeType, and name');
      }
    }

    const isChatSend = method === 'POST' && /^\/agent\/v1\/conversations\/[^/]+\/messages$/.test(pathname);
    const isReplySend = method === 'POST' && /^\/agent\/v1\/messages\/[^/]+\/replies$/.test(pathname);
    if (isChatSend || isReplySend) {
      const allowedKeys = ['text', 'mentions', 'editorType', 'clientId', 'title', 'emojis', 'images'];
      if (isReplySend) allowedKeys.push('replyMode');
      if (
        !body ||
        !hasOnlyKeys(body, allowedKeys) ||
        typeof body.text !== 'string' ||
        !Array.isArray(body.mentions) || body.mentions.length > 50 ||
        typeof body.editorType !== 'string' || !['simple', 'rich', 'markdown', 'post'].includes(body.editorType) ||
        (body.title !== undefined && (typeof body.title !== 'string' || Array.from(body.title.trim()).length > 256)) ||
        (body.emojis !== undefined && (!Array.isArray(body.emojis) || body.emojis.length > 100)) ||
        (body.images !== undefined && !Array.isArray(body.images)) ||
        (isReplySend && body.replyMode !== 'direct' && body.replyMode !== 'thread')
      ) {
        return fail('INVALID_RICH_MESSAGE', 'message body does not match the rich editor contract');
      }
      for (const mention of body.mentions) {
        if (
          !isRecord(mention) || !hasOnlyKeys(mention, ['userId', 'name']) ||
          typeof mention.userId !== 'string' || !mention.userId.trim() ||
          typeof mention.name !== 'string' || !mention.name.trim() ||
          !body.text.includes(`@${mention.name}`)
        ) {
          return fail('MENTION_NOT_IN_TEXT', 'every mention must have a matching @name in text');
        }
      }
      for (const emoji of (body.emojis as unknown[] | undefined) ?? []) {
        if (
          !isRecord(emoji) || !hasOnlyKeys(emoji, ['key', 'label']) ||
          typeof emoji.key !== 'string' || !emoji.key.trim() ||
          typeof emoji.label !== 'string' || !emoji.label.trim() ||
          !body.text.includes(`[${emoji.label}]`)
        ) {
          return fail('EMOJI_NOT_IN_TEXT', 'every emoji must have a matching [label] in text');
        }
      }
      for (const image of (body.images as unknown[] | undefined) ?? []) {
        if (
          !isRecord(image) || !hasOnlyKeys(image, ['id', 'key', 'name', 'width', 'height']) ||
          typeof image.id !== 'string' || !UUID_RE.test(image.id) ||
          typeof image.key !== 'string' || !image.key ||
          typeof image.name !== 'string' || !image.name ||
          !body.text.includes(`￼${image.id}￼`)
        ) {
          return fail('IMAGE_NOT_IN_TEXT', 'every image needs a UUID id and matching object-placeholder');
        }
      }
    }

    if (method === 'GET' && pathname === '/agent/v1/changes') {
      const wait = Number(query.wait);
      const limit = Number(query.limit);
      if (
        !hasOnlyKeys(query, ['kinds', 'since', 'wait', 'limit', 'items']) ||
        query.kinds !== 'message' ||
        typeof query.since !== 'string' || !query.since ||
        !Number.isInteger(wait) || wait < 0 || wait > 25 ||
        !Number.isInteger(limit) || limit < 1 || limit > 500 ||
        (query.items !== undefined && query.items !== '0' && query.items !== '1')
      ) {
        return fail('INVALID_CHANGES_QUERY', 'message changes require since, bounded wait/limit and optional items');
      }
    }

    const memberRoute = /^\/agent\/v1\/conversations\/[^/]+\/members(?:\/search)?$/.test(pathname);
    if (method === 'GET' && memberRoute) {
      const search = pathname.endsWith('/members/search');
      const limit = Number(query.limit);
      if (
        !hasOnlyKeys(query, search ? ['q', 'limit'] : ['limit', 'cursor']) ||
        !Number.isInteger(limit) || limit < 1 || limit > 100 ||
        (search && (typeof query.q !== 'string' || !query.q.trim()))
      ) {
        return fail('INVALID_MEMBER_QUERY', 'member reads require a bounded limit and search q');
      }
    }
    if (method === 'GET' && pathname === '/agent/v1/resources/emojis' && !hasOnlyKeys(query, [])) {
      return fail('INVALID_EMOJI_QUERY', 'emoji catalog accepts no query parameters');
    }
    if (method === 'GET' && /^\/agent\/v1\/media\/[^/]+$/.test(pathname) && !hasOnlyKeys(query, [])) {
      return fail('INVALID_MEDIA_QUERY', 'emoji media accepts no query parameters');
    }

    if (method === 'POST' && /^\/agent\/v1\/messages\/[^/]+\/reactions$/.test(pathname)) {
      if (
        !body ||
        !hasOnlyKeys(body, ['key']) ||
        typeof body.key !== 'string' ||
        !body.key.trim() ||
        body.key.length > 64
      ) {
        return fail('INVALID_INPUT', 'reaction body must contain only a non-empty key');
      }
    }

    if (method === 'GET' && /^\/agent\/v1\/messages\/[^/]+\/thread$/.test(pathname)) {
      if (
        !hasOnlyKeys(query, ['beforePosition', 'limit']) ||
        !/^\d+$/.test(query.limit ?? '') ||
        Number(query.limit) < 1 ||
        Number(query.limit) > 100 ||
        (query.beforePosition !== undefined && !/^\d+$/.test(query.beforePosition))
      ) {
        return fail('INVALID_THREAD_QUERY', 'thread reads accept beforePosition and a bounded limit');
      }
    }

    if (method === 'POST' && pathname === '/agent/v1/mail/drafts') {
      if (
        !body ||
        !hasOnlyKeys(body, ['to', 'cc', 'bcc', 'subject', 'html', 'threadId']) ||
        !validRecipients(body.to, true) ||
        (body.cc !== undefined && !validRecipients(body.cc, false)) ||
        (body.bcc !== undefined && !validRecipients(body.bcc, false)) ||
        (body.html !== undefined && (typeof body.html !== 'string' || body.html.length > 262_144))
      ) {
        return fail('INVALID_MAIL_DRAFT', 'mail drafts accept recipients, subject, html, and threadId only');
      }
    }

    if ((method === 'GET' && pathname === '/agent/v1/documents/read') ||
        (method === 'GET' && pathname === '/agent/v1/documents/comments')) {
      if (!isHttpUrl(query.url) || query.token !== undefined) {
        return fail('DOCUMENT_INVALID_URL', 'document routes require url, not token');
      }
    }
    if (method === 'POST' && pathname === '/agent/v1/documents/comments') {
      if (
        !body ||
        !hasOnlyKeys(body, ['url', 'content']) ||
        !isHttpUrl(body.url) ||
        typeof body.content !== 'string' ||
        !body.content.trim() ||
        body.content.length > 20_000
      ) {
        return fail('DOCUMENT_COMMENT_INVALID', 'document comments require exactly {url,content}');
      }
    }

    if (method === 'GET' && pathname === '/agent/v1/calendar/week') {
      if (
        !hasOnlyKeys(query, ['start', 'end']) ||
        !validRange(query.start, query.end, 62)
      ) {
        return fail('INVALID_CALENDAR_RANGE', 'calendar week requires start/end and at most 62 days');
      }
    }
    if (method === 'GET' && pathname === '/agent/v1/calendar/free-busy') {
      const userIds = query.userIds?.split(',');
      if (
        !hasOnlyKeys(query, ['start', 'end', 'userIds']) ||
        !validRange(query.start, query.end, 14) ||
        !validNumericIds(userIds, 1, 20)
      ) {
        return fail('INVALID_CALENDAR_REQUEST', 'free-busy requires start/end and 1..20 numeric userIds');
      }
    }
    if (method === 'GET' && pathname === '/agent/v1/calendar/search') {
      const hasStart = query.start !== undefined;
      const hasEnd = query.end !== undefined;
      if (
        !hasOnlyKeys(query, ['q', 'start', 'end']) ||
        typeof query.q !== 'string' ||
        !query.q.trim() ||
        query.q.length > 200 ||
        hasStart !== hasEnd ||
        (hasStart && !validRange(query.start, query.end))
      ) {
        return fail('INVALID_CALENDAR_REQUEST', 'calendar search requires q<=200 and paired start/end');
      }
    }
    if (method === 'POST' && pathname === '/agent/v1/calendar/events') {
      if (
        !body ||
        !hasOnlyKeys(body, [
          'calendarId', 'title', 'startAt', 'endAt', 'description', 'location',
          'attendeeUserIds', 'attendeeEmails',
        ]) ||
        typeof body.calendarId !== 'string' || !body.calendarId.trim() ||
        typeof body.title !== 'string' || !body.title.trim() || body.title.length > 500 ||
        !validRange(body.startAt, body.endAt, undefined, true) ||
        (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 4_000)) ||
        (body.location !== undefined && (typeof body.location !== 'string' || body.location.length > 500)) ||
        (body.attendeeUserIds !== undefined && !validNumericIds(body.attendeeUserIds)) ||
        (body.attendeeEmails !== undefined && (
          !Array.isArray(body.attendeeEmails) ||
          body.attendeeEmails.length > 50 ||
          body.attendeeEmails.some(value => typeof value !== 'string' || value.length > 320 || !EMAIL_RE.test(value))
        ))
      ) {
        return fail('INVALID_CALENDAR_EVENT', 'calendar event fields do not match the deployed contract');
      }
    }

    if (method === 'GET' && pathname === '/agent/v1/todos') {
      const count = Number(query.count);
      if (
        !hasOnlyKeys(query, ['count']) ||
        !/^\d+$/.test(query.count ?? '') ||
        !Number.isInteger(count) || count < 1 || count > 100
      ) {
        return fail('INVALID_TODO_QUERY', 'todos list requires only count between 1 and 100');
      }
    }
    if (method === 'POST' && pathname === '/agent/v1/todos/compose') {
      if (
        !body ||
        !hasOnlyKeys(body, ['summary', 'description', 'dueAt', 'assigneeIds']) ||
        typeof body.summary !== 'string' || !body.summary.trim() || body.summary.length > 2_000 ||
        (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 10_000)) ||
        (body.dueAt !== undefined && !isIsoDateTime(body.dueAt)) ||
        (body.assigneeIds !== undefined && !validNumericIds(body.assigneeIds))
      ) {
        return fail('INVALID_TODO', 'todo compose requires summary/dueAt/assigneeIds contract fields');
      }
    }
    if (method === 'POST' && /^\/agent\/v1\/todos\/[^/]+\/complete$/.test(pathname)) {
      if (
        !body ||
        !hasOnlyKeys(body, ['completed', 'scope', 'assigneeId']) ||
        typeof body.completed !== 'boolean' ||
        (body.scope !== 'all' && body.scope !== 'self' && body.scope !== 'assignee') ||
        (body.assigneeId !== undefined &&
          (typeof body.assigneeId !== 'string' || !/^\d+$/.test(body.assigneeId))) ||
        (body.scope === 'assignee' && typeof body.assigneeId !== 'string')
      ) {
        return fail('INVALID_TODO_COMPLETE', 'assignee scope requires a numeric assigneeId');
      }
    }

    return true;
  }

  private toWireMessage(message: OpenLarkMessageItem): Record<string, unknown> {
    const { text, ...metadata } = message;
    return {
      ...metadata,
      ...(text !== undefined
        ? { parts: [{ type: 'text', text }], textPreview: text }
        : {}),
    };
  }

  private toWireMember(member: MockOpenLarkMemberItem): Record<string, unknown> {
    const { name, isBot: _isBot, ...rest } = member;
    return {
      ...rest,
      userId: member.userId,
      displayName: member.displayName ?? name ?? member.userId,
      enName: member.enName ?? '',
      namePinyin: member.namePinyin ?? '',
      userType: member.userType ?? 'user',
    };
  }

  private makeSendResult(messageId: string, prefix: string): Record<string, unknown> {
    return {
      messageId,
      openMessageId: `om_${prefix}_${messageId}`,
      senderName: this.user.name,
      sentAt: new Date().toISOString(),
    };
  }

  private findMessage(messageId: string): OpenLarkMessageItem | undefined {
    for (const conv of this.conversationsByFeedId.values()) {
      const found = conv.messages.find(message => message.messageId === messageId);
      if (found) return { ...found, feedId: found.feedId ?? conv.feedId };
    }
    return undefined;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }
    const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
    const { body: parsedBody, rawBody } = hasBody
      ? await this.readBody(req)
      : { body: undefined, rawBody: undefined };
    const body = parsedBody as Record<string, unknown> | undefined;

    this.requests.push({
      method,
      pathname: url.pathname,
      query,
      headers: { ...req.headers },
      body,
      ...(rawBody !== undefined ? { rawBody } : {}),
    });

    if (!this.checkAuth(req, res)) return;
    if (!this.validateRequestContracts(method, url.pathname, query, body, res)) return;

    const matchedDelay = this.routeDelays
      .filter(entry => entry.method === method && url.pathname.startsWith(entry.pathPrefix))
      .sort((a, b) => b.pathPrefix.length - a.pathPrefix.length)[0];
    if (matchedDelay && matchedDelay.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, matchedDelay.delayMs));
    }

    const override = this.responseOverrides.get(`${method} ${url.pathname}`);
    if (override) {
      this.sendJson(res, override.status, override.body);
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/capabilities') {
      this.sendJson(res, 200, {
        version: '1.0.0',
        capabilities: ['conversations', 'messages', 'replies', 'reactions', 'members'],
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/me') {
      if (this.authMode === 'unauthenticated') {
        this.sendJson(res, 200, { authenticated: false, user: null });
        return;
      }
      this.sendJson(res, 200, { authenticated: true, user: this.user });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/changes') {
      const delayMs = this.changeBatches[0]?.delayMs ?? this.changesDelayMs;
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (query.since === 'now') {
        this.sendJson(res, 200, { items: [], nextCursor: this.coldChangeCursor, hasMore: false });
        return;
      }
      const batch = this.changeBatches.shift();
      this.sendJson(res, 200, {
        items: batch?.changes ?? [],
        nextCursor: batch?.cursor ?? query.since,
        hasMore: batch?.more ?? false,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/resources/emojis') {
      this.sendJson(res, 200, { items: this.emojiItems, groups: this.emojiGroups });
      return;
    }

    const mediaMatch = /^\/agent\/v1\/media\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && mediaMatch) {
      const key = decodeURIComponent(mediaMatch[1]!);
      const media = this.emojiMedia.get(key);
      if (!media) {
        this.sendJson(res, 404, { code: 'media_not_found', message: 'Unknown emoji media' });
        return;
      }
      res.writeHead(media.status ?? 200, {
        'Content-Type': media.contentType,
        ...(media.headers ?? {}),
      });
      res.end(media.body);
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/conversations') {
      this.sendJson(res, 200, {
        conversations: [...this.conversationsByFeedId.values()].map(conv => ({
          feedId: conv.feedId,
          openChatId: conv.openChatId,
          chatType: conv.chatType ?? 'group',
        })),
        hasMore: false,
      });
      return;
    }

    const openChatMatch = /^\/agent\/v1\/conversations\/open-chat\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && openChatMatch) {
      const openChatId = decodeURIComponent(openChatMatch[1]!);
      const conv = this.conversationsByOpenChat.get(openChatId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: `Chat not found: ${openChatId}` });
        return;
      }
      this.sendJson(res, 200, {
        feedId: conv.feedId,
        openChatId: conv.openChatId,
        chatType: conv.chatType ?? 'group',
        isP2p: conv.isP2p ?? false,
      });
      return;
    }

    const conversationMatch = /^\/agent\/v1\/conversations\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && conversationMatch) {
      const feedId = decodeURIComponent(conversationMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }
      const isP2p = conv.isP2p ?? false;
      const external = conv.isExternal ?? false;
      const chatMode = conv.chatMode ?? (isP2p ? 'direct' : 'group');
      // Faithful to the real Open Lark conversationView sparse contract:
      // isGroup/chatMode are always present, groups always carry groupTags
      // (possibly []), and external flags are omitted for internal chats.
      const wire: Record<string, unknown> = {
        feedId: conv.feedId,
        openChatId: conv.openChatId,
        chatType: conv.chatType ?? (isP2p ? 'p2p' : 'group'),
        chatMode,
        isP2p,
        isGroup: !isP2p,
        name: conv.name ?? conv.openChatId,
      };
      if (!isP2p) {
        wire.groupTags = external ? ['外部'] : [];
      }
      if (external) {
        wire[isP2p ? 'isExternal' : 'isExternalGroup'] = true;
      }
      this.sendJson(res, 200, wire);
      return;
    }

    const openMsgMatch = /^\/agent\/v1\/messages\/open-message\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && openMsgMatch) {
      if (!this.enableDirectOpenMessageRoute) {
        this.sendJson(res, 404, { code: 'route_not_found', message: 'Not implemented' });
        return;
      }
      const openMsgId = decodeURIComponent(openMsgMatch[1]!);
      const entry = this.openMessageIndex.get(openMsgId);
      if (!entry) {
        this.sendJson(res, 404, { code: 'message_not_found', message: 'Not found' });
        return;
      }
      this.sendJson(res, 200, entry);
      return;
    }

    const listMsgsMatch = /^\/agent\/v1\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'GET' && listMsgsMatch) {
      const feedId = decodeURIComponent(listMsgsMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }

      const limit = this.pageSizeOverride ?? (Number(query.limit) || 100);
      const positioned = conv.messages.map((message, index) => ({
        ...message,
        position: message.position ?? index + 1,
      }));
      let candidates = positioned;
      let offsetFromEnd = 0;
      if (query.beforePosition && /^\d+$/.test(query.beforePosition)) {
        const beforePosition = Number(query.beforePosition);
        candidates = positioned.filter(message => message.position < beforePosition);
      } else if (query.before) {
        const beforeIndex = positioned.findIndex(message => message.messageId === query.before);
        candidates = beforeIndex >= 0 ? positioned.slice(0, beforeIndex) : [];
      } else if (query.cursor && /^page:(\d+)$/.test(query.cursor)) {
        offsetFromEnd = Number(/^page:(\d+)$/.exec(query.cursor)![1]);
      }
      const end = Math.max(0, candidates.length - offsetFromEnd);
      const start = Math.max(0, end - limit);
      const slice = candidates.slice(start, end);
      const hasMore = start > 0;

      const wireSlice = slice.map(message => this.toWireMessage(message));
      if (this.paginationStyle === 'position') {
        const minPosition = slice[0]?.position;
        const nextOlderCursor = minPosition;
        this.sendJson(res, 200, {
          items: wireSlice,
          hasOlder: hasMore,
          ...(hasMore && minPosition !== undefined
            ? {
                nextOlderCursor: String(nextOlderCursor),
                minPosition: String(this.distinctOlderCursor ? Math.max(0, minPosition - 1) : minPosition),
              }
            : minPosition !== undefined ? { minPosition: String(minPosition) } : {}),
        });
      } else {
        this.sendJson(res, 200, {
          items: wireSlice,
          hasMore,
          ...(hasMore ? { prevCursor: `page:${offsetFromEnd + slice.length}` } : {}),
        });
      }
      return;
    }

    const membersMatch = /^\/agent\/v1\/conversations\/([^/]+)\/members(\/search)?$/.exec(url.pathname);
    if (method === 'GET' && membersMatch) {
      const feedId = decodeURIComponent(membersMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }
      const q = (query.q ?? '').trim().toLowerCase();
      const searched = membersMatch[2] && q
        ? conv.members.filter(member => {
            const wire = this.toWireMember(member);
            return ['displayName', 'enName', 'namePinyin'].some(field =>
              String(wire[field] ?? '').toLowerCase().includes(q),
            );
          })
        : conv.members;
      const limit = Number(query.limit) || 50;
      this.sendJson(res, 200, { items: searched.slice(0, limit).map(member => this.toWireMember(member)) });
      return;
    }

    if (method === 'POST' && url.pathname === '/agent/v1/search/page') {
      const feedId = String(body?.feedId ?? '');
      this.sendJson(res, 200, {
        items: (this.searchPageResults.get(feedId) ?? []).map(message => ({
          ...this.toWireMessage(message),
          ...(message.text !== undefined ? { snippet: message.text } : {}),
        })),
        hasMore: false,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/search/in-chat') {
      this.sendJson(res, 200, {
        items: (this.inChatSearchResults.get(String(query.feedId ?? '')) ?? []).map(message => ({
          ...this.toWireMessage(message),
          ...(message.text !== undefined ? { snippet: message.text } : {}),
        })),
        hasMore: false,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/search/stored') {
      this.sendJson(res, 200, {
        items: (this.storedSearchResults.get(String(query.feedId ?? '')) ?? []).map(message => ({
          ...this.toWireMessage(message),
          ...(message.text !== undefined ? { snippet: message.text } : {}),
        })),
        hasMore: false,
      });
      return;
    }

    const messageDetailMatch = /^\/agent\/v1\/messages\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && messageDetailMatch) {
      const message = this.findMessage(decodeURIComponent(messageDetailMatch[1]!));
      if (!message) {
        this.sendJson(res, 404, { code: 'message_not_found', message: 'Message not found' });
        return;
      }
      this.sendJson(res, 200, { attachments: [], item: this.toWireMessage(message) });
      return;
    }

    if (method === 'POST' && url.pathname === '/agent/v1/image-uploads') {
      const key = `image_key_${this.nextImageSeq++}`;
      this.uploadedImages.push({ body: body ?? {}, key });
      this.sendJson(res, 200, { key });
      return;
    }

    const imageMatch = /^\/agent\/v1\/conversations\/([^/]+)\/images$/.exec(url.pathname);
    if (method === 'POST' && imageMatch) {
      const feedId = decodeURIComponent(imageMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      this.sentImages.push({ feedId, body: body ?? {}, messageId });
      this.sendJson(res, 200, this.makeSendResult(messageId, 'image'));
      return;
    }

    const fileMatch = /^\/agent\/v1\/conversations\/([^/]+)\/files$/.exec(url.pathname);
    if (method === 'POST' && fileMatch) {
      const feedId = decodeURIComponent(fileMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      this.sentFiles.push({ feedId, query, bytes: rawBody ?? Buffer.alloc(0), messageId });
      this.sendJson(res, 200, this.makeSendResult(messageId, 'file'));
      return;
    }

    const sendChatMatch = /^\/agent\/v1\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'POST' && sendChatMatch) {
      if (this.sendDelayMs > 0) await new Promise(r => setTimeout(r, this.sendDelayMs));
      const feedId = decodeURIComponent(sendChatMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      this.sentMessages.push({ kind: 'chat', targetId: feedId, body: body ?? {}, messageId });
      this.sendJson(res, 200, this.makeSendResult(messageId, 'sent'));
      return;
    }

    const replyMatch = /^\/agent\/v1\/messages\/([^/]+)\/replies$/.exec(url.pathname);
    if (method === 'POST' && replyMatch) {
      if (this.sendDelayMs > 0) await new Promise(r => setTimeout(r, this.sendDelayMs));
      const targetId = decodeURIComponent(replyMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      const kind = body?.replyMode === 'direct' ? 'direct' : 'thread';
      this.sentMessages.push({ kind, targetId, body: body ?? {}, messageId });
      this.sendJson(res, 200, this.makeSendResult(messageId, 'reply'));
      return;
    }

    const reactMatch = /^\/agent\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
    if (method === 'POST' && reactMatch) {
      const messageId = decodeURIComponent(reactMatch[1]!);
      const emoji = String(body?.key ?? '');
      this.reactions.push({ action: 'add', messageId, emoji });
      this.sendJson(res, 200, { ok: true, messageId, emojiType: emoji });
      return;
    }

    const delReactMatch = /^\/agent\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && delReactMatch) {
      const messageId = decodeURIComponent(delReactMatch[1]!);
      const emoji = decodeURIComponent(delReactMatch[2]!);
      this.reactions.push({ action: 'remove', messageId, emoji });
      this.sendJson(res, 200, { ok: true });
      return;
    }

    this.sendJson(res, 404, { code: 'not_found', message: `Unknown route ${method} ${url.pathname}` });
  }
}
