import http from 'node:http';
import type { OpenLarkMemberItem, OpenLarkMessageItem } from '../../src/types.ts';

export interface RecordedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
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

  readonly requests: RecordedRequest[] = [];
  readonly conversationsByOpenChat = new Map<string, MockConversationData>();
  readonly conversationsByFeedId = new Map<string, MockConversationData>();
  readonly openMessageIndex = new Map<string, { messageId: string; feedId: string }>();
  readonly sentMessages: Array<{
    kind: 'chat' | 'thread';
    targetId: string;
    body: Record<string, unknown>;
    messageId: string;
  }> = [];
  readonly reactions: Array<{
    action: 'add' | 'remove';
    messageId: string;
    emoji: string;
  }> = [];

  private nextMessageSeq = 7620761272321200001n;

  constructor(opts: MockOpenLarkOptions = {}) {
    this.validToken = opts.validToken ?? 'ol_test_secret_token_9876543210';
    this.expectedAccountIndex = opts.expectedAccountIndex;
    this.authMode = opts.authMode ?? 'ok';
    this.user = opts.user ?? {
      id: '7001002003004005001',
      name: 'Alice Tester',
      avatarUrl: 'https://example.invalid/avatar.png',
    };
    this.enableDirectOpenMessageRoute = opts.enableDirectOpenMessageRoute ?? false;
    this.pageSizeOverride = opts.pageSizeOverride;
    this.sendDelayMs = opts.sendDelayMs ?? 0;

    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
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

  private readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('error', reject);
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      });
    });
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

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }
    const body = method === 'POST' || method === 'PUT' ? await this.readJson(req) : undefined;

    this.requests.push({
      method,
      pathname: url.pathname,
      query,
      headers: { ...req.headers },
      body,
    });

    if (!this.checkAuth(req, res)) return;

    // GET /agent/v1/capabilities
    if (method === 'GET' && url.pathname === '/agent/v1/capabilities') {
      this.sendJson(res, 200, {
        version: '1.0.0',
        capabilities: ['conversations', 'messages', 'replies', 'reactions', 'members'],
      });
      return;
    }

    // GET /agent/v1/me
    if (method === 'GET' && url.pathname === '/agent/v1/me') {
      if (this.authMode === 'unauthenticated') {
        this.sendJson(res, 200, { authenticated: false, user: null });
        return;
      }
      this.sendJson(res, 200, {
        authenticated: true,
        user: this.user,
      });
      return;
    }

    // GET /agent/v1/conversations/open-chat/:openChatId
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

    // Optional GET /agent/v1/messages/open-message/:openMessageId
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

    // GET /agent/v1/conversations/:feedId/messages
    const listMsgsMatch = /^\/agent\/v1\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'GET' && listMsgsMatch) {
      const feedId = decodeURIComponent(listMsgsMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }

      // Messages stored newest-last; tail=1 returns newest page first, cursor paginates backwards
      const limit = this.pageSizeOverride ?? (Number(query.limit) || 100);
      const total = conv.messages.length;
      const offsetFromEnd = query.cursor && /^page:(\d+)$/.test(query.cursor)
        ? Number(/^page:(\d+)$/.exec(query.cursor)![1])
        : 0;
      const end = Math.max(0, total - offsetFromEnd);
      const start = Math.max(0, end - limit);
      const slice = conv.messages.slice(start, end);
      const hasMore = start > 0;

      this.sendJson(res, 200, {
        messages: slice,
        hasMore,
        ...(hasMore ? { prevCursor: `page:${offsetFromEnd + slice.length}` } : {}),
      });
      return;
    }

    // GET /agent/v1/conversations/:feedId/members
    const membersMatch = /^\/agent\/v1\/conversations\/([^/]+)\/members$/.exec(url.pathname);
    if (method === 'GET' && membersMatch) {
      const feedId = decodeURIComponent(membersMatch[1]!);
      const conv = this.conversationsByFeedId.get(feedId);
      if (!conv) {
        this.sendJson(res, 404, { code: 'chat_not_found', message: 'Conversation not found' });
        return;
      }
      this.sendJson(res, 200, {
        members: conv.members,
        hasMore: false,
      });
      return;
    }

    // POST /agent/v1/conversations/:feedId/messages
    const sendChatMatch = /^\/agent\/v1\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'POST' && sendChatMatch) {
      if (this.sendDelayMs > 0) {
        await new Promise(r => setTimeout(r, this.sendDelayMs));
      }
      const feedId = decodeURIComponent(sendChatMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      this.sentMessages.push({
        kind: 'chat',
        targetId: feedId,
        body: body ?? {},
        messageId,
      });
      this.sendJson(res, 200, {
        messageId,
        openMessageId: `om_sent_${messageId}`,
        senderName: this.user.name,
        sentAt: new Date().toISOString(),
      });
      return;
    }

    // POST /agent/v1/messages/:rootId/replies
    const replyMatch = /^\/agent\/v1\/messages\/([^/]+)\/replies$/.exec(url.pathname);
    if (method === 'POST' && replyMatch) {
      if (this.sendDelayMs > 0) {
        await new Promise(r => setTimeout(r, this.sendDelayMs));
      }
      const rootId = decodeURIComponent(replyMatch[1]!);
      const messageId = (this.nextMessageSeq++).toString();
      this.sentMessages.push({
        kind: 'thread',
        targetId: rootId,
        body: body ?? {},
        messageId,
      });
      this.sendJson(res, 200, {
        messageId,
        openMessageId: `om_reply_${messageId}`,
        senderName: this.user.name,
        sentAt: new Date().toISOString(),
      });
      return;
    }

    // POST /agent/v1/messages/:messageId/reactions
    const reactMatch = /^\/agent\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
    if (method === 'POST' && reactMatch) {
      const messageId = decodeURIComponent(reactMatch[1]!);
      const emoji = String(body?.emojiType ?? body?.emoji ?? '');
      this.reactions.push({ action: 'add', messageId, emoji });
      this.sendJson(res, 200, { ok: true, messageId, emojiType: emoji });
      return;
    }

    // DELETE /agent/v1/messages/:messageId/reactions/:emoji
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
