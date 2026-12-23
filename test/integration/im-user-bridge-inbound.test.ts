import { afterEach, describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOpenLarkService, type RunningOpenLarkService } from '../../src/service/runner.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { loopbackHttpRequest } from '../../src/openlark/client.ts';
import type { ImUserBridgeInboundEvent } from '../../src/types.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

const BRIDGE_TOKEN = 'host-inbound-bridge-secret-token-0123456789';
const AGENT_TOKEN = 'ol_inbound_agent_token_must_never_leak_987654321';
const SELF_ID = '7001002003004005001';
const OTHER_ID = '7001002003004005002';
const GROUP_FEED = '7620761272321400100';
const P2P_FEED = '7620761272321400200';
const GROUP_MESSAGE = '7620761272321400101';
const ROOT_MESSAGE = '7620761272321400099';
const INBOUND_PATH = '/botmux/im-user-bridge/inbound/poll';

async function bridgeCall(opts: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  token?: string;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  const response = await loopbackHttpRequest({
    host: '127.0.0.1',
    port: opts.port,
    method: opts.method,
    path: opts.path,
    headers: {
      Host: `127.0.0.1:${opts.port}`,
      ...(opts.token === '' ? {} : { Authorization: `Bearer ${opts.token ?? BRIDGE_TOKEN}` }),
      'X-Botmux-Plugin-Id': 'open-lark',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: 20_000,
  });
  const rawText = response.body.toString('utf8');
  return { status: response.status, json: JSON.parse(rawText) as Record<string, unknown>, rawText };
}

interface TestContext {
  mock: MockOpenLarkServer;
  service: RunningOpenLarkService;
  tmp: string;
  warnings: string[];
  close(): Promise<void>;
}

async function setup(opts: { inboundEnrichBudgetMs?: number } = {}): Promise<TestContext> {
  const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-inbound-it-'));
  const mock = new MockOpenLarkServer({
    validToken: AGENT_TOKEN,
    user: {
      id: SELF_ID,
      userId: SELF_ID,
      openId: 'ou_self_inbound',
      unionId: 'on_self_inbound',
      name: 'Self User',
      email: 'self@example.invalid',
    },
  });
  mock.addConversation({
    feedId: GROUP_FEED,
    openChatId: 'oc_inbound_group',
    chatType: 'group',
    chatMode: 'group',
    isP2p: false,
    isExternal: false,
    name: '无 Bot 测试群',
    messages: [
      { messageId: ROOT_MESSAGE, createTimeMs: 1764500999000, text: 'Numeric thread root' },
      { messageId: GROUP_MESSAGE, createTimeMs: 1764501000000, text: '@self /botmux hi' },
    ],
    members: [],
  });
  mock.addConversation({
    feedId: P2P_FEED,
    openChatId: 'oc_inbound_p2p',
    chatType: 'p2p',
    chatMode: 'direct',
    isP2p: true,
    isExternal: false,
    name: 'Alice',
    messages: [],
    members: [],
  });
  const baseUrl = await mock.start();
  const config = createDefaultConfig();
  config.openLark.baseUrl = baseUrl;
  await savePluginSettings(tmp, config, AGENT_TOKEN);
  const warnings: string[] = [];
  const service = await startOpenLarkService({
    pluginHome: tmp,
    port: 0,
    imUserBridgeToken: BRIDGE_TOKEN,
    inboundEnrichBudgetMs: opts.inboundEnrichBudgetMs,
    warn: message => warnings.push(message),
  });
  return {
    mock,
    service,
    tmp,
    warnings,
    async close() {
      await service.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    },
  };
}

function textChange(messageId: string, feedId: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    changeId: `change-${messageId}`,
    kind: 'message',
    message: {
      messageId,
      feedId,
      createTimeMs: 1764501000000,
      sender: { userId: OTHER_ID, openId: 'ou_other_inbound', name: 'Alice', userType: 'user' },
      parts: [{ type: 'text', text }],
      ...extra,
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('imUserBridge generic read-only inbound polling', () => {
  it('advertises inbound, enforces bridge auth, and cold-starts at since=now without replay', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    const status = await bridgeCall({
      port: ctx.service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/status?fresh=1',
    });
    expect(status.status).toBe(200);
    expect(status.json.capabilities).toEqual(['status', 'send', 'react', 'inbound']);
    expect((status.json.features as Record<string, unknown>).inboundPoll).toBe(true);
    expect(status.json.user).toEqual({
      id: SELF_ID,
      name: 'Self User',
      userId: SELF_ID,
      openId: 'ou_self_inbound',
      unionId: 'on_self_inbound',
      email: 'self@example.invalid',
    });
    const statusPost = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/status',
      body: { platform: 'lark' },
    });
    expect(statusPost.status).toBe(200);
    expect(statusPost.json.capabilities).toEqual(['status', 'send', 'react', 'inbound']);
    expect((statusPost.json.features as Record<string, unknown>).inboundPoll).toBe(true);

    const unauthenticated = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      token: '',
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    expect(unauthenticated.status).toBe(401);
    expect(ctx.mock.requests.some(request => request.pathname === '/agent/v1/changes')).toBe(false);

    ctx.mock.changeBatches.push({
      cursor: 'must-not-replay',
      changes: [textChange('7620761272321400999', GROUP_FEED, 'old history')],
    });
    const cold = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', sessionId: 'session-cold', since: 'now', waitSec: 99, limit: 0 },
    });
    expect(cold.status, cold.rawText).toBe(200);
    expect(cold.json.ok).toBe(true);
    expect(cold.json.cursor).toBe('cursor-cold');
    expect(cold.json.more).toBe(false);
    expect(cold.json.events).toEqual([]);
    expect(cold.json.messages).toEqual([]);
    expect(cold.json.self).toEqual({
      id: SELF_ID,
      userId: SELF_ID,
      openId: 'ou_self_inbound',
      unionId: 'on_self_inbound',
      name: 'Self User',
      email: 'self@example.invalid',
    });
    expect(ctx.mock.changeBatches.length, 'Cold start must not consume/replay queued history').toBe(1);
    const changesRequest = ctx.mock.requests.find(request => request.pathname === '/agent/v1/changes');
    expect(changesRequest?.method).toBe('GET');
    expect(changesRequest?.query).toEqual({
      kinds: 'message',
      since: 'now',
      wait: '25',
      limit: '1',
      items: '0',
    });
    expect(!cold.rawText.includes(AGENT_TOKEN)).toBeTruthy();
    expect(!cold.rawText.includes(BRIDGE_TOKEN)).toBeTruthy();
  });

  it('maps group @self, p2p, own messages, filters system/removals, and caches conversation metadata', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-1',
      more: true,
      changes: [
        {
          changeId: 'change-group-mention',
          message: {
            messageId: GROUP_MESSAGE,
            feedId: GROUP_FEED,
            openMessageId: 'om_inbound_group_0101',
            createTimeMs: 1764501000123,
            sender: { userId: OTHER_ID, openId: 'ou_other_inbound', name: 'Alice', userType: 'user' },
            rootMessageId: ROOT_MESSAGE,
            parentMessageId: ROOT_MESSAGE,
            threadId: 'thread-inbound-1',
            mentions: [
              {
                key: '@_user_1',
                id: { user_id: SELF_ID, open_id: 'ou_self_inbound', union_id: 'on_self_inbound' },
                name: 'Self User',
              },
            ],
            parts: [
              { type: 'mention', text: '@self', userId: SELF_ID, name: 'Self User' },
              { type: 'text', text: ' /botmux hi\u0000' },
              { type: 'file', fileKey: 'file-key-not-exposed' },
            ],
          },
        },
        textChange('7620761272321400201', P2P_FEED, '真人私聊消息'),
        textChange('7620761272321400102', GROUP_FEED, '我自己发出的消息', {
          isMine: true,
          sender: { userId: SELF_ID, openId: 'ou_self_inbound', name: 'Self User', userType: 'user' },
        }),
        textChange('7620761272321400103', GROUP_FEED, 'system must not replay', {
          isSystem: true,
          messageTypeName: 'SYSTEM',
        }),
        textChange('7620761272321400104', GROUP_FEED, 'recalled must not replay', { recalled: true }),
        {
          changeId: 'change-delete',
          changeType: 'message_delete',
          message: { messageId: '7620761272321400105', feedId: GROUP_FEED },
        },
        { seq: 901, at: 1764501000200, kind: 'message', op: 'recall', id: 9106, feedId: GROUP_FEED },
        { seq: 902, at: 1764501000201, kind: 'message', op: 'delete', id: 9107, feedId: GROUP_FEED, gone: true },
      ],
    });
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', sessionId: 'session-resume', since: 'cursor-cold', waitSec: 0, limit: 30 },
    });
    expect(response.status, response.rawText).toBe(200);
    expect(response.json.cursor).toBe('cursor-1');
    expect(response.json.more).toBe(true);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(response.json.events).toEqual(response.json.messages);
    expect(events.length, response.rawText).toBe(3);
    const [group, p2p, own] = events;
    expect(group && p2p && own).toBeTruthy();
    if (!group || !p2p || !own) throw new Error('expected group, p2p, and own inbound events');
    expect(group.eventId).toBe(GROUP_MESSAGE);
    expect(group.providerMessageId).toBe(GROUP_MESSAGE);
    expect(group.openMessageId).toBe('om_inbound_group_0101');
    expect(group.chatId).toBe('oc_inbound_group');
    expect(group.providerChatId).toBe(GROUP_FEED);
    expect(group.openChatId).toBe('oc_inbound_group');
    expect(group.chatType).toBe('group');
    expect(group.chatMode).toBe('group');
    expect(group.chatName).toBe('无 Bot 测试群');
    expect(group.isExternal).toBe(false);
    expect(group.rootMessageId).toBe(ROOT_MESSAGE);
    expect(group.parentMessageId).toBe(ROOT_MESSAGE);
    expect(group.threadId).toBe('thread-inbound-1');
    expect(group.sender.senderType).toBe('user');
    expect(group.sender.isSelf).toBe(false);
    expect(group.text).toBe('@self /botmux hi');
    expect(group.hasAttachments).toBe(true);
    expect(group.createdAtMs).toBe(1764501000123);
    expect(group.mentions).toEqual([
      {
        key: '@_user_1',
        userId: SELF_ID,
        openId: 'ou_self_inbound',
        unionId: 'on_self_inbound',
        name: 'Self User',
        isSelf: true,
      },
    ]);
    expect(!response.rawText.includes('file-key-not-exposed')).toBeTruthy();
    expect(p2p.chatType).toBe('p2p');
    expect(p2p.chatMode).toBe('direct');
    expect(p2p.chatId).toBe('oc_inbound_p2p');
    expect(p2p.text).toBe('真人私聊消息');
    expect(own.sender.isSelf).toBe(true);
    expect(events.some(event => ['7620761272321400103', '7620761272321400104', '7620761272321400105'].includes(event.providerMessageId))).toBe(false);
    for (const request of ctx.mock.requests) {
      expect(!/read-position|read-all|unread|ack|pins/.test(request.pathname), request.pathname).toBeTruthy();
      if (request.pathname !== '/botmux/im-user-bridge/inbound/poll') {
        expect(request.method, 'Inbound upstream reads must only use GET').toBe('GET');
      }
    }

    ctx.mock.changeBatches.push({
      cursor: 'cursor-2',
      changes: [textChange('7620761272321400106', GROUP_FEED, '缓存后的新消息')],
    });
    ctx.mock.resetRequests();
    const cached = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', cursor: 'cursor-1', waitSec: 0 },
    });
    expect(cached.status, cached.rawText).toBe(200);
    expect((cached.json.events as unknown[]).length).toBe(1);
    // Routing metadata may be cached, but external scope is a security
    // authorization and must be re-confirmed with a fresh detail fetch on
    // every poll (a group can gain an external member since the last poll).
    expect(
      ctx.mock.requests.filter(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}`).length,
      'external scope must be freshly re-confirmed',
    ).toBe(1);
    expect(ctx.mock.requests.some(request => request.pathname === '/agent/v1/me')).toBe(false);
  });

  it('hydrates mentions from numeric nested MessageView item.id when text-only parts contain an @ prefix', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    const messageId = '7620761272321400250';
    ctx.mock.setResponse('GET', `/agent/v1/messages/${messageId}`, {
      attachments: [],
      item: {
        id: messageId,
        feedId: GROUP_FEED,
        parts: [
          { type: 'mention', text: '@self', userId: SELF_ID, openId: 'ou_self_inbound', name: 'Self User' },
          { type: 'text', text: ' /botmux hydrated' },
        ],
      },
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-hydrated-mention',
      changes: [textChange(messageId, GROUP_FEED, '@self /botmux hydrated')],
    });
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', cursor: 'cursor-cold', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(1);
    expect(events[0]?.providerMessageId).toBe(messageId);
    expect(events[0]?.text).toBe('@self /botmux hydrated');
    expect(events[0]?.mentions[0]?.isSelf).toBe(true);
    expect(events[0]?.mentions[0]?.userId).toBe(SELF_ID);
    expect(ctx.mock.requests.filter(request => request.pathname === `/agent/v1/messages/${messageId}`).length).toBe(1);
  });

  it('parses sanitized real changes envelopes and compact details without losing the outer numeric id', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    const where = {
      feedId: GROUP_FEED,
      openChatId: 'oc_inbound_group',
      chatType: 'group',
      chatMode: 'group',
      isExternal: false,
      name: 'No Bot Group',
    };
    ctx.mock.setResponse('GET', '/agent/v1/messages/42001', {
      item: {
        id: 'msg:42001',
        author: { id: OTHER_ID, name: 'Alice', userType: 'user' },
        time: 1764501000222,
        text: '@self /botmux real fixture',
        where,
        signals: { isMine: false, isAtMe: true, openMessageId: 'om_compact_42001' },
        parts: [
          { type: 'at', refId: SELF_ID, isAtMe: true, text: '@self', name: 'Self User' },
          { type: 'text', text: ' /botmux real fixture' },
        ],
      },
    });
    ctx.mock.setResponse('GET', '/agent/v1/messages/42002', {
      item: {
        id: '42002',
        author: { id: OTHER_ID, name: 'Alice', userType: 'user' },
        time: 1764501000223,
        text: 'thin envelope detail',
        where,
        signals: { isMine: false },
        parts: [{ type: 'text', text: 'thin envelope detail' }],
      },
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-real-fixture',
      changes: [
        {
          seq: 101,
          at: 1764501000222,
          kind: 'message',
          op: 'add',
          id: 42001,
          feedId: GROUP_FEED,
          item: {
            id: 'msg:42001',
            author: { id: OTHER_ID, name: 'Alice', userType: 'user' },
            time: 1764501000222,
            text: '@self /botmux real fixture',
            where,
            signals: { isMine: false, isAtMe: true, openMessageId: 'om_compact_42001' },
          },
        },
        { seq: 102, at: 1764501000223, kind: 'message', op: 'add', id: 42002, feedId: GROUP_FEED },
      ],
    });
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', sessionId: 'session-real-fixture', since: 'cursor-cold', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const messages = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(messages.length, response.rawText).toBe(2);
    expect(messages[0]?.providerMessageId).toBe('42001');
    expect(messages[0]?.openMessageId).toBe('om_compact_42001');
    expect(messages[0]?.createdAtMs).toBe(1764501000222);
    expect(messages[0]?.sender.userId).toBe(OTHER_ID);
    expect(messages[0]?.text).toBe('@self /botmux real fixture');
    expect(messages[0]?.mentions[0]?.userId).toBe(SELF_ID);
    expect(messages[0]?.mentions[0]?.isSelf).toBe(true);
    expect(messages[1]?.providerMessageId, 'Default items=0 must emit an event hydrated from numeric nested MessageView item.id').toBe('42002');
    expect(messages[1]?.text).toBe('thin envelope detail');
    expect((response.json.self as Record<string, unknown>).id).toBe(SELF_ID);
    const request = ctx.mock.requests.filter(item => item.pathname === '/agent/v1/changes').at(-1);
    expect(request?.query.since).toBe('cursor-cold');
    expect(request?.query.wait).toBe('0');
    expect(request?.query.items).toBe('0');
    expect(request?.query.cursor).toBe(undefined);
    expect(request?.query.waitSec).toBe(undefined);
  });

  it('degrades per-message detail and metadata failures while advancing the cursor safely', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    ctx.mock.setResponse(
      'GET',
      '/agent/v1/messages/7620761272321400301',
      { code: 'detail_failed', message: `private credential ${AGENT_TOKEN}` },
      500,
    );
    ctx.mock.changeBatches.push({
      cursor: 'cursor-after-degraded-enrich',
      changes: [
        {
          changeId: 'preview-only',
          message: {
            messageId: '7620761272321400301',
            feedId: GROUP_FEED,
            textPreview: '@self /botmux degraded',
            sender: { userId: OTHER_ID, name: 'Alice' },
          },
        },
        textChange('7620761272321400302', '7620761272321499999', 'metadata missing'),
        { seq: 103, kind: 'message', op: 'add', item: { id: 'msg:not-numeric' } },
        { seq: 104, kind: 'message', op: 'add', id: 42003, feedId: GROUP_FEED },
        textChange('7620761272321400303', '', 'missing feed id'),
      ],
    });
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', cursor: 'cursor-cold', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    expect(response.json.cursor).toBe('cursor-after-degraded-enrich');
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(2);
    expect(events[0]?.text).toBe('@self /botmux degraded');
    expect(events[0]?.chatId).toBe('oc_inbound_group');
    expect(events[1]?.providerChatId).toBe('7620761272321499999');
    expect(events[1]?.chatId).toBe('7620761272321499999');
    expect(events[1]?.isExternal, 'Unknown external scope must fail conservatively').toBe(true);
    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    expect(telemetryRaw, 'Expected one structured inbound telemetry record').toBeTruthy();
    if (!telemetryRaw) throw new Error('missing inbound telemetry record');
    const telemetry = JSON.parse(telemetryRaw) as Record<string, unknown>;
    expect(telemetry.dropped).toBe(3);
    expect(telemetry.degraded).toBe(3);
    expect(telemetry.parseNull).toBe(1);
    expect(telemetry.missingFeedId).toBe(1);
    expect(telemetry.emptyEnvelope).toBe(1);
    expect(telemetry.detailDegraded).toBe(2);
    expect(telemetry.conversationDegraded).toBe(1);
    expect(!response.rawText.includes(AGENT_TOKEN)).toBeTruthy();
    expect(!ctx.warnings.join('\n').includes(AGENT_TOKEN)).toBeTruthy();
  });

  it('enforces a total enrichment budget and never emits an unhydrated thin envelope', async () => {
    const ctx = await setup({ inboundEnrichBudgetMs: 0 });
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-budget-exhausted',
      changes: [
        textChange('7620761272321400350', GROUP_FEED, 'full content survives budget exhaustion'),
        { seq: 105, kind: 'message', op: 'add', id: 42004, feedId: GROUP_FEED },
      ],
    });
    ctx.mock.resetRequests();
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-cold', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const messages = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(messages.length).toBe(1);
    expect(messages[0]?.text).toBe('full content survives budget exhaustion');
    expect(messages[0]?.chatId).toBe(GROUP_FEED);
    expect(ctx.mock.requests.some(request => /^\/agent\/v1\/messages\/\d+$/.test(request.pathname))).toBe(false);
    expect(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}`)).toBe(false);
    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    expect(telemetryRaw).toBeTruthy();
    if (!telemetryRaw) throw new Error('missing budget telemetry record');
    const telemetry = JSON.parse(telemetryRaw) as Record<string, unknown>;
    expect(telemetry.budgetExhausted).toBe(2);
    expect(telemetry.dropped).toBe(1);
    expect(telemetry.degraded).toBe(2);
    expect(telemetry.emptyEnvelope).toBe(1);
  });

  it('waits for long polling without premature timeout and sanitizes upstream timeout errors', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    ctx.mock.changeBatches.push({ cursor: 'cursor-long-poll', changes: [], delayMs: 60 });
    const startedAt = Date.now();
    const waited = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', cursor: 'cursor-cold', waitSec: 1, limit: 50 },
    });
    expect(waited.status, waited.rawText).toBe(200);
    expect(Date.now() - startedAt >= 40, 'Bridge must not return before the upstream long poll').toBeTruthy();
    expect(waited.json.cursor).toBe('cursor-long-poll');
    const request = ctx.mock.requests.filter(item => item.pathname === '/agent/v1/changes').at(-1);
    expect(request?.query.wait).toBe('1');
    expect(request?.query.items).toBe('0');
    expect(request?.query.waitSec).toBe(undefined);
    expect(request?.query.cursor).toBe(undefined);
    expect(request?.query.limit).toBe('50');

    ctx.mock.setResponse(
      'GET',
      '/agent/v1/changes',
      { code: 'upstream_timeout', message: `long poll timed out ${AGENT_TOKEN}` },
      504,
    );
    const timedOut = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', cursor: 'cursor-long-poll', waitSec: 1 },
    });
    expect(timedOut.status).toBe(504);
    expect(timedOut.json.code).toBe('upstream_timeout');
    expect(!timedOut.rawText.includes(AGENT_TOKEN)).toBeTruthy();
  });

  it('surfaces a clear CHANGES_UNAVAILABLE signal when the upstream journal is disabled', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse(
      'GET',
      '/agent/v1/changes',
      { code: 'CHANGES_UNAVAILABLE', message: `changes journal disabled ${AGENT_TOKEN}` },
      503,
    );
    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    expect(response.status).toBe(503);
    expect(response.json.code).toBe('CHANGES_UNAVAILABLE');
    expect(String(response.json.message)).toMatch(/changes journal.*enable/i);
    expect(!response.rawText.includes(AGENT_TOKEN)).toBeTruthy();
  });

  it('sends quote and thread replies directly with numeric feed and provider message IDs', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    const quote = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        platform: 'lark',
        chatId: GROUP_FEED,
        scope: 'chat',
        replyToMessageId: GROUP_MESSAGE,
        text: '数字 ID 引用回复',
      },
    });
    expect(quote.status, quote.rawText).toBe(200);
    expect(quote.json.messageId).toBe(quote.json.providerMessageId);
    expect(typeof quote.json.openMessageId).toBe('string');
    expect(ctx.mock.sentMessages[0]?.kind).toBe('direct');
    expect(ctx.mock.sentMessages[0]?.targetId).toBe(GROUP_MESSAGE);
    expect(ctx.mock.sentMessages[0]?.body.replyMode).toBe('direct');

    const thread = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        platform: 'lark',
        chatId: GROUP_FEED,
        scope: 'thread',
        rootMessageId: ROOT_MESSAGE,
        text: '数字 ID 话题回复',
      },
    });
    expect(thread.status, thread.rawText).toBe(200);
    expect(thread.json.messageId).toBe(thread.json.providerMessageId);
    expect(ctx.mock.sentMessages[1]?.kind).toBe('thread');
    expect(ctx.mock.sentMessages[1]?.targetId).toBe(ROOT_MESSAGE);
    expect(ctx.mock.sentMessages[1]?.body.replyMode).toBe('thread');
    expect(ctx.mock.requests.some(request => request.pathname.includes('/open-message/'))).toBe(false);
    expect(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}/messages`)).toBe(false);
    expect(ctx.mock.requests.some(request => request.pathname.includes('/open-chat/'))).toBe(false);
  });
});
