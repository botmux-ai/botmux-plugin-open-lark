import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.equal(status.status, 200);
    assert.deepEqual(status.json.capabilities, ['status', 'send', 'react', 'inbound']);
    assert.equal((status.json.features as Record<string, unknown>).inboundPoll, true);
    assert.deepEqual(status.json.user, {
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
    assert.equal(statusPost.status, 200);
    assert.deepEqual(statusPost.json.capabilities, ['status', 'send', 'react', 'inbound']);
    assert.equal((statusPost.json.features as Record<string, unknown>).inboundPoll, true);

    const unauthenticated = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      token: '',
      body: { platform: 'lark', since: 'now', waitSec: 0 },
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(ctx.mock.requests.some(request => request.pathname === '/agent/v1/changes'), false);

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
    assert.equal(cold.status, 200, cold.rawText);
    assert.equal(cold.json.ok, true);
    assert.equal(cold.json.cursor, 'cursor-cold');
    assert.equal(cold.json.more, false);
    assert.deepEqual(cold.json.events, []);
    assert.deepEqual(cold.json.messages, []);
    assert.deepEqual(cold.json.self, {
      id: SELF_ID,
      userId: SELF_ID,
      openId: 'ou_self_inbound',
      unionId: 'on_self_inbound',
      name: 'Self User',
      email: 'self@example.invalid',
    });
    assert.equal(ctx.mock.changeBatches.length, 1, 'Cold start must not consume/replay queued history');
    const changesRequest = ctx.mock.requests.find(request => request.pathname === '/agent/v1/changes');
    assert.equal(changesRequest?.method, 'GET');
    assert.deepEqual(changesRequest?.query, {
      kinds: 'message',
      since: 'now',
      wait: '25',
      limit: '1',
      items: '0',
    });
    assert.ok(!cold.rawText.includes(AGENT_TOKEN));
    assert.ok(!cold.rawText.includes(BRIDGE_TOKEN));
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
    assert.equal(response.status, 200, response.rawText);
    assert.equal(response.json.cursor, 'cursor-1');
    assert.equal(response.json.more, true);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    assert.deepEqual(response.json.events, response.json.messages);
    assert.equal(events.length, 3, response.rawText);
    const [group, p2p, own] = events;
    assert.ok(group && p2p && own);
    assert.equal(group.eventId, GROUP_MESSAGE);
    assert.equal(group.providerMessageId, GROUP_MESSAGE);
    assert.equal(group.openMessageId, 'om_inbound_group_0101');
    assert.equal(group.chatId, 'oc_inbound_group');
    assert.equal(group.providerChatId, GROUP_FEED);
    assert.equal(group.openChatId, 'oc_inbound_group');
    assert.equal(group.chatType, 'group');
    assert.equal(group.chatMode, 'group');
    assert.equal(group.chatName, '无 Bot 测试群');
    assert.equal(group.isExternal, false);
    assert.equal(group.rootMessageId, ROOT_MESSAGE);
    assert.equal(group.parentMessageId, ROOT_MESSAGE);
    assert.equal(group.threadId, 'thread-inbound-1');
    assert.equal(group.sender.senderType, 'user');
    assert.equal(group.sender.isSelf, false);
    assert.equal(group.text, '@self /botmux hi');
    assert.equal(group.hasAttachments, true);
    assert.equal(group.createdAtMs, 1764501000123);
    assert.deepEqual(group.mentions, [
      {
        key: '@_user_1',
        userId: SELF_ID,
        openId: 'ou_self_inbound',
        unionId: 'on_self_inbound',
        name: 'Self User',
        isSelf: true,
      },
    ]);
    assert.ok(!response.rawText.includes('file-key-not-exposed'));
    assert.equal(p2p.chatType, 'p2p');
    assert.equal(p2p.chatMode, 'direct');
    assert.equal(p2p.chatId, 'oc_inbound_p2p');
    assert.equal(p2p.text, '真人私聊消息');
    assert.equal(own.sender.isSelf, true);
    assert.equal(events.some(event => ['7620761272321400103', '7620761272321400104', '7620761272321400105'].includes(event.providerMessageId)), false);
    for (const request of ctx.mock.requests) {
      assert.ok(!/read-position|read-all|unread|ack|pins/.test(request.pathname), request.pathname);
      if (request.pathname !== '/botmux/im-user-bridge/inbound/poll') {
        assert.equal(request.method, 'GET', 'Inbound upstream reads must only use GET');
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
    assert.equal(cached.status, 200, cached.rawText);
    assert.equal((cached.json.events as unknown[]).length, 1);
    assert.equal(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}`), false);
    assert.equal(ctx.mock.requests.some(request => request.pathname === '/agent/v1/me'), false);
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
    assert.equal(response.status, 200, response.rawText);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.providerMessageId, messageId);
    assert.equal(events[0]?.text, '@self /botmux hydrated');
    assert.equal(events[0]?.mentions[0]?.isSelf, true);
    assert.equal(events[0]?.mentions[0]?.userId, SELF_ID);
    assert.equal(ctx.mock.requests.filter(request => request.pathname === `/agent/v1/messages/${messageId}`).length, 1);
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
    assert.equal(response.status, 200, response.rawText);
    const messages = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    assert.equal(messages.length, 2, response.rawText);
    assert.equal(messages[0]?.providerMessageId, '42001');
    assert.equal(messages[0]?.openMessageId, 'om_compact_42001');
    assert.equal(messages[0]?.createdAtMs, 1764501000222);
    assert.equal(messages[0]?.sender.userId, OTHER_ID);
    assert.equal(messages[0]?.text, '@self /botmux real fixture');
    assert.equal(messages[0]?.mentions[0]?.userId, SELF_ID);
    assert.equal(messages[0]?.mentions[0]?.isSelf, true);
    assert.equal(
      messages[1]?.providerMessageId,
      '42002',
      'Default items=0 must emit an event hydrated from numeric nested MessageView item.id',
    );
    assert.equal(messages[1]?.text, 'thin envelope detail');
    assert.equal((response.json.self as Record<string, unknown>).id, SELF_ID);
    const request = ctx.mock.requests.filter(item => item.pathname === '/agent/v1/changes').at(-1);
    assert.equal(request?.query.since, 'cursor-cold');
    assert.equal(request?.query.wait, '0');
    assert.equal(request?.query.items, '0');
    assert.equal(request?.query.cursor, undefined);
    assert.equal(request?.query.waitSec, undefined);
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
    assert.equal(response.status, 200, response.rawText);
    assert.equal(response.json.cursor, 'cursor-after-degraded-enrich');
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    assert.equal(events.length, 2);
    assert.equal(events[0]?.text, '@self /botmux degraded');
    assert.equal(events[0]?.chatId, 'oc_inbound_group');
    assert.equal(events[1]?.providerChatId, '7620761272321499999');
    assert.equal(events[1]?.chatId, '7620761272321499999');
    assert.equal(events[1]?.isExternal, true, 'Unknown external scope must fail conservatively');
    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    assert.ok(telemetryRaw, 'Expected one structured inbound telemetry record');
    const telemetry = JSON.parse(telemetryRaw) as Record<string, unknown>;
    assert.equal(telemetry.dropped, 3);
    assert.equal(telemetry.degraded, 3);
    assert.equal(telemetry.parseNull, 1);
    assert.equal(telemetry.missingFeedId, 1);
    assert.equal(telemetry.emptyEnvelope, 1);
    assert.equal(telemetry.detailDegraded, 2);
    assert.equal(telemetry.conversationDegraded, 1);
    assert.ok(!response.rawText.includes(AGENT_TOKEN));
    assert.ok(!ctx.warnings.join('\n').includes(AGENT_TOKEN));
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
    assert.equal(response.status, 200, response.rawText);
    const messages = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.text, 'full content survives budget exhaustion');
    assert.equal(messages[0]?.chatId, GROUP_FEED);
    assert.equal(ctx.mock.requests.some(request => /^\/agent\/v1\/messages\/\d+$/.test(request.pathname)), false);
    assert.equal(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}`), false);
    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    assert.ok(telemetryRaw);
    const telemetry = JSON.parse(telemetryRaw) as Record<string, unknown>;
    assert.equal(telemetry.budgetExhausted, 2);
    assert.equal(telemetry.dropped, 1);
    assert.equal(telemetry.degraded, 2);
    assert.equal(telemetry.emptyEnvelope, 1);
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
    assert.equal(waited.status, 200, waited.rawText);
    assert.ok(Date.now() - startedAt >= 40, 'Bridge must not return before the upstream long poll');
    assert.equal(waited.json.cursor, 'cursor-long-poll');
    const request = ctx.mock.requests.filter(item => item.pathname === '/agent/v1/changes').at(-1);
    assert.equal(request?.query.wait, '1');
    assert.equal(request?.query.items, '0');
    assert.equal(request?.query.waitSec, undefined);
    assert.equal(request?.query.cursor, undefined);
    assert.equal(request?.query.limit, '50');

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
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.json.code, 'upstream_timeout');
    assert.ok(!timedOut.rawText.includes(AGENT_TOKEN));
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
    assert.equal(response.status, 503);
    assert.equal(response.json.code, 'CHANGES_UNAVAILABLE');
    assert.match(String(response.json.message), /changes journal.*enable/i);
    assert.ok(!response.rawText.includes(AGENT_TOKEN));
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
    assert.equal(quote.status, 200, quote.rawText);
    assert.equal(quote.json.messageId, quote.json.providerMessageId);
    assert.equal(typeof quote.json.openMessageId, 'string');
    assert.equal(ctx.mock.sentMessages[0]?.kind, 'direct');
    assert.equal(ctx.mock.sentMessages[0]?.targetId, GROUP_MESSAGE);
    assert.equal(ctx.mock.sentMessages[0]?.body.replyMode, 'direct');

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
    assert.equal(thread.status, 200, thread.rawText);
    assert.equal(thread.json.messageId, thread.json.providerMessageId);
    assert.equal(ctx.mock.sentMessages[1]?.kind, 'thread');
    assert.equal(ctx.mock.sentMessages[1]?.targetId, ROOT_MESSAGE);
    assert.equal(ctx.mock.sentMessages[1]?.body.replyMode, 'thread');
    assert.equal(ctx.mock.requests.some(request => request.pathname.includes('/open-message/')), false);
    assert.equal(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${GROUP_FEED}/messages`), false);
    assert.equal(ctx.mock.requests.some(request => request.pathname.includes('/open-chat/')), false);
  });
});
