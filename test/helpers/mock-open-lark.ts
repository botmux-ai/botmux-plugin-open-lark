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

export interface MockConversationData {
  feedId: string;
  openChatId: string;
  chatType?: string;
  isP2p?: boolean;
  messages: OpenLarkMessageItem[];
  members: OpenLarkMemberItem[];
}

export interface MockOpenLarkOptions {
  validToken?: string;
  expectedAccountIndex?: number;
  authMode?: 'ok' | 'expired' | 'unauthenticated';
  user?: { id: string; name: string; avatarUrl?: string };
  enableDirectOpenMessageRoute?: boolean;
  pageSizeOverride?: number;
  sendDelayMs?: number;
  paginationStyle?: 'legacy' | 'position';
}

interface MockResponse {
  status: number;
  body: unknown;
}

export class MockOpenLarkServer {
  readonly server: http.Server;
  port = 0;
  baseUrl = '';

  validToken: string;
  expectedAccountIndex?: number;
  authMode: 'ok' | 'expired' | 'unauthenticated';
  user: { id: string; name: string; avatarUrl?: string };
  enableDirectOpenMessageRoute: boolean;
  pageSizeOverride?: number;
  sendDelayMs: number;
  paginationStyle: 'legacy' | 'position';

  readonly requests: RecordedRequest[] = [];
  readonly conversationsByOpenChat = new Map<string, MockConversationData>();
  readonly conversationsByFeedId = new Map<string, MockConversationData>();
  readonly openMessageIndex = new Map<string, { messageId: string; feedId: string }>();
  readonly searchPageResults = new Map<string, OpenLarkMessageItem[]>();
  readonly inChatSearchResults = new Map<string, OpenLarkMessageItem[]>();
  readonly storedSearchResults = new Map<string, OpenLarkMessageItem[]>();
  readonly responseOverrides = new Map<string, MockResponse>();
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

      if (this.paginationStyle === 'position') {
        const minPosition = slice[0]?.position;
        this.sendJson(res, 200, {
          messages: slice,
          hasOlder: hasMore,
          ...(hasMore && minPosition !== undefined
            ? { nextOlderCursor: String(minPosition), minPosition: String(minPosition) }
            : minPosition !== undefined ? { minPosition: String(minPosition) } : {}),
        });
      } else {
        this.sendJson(res, 200, {
          messages: slice,
          hasMore,
          ...(hasMore ? { prevCursor: `page:${offsetFromEnd + slice.length}` } : {}),
        });
      }
      return;
    }

    const membersMatch = /^\/agent\/v1\/conversations\/([^/]+)\/members$/.exec(url.pathname);
    if (method === 'GET' && membersMatch) {
      const feedId = decodeURIComponent(membersMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }
      this.sendJson(res, 200, { members: conv.members, hasMore: false });
      return;
    }

    if (method === 'POST' && url.pathname === '/agent/v1/search/page') {
      const feedId = String(body?.feedId ?? '');
      this.sendJson(res, 200, {
        messages: this.searchPageResults.get(feedId) ?? [],
        hasMore: false,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/search/in-chat') {
      this.sendJson(res, 200, {
        messages: this.inChatSearchResults.get(String(query.feedId ?? '')) ?? [],
        hasMore: false,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/agent/v1/search/stored') {
      this.sendJson(res, 200, {
        messages: this.storedSearchResults.get(String(query.feedId ?? '')) ?? [],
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
      this.sendJson(res, 200, { message });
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
      const emoji = String(body?.emojiType ?? body?.emoji ?? '');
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
