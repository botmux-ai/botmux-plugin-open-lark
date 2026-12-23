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

const BRIDGE_TOKEN = 'host-inbound-p0-bridge-secret-token-0123456789';
const AGENT_TOKEN = 'ol_p0_agent_token_must_never_leak_987654321';
const SELF_ID = '7001002003004005001';
const OTHER_ID = '7001002003004005002';

const INT_GROUP_FEED = '7620761272321500100';
const INT_P2P_FEED = '7620761272321500200';
const EXT_GROUP_FLAG_FEED = '7620761272321500300';
const EXT_GROUP_TAG_FEED = '7620761272321500400';
const EXT_P2P_FEED = '7620761272321500500';
const FAIL_FEED = '7620761272321500600';
const LONG_FEED = '7620761272321500700';
const MONO_FEED = '7620761272321500800';
const PARTIAL_FEED = '7620761272321500900';
const ALIAS_FEED = '7620761272321501000';
const CUSTOM_TAG_FEED = '7620761272321501100';
const SECRET_FEED = '7620761272321501200';
const FLIP_FEED = '7620761272321501300';
const BUDGET_FEED = '7620761272321501400';

const INBOUND_PATH = '/botmux/im-user-bridge/inbound/poll';

// Exact host protocol text rule (botmux Core protocol.ts).
const HOST_FORBIDDEN_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const HOST_MAX_TEXT_LENGTH = 8_000;

async function bridgeCall(opts: {
  port: number;
  method: 'POST';
  path: string;
  body?: unknown;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  const response = await loopbackHttpRequest({
    host: '127.0.0.1',
    port: opts.port,
    method: opts.method,
    path: opts.path,
    headers: {
      Host: `127.0.0.1:${opts.port}`,
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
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
  const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-p0-it-'));
  const mock = new MockOpenLarkServer({
    validToken: AGENT_TOKEN,
    user: {
      id: SELF_ID,
      userId: SELF_ID,
      openId: 'ou_self_p0',
      unionId: 'on_self_p0',
      name: 'Self User',
      email: 'self@example.invalid',
    },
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

function textChange(messageId: string, feedId: string, text: string): Record<string, unknown> {
  return {
    changeId: `change-${messageId}`,
    kind: 'message',
    message: {
      messageId,
      feedId,
      createTimeMs: 1764501000000,
      sender: { userId: OTHER_ID, openId: 'ou_other_p0', name: 'Alice', userType: 'user' },
      parts: [{ type: 'text', text }],
    },
  };
}

function sparseConversation(feedId: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { feedId, ...extra };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('P0 inbound fixes: external scope + text protocol safety', () => {
  it('maps the real sparse conversation contract to correct isExternal values', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);

    // Exact Open Lark /agent/v1/conversations/:feedId sparse shapes.
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${INT_GROUP_FEED}`, sparseConversation(INT_GROUP_FEED, {
      openChatId: 'oc_p0_internal_group',
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
      name: '内部群',
    }));
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${INT_P2P_FEED}`, sparseConversation(INT_P2P_FEED, {
      isGroup: false,
      chatMode: 'direct',
      name: 'Alice',
    }));
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${EXT_GROUP_FLAG_FEED}`, sparseConversation(EXT_GROUP_FLAG_FEED, {
      isGroup: true,
      chatMode: 'group',
      groupTags: ['外部'],
      isExternalGroup: true,
    }));
    // External group whose only marker is the localized tag (no boolean flag).
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${EXT_GROUP_TAG_FEED}`, sparseConversation(EXT_GROUP_TAG_FEED, {
      isGroup: true,
      chatMode: 'group',
      groupTags: ['External'],
    }));
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${EXT_P2P_FEED}`, sparseConversation(EXT_P2P_FEED, {
      isGroup: false,
      chatMode: 'direct',
      isExternal: true,
    }));

    ctx.mock.changeBatches.push({
      cursor: 'cursor-p0-matrix',
      changes: [
        textChange('7620761272321600001', INT_GROUP_FEED, 'internal group hello'),
        textChange('7620761272321600002', INT_P2P_FEED, 'internal p2p hello'),
        textChange('7620761272321600003', EXT_GROUP_FLAG_FEED, 'external flag group'),
        textChange('7620761272321600004', EXT_GROUP_TAG_FEED, 'external tag group'),
        textChange('7620761272321600005', EXT_P2P_FEED, 'external p2p'),
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p0-matrix', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length, response.rawText).toBe(5);
    const byFeed = new Map(events.map(event => [event.providerChatId, event]));

    expect(byFeed.get(INT_GROUP_FEED)?.isExternal).toBe(false);
    expect(byFeed.get(INT_GROUP_FEED)?.chatType).toBe('group');
    expect(byFeed.get(INT_P2P_FEED)?.isExternal).toBe(false);
    expect(byFeed.get(INT_P2P_FEED)?.chatType).toBe('p2p');
    expect(byFeed.get(EXT_GROUP_FLAG_FEED)?.isExternal).toBe(true);
    expect(byFeed.get(EXT_GROUP_TAG_FEED)?.isExternal).toBe(true);
    expect(byFeed.get(EXT_P2P_FEED)?.isExternal).toBe(true);
  });

  it('fails closed to isExternal=true when conversation metadata fetch fails', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse(
      'GET',
      `/agent/v1/conversations/${FAIL_FEED}`,
      { code: 'conversation_unavailable', message: 'boom' },
      500,
    );
    const inlineHintFeed = '7620761272321500601';
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p0-fail',
      changes: [
        textChange('7620761272321600010', FAIL_FEED, 'metadata fetch failed'),
        // Even an explicit internal hint inside the change must not be trusted
        // once the complete detail cannot be confirmed.
        {
          changeId: 'change-inline-hint',
          kind: 'message',
          message: {
            messageId: '7620761272321600011',
            feedId: inlineHintFeed,
            createTimeMs: 1764501000000,
            sender: { userId: OTHER_ID, name: 'Alice' },
            where: { feedId: inlineHintFeed, kind: 'group', isExternal: false },
            parts: [{ type: 'text', text: 'inline false hint ignored' }],
          },
        },
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p0-fail', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(2);
    for (const event of events) {
      expect(event.isExternal, `feed ${event.providerChatId} must fail closed`).toBe(true);
    }

    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    expect(telemetryRaw).toBeTruthy();
    const telemetry = JSON.parse(telemetryRaw!) as Record<string, unknown>;
    expect(telemetry.conversationDegraded).toBe(2);
  });

  it('fails closed when the enrichment budget is exhausted before metadata loads', async () => {
    const ctx = await setup({ inboundEnrichBudgetMs: 0 });
    cleanups.push(ctx.close);
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p0-budget',
      changes: [textChange('7620761272321600020', INT_GROUP_FEED, 'budget exhausted')],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p0-budget', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(1);
    expect(events[0]?.isExternal, 'budget exhaustion must stay fail-closed').toBe(true);
    expect(ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${INT_GROUP_FEED}`)).toBe(false);
  });

  it('sanitizes an 18,391-char poison-pill text with controls and emoji to protocol shape', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${LONG_FEED}`, sparseConversation(LONG_FEED, {
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    }));

    // 18,391 characters, with forbidden controls and an emoji near the end.
    const emoji = '😀';
    const longText = `\x00[log] ${'payload '.repeat(3_000)}\x07\x7f ${emoji} tail`;
    expect(longText.length).toBeGreaterThan(18_391);
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p0-long',
      changes: [textChange('7620761272321600030', LONG_FEED, longText)],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p0-long', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(1);
    const text = events[0]!.text;
    expect(text.length, 'text must be within the host 8000-unit limit').toBeLessThanOrEqual(HOST_MAX_TEXT_LENGTH);
    expect(text.length).toBe(8_000);
    expect(HOST_FORBIDDEN_CONTROL_RE.test(text), 'no forbidden C0/DEL controls may remain').toBe(false);
    expect(/[\ud800-\udbff]$/.test(text), 'must not end on a split high surrogate').toBe(false);

    // Every event in the envelope must satisfy the host text rule.
    for (const event of events) {
      expect(typeof event.text).toBe('string');
      expect(event.text.length).toBeLessThanOrEqual(HOST_MAX_TEXT_LENGTH);
      expect(HOST_FORBIDDEN_CONTROL_RE.test(event.text)).toBe(false);
    }
  });

  it('P1-1: explicit inline isExternal=true stays true even when the detail synthesizes internal', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${MONO_FEED}`, {
      feedId: MONO_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p1-mono',
      changes: [
        {
          changeId: 'change-mono',
          kind: 'message',
          message: {
            messageId: '7620761272321600101',
            feedId: MONO_FEED,
            createTimeMs: 1764501000000,
            sender: { userId: OTHER_ID, name: 'Alice' },
            where: { feedId: MONO_FEED, kind: 'group', isExternal: true },
            parts: [{ type: 'text', text: 'inline external evidence' }],
          },
        },
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p1-mono', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(1);
    expect(events[0]?.isExternal, 'explicit external evidence must be monotonic').toBe(true);
  });

  it('P1-2: a shape-incomplete conversation detail fails closed', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    // Only feedId + chatMode: the weak OR criterion used to call this complete.
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${PARTIAL_FEED}`, {
      feedId: PARTIAL_FEED,
      chatMode: 'group',
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p1-partial',
      changes: [textChange('7620761272321600110', PARTIAL_FEED, 'partial detail')],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p1-partial', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events[0]?.isExternal).toBe(true);
  });

  it('P1-3: independent tag aliases OR correctly and custom substring tags stay internal', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${ALIAS_FEED}`, {
      feedId: ALIAS_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
      group_tags: ['外部'],
    });
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${CUSTOM_TAG_FEED}`, {
      feedId: CUSTOM_TAG_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: ['非外部'],
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p1-tags',
      changes: [
        textChange('7620761272321600120', ALIAS_FEED, 'snake tag wins'),
        textChange('7620761272321600121', CUSTOM_TAG_FEED, 'custom tag stays internal'),
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p1-tags', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    const byFeed = new Map(events.map(event => [event.providerChatId, event]));
    expect(byFeed.get(ALIAS_FEED)?.isExternal).toBe(true);
    expect(byFeed.get(CUSTOM_TAG_FEED)?.isExternal, '非外部 is not the canonical external tag').toBe(false);
  });

  it('P2-1: redacts a registered token before truncating across the 8000 boundary', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${SECRET_FEED}`, {
      feedId: SECRET_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    // 7990 x then the registered agent token straddles the 8000 cut.
    const secretText = `${'x'.repeat(7_990)}${AGENT_TOKEN}tail`;
    expect(secretText.length).toBeGreaterThan(8_000);
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p2-secret',
      changes: [textChange('7620761272321600130', SECRET_FEED, secretText)],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p2-secret', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events[0]!.text.length).toBe(8_000);
    expect(events[0]!.text).not.toContain(AGENT_TOKEN);
    expect(events[0]!.text).not.toContain(AGENT_TOKEN.slice(0, 10));
    expect(response.rawText).not.toContain(AGENT_TOKEN);
    expect(response.rawText).not.toContain(AGENT_TOKEN.slice(0, 10));
  });

  it('P2-2: re-confirms external scope on every poll instead of serving the 60s internal cache', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    const conversationPath = `/agent/v1/conversations/${FLIP_FEED}`;
    ctx.mock.setResponse('GET', conversationPath, {
      feedId: FLIP_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    const countConversationGets = () =>
      ctx.mock.requests.filter(request => request.pathname === conversationPath).length;

    ctx.mock.changeBatches.push({
      cursor: 'cursor-flip-1',
      changes: [textChange('7620761272321600140', FLIP_FEED, 'before flip')],
    });
    const first = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-flip-1', waitSec: 0 },
    });
    expect(first.status, first.rawText).toBe(200);
    expect((first.json.messages as ImUserBridgeInboundEvent[])[0]?.isExternal).toBe(false);
    expect(countConversationGets()).toBe(1);

    // Upstream group gains an external member / cross-tenant flag.
    ctx.mock.setResponse('GET', conversationPath, {
      feedId: FLIP_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: ['外部'],
      isExternalGroup: true,
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-flip-2',
      changes: [textChange('7620761272321600141', FLIP_FEED, 'after flip')],
    });
    const second = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-flip-2', waitSec: 0 },
    });
    expect(second.status, second.rawText).toBe(200);
    expect((second.json.messages as ImUserBridgeInboundEvent[])[0]?.isExternal).toBe(true);
    expect(countConversationGets(), 'second poll must re-fetch scope').toBe(2);
  });

  it('P2-3: keeps the serialized double-alias response under 1 MiB by same-since limit shrink', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${BUDGET_FEED}`, {
      feedId: BUDGET_FEED,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    const longText = '字'.repeat(8_000);
    const ids = Array.from({ length: 22 }, (_, index) => `7620761272322${String(1_000 + index)}`);
    const fullBatch = ids.map((id, index) =>
      textChange(id, BUDGET_FEED, `${longText}-${index}`),
    );
    // The same prefix the halved-limit re-read would return from the real
    // cursor-based upstream. The queue mock serves it on the second /changes.
    const prefixBatch = fullBatch.slice(0, 6);
    ctx.mock.changeBatches.push({ cursor: 'cursor-budget-full', changes: fullBatch });
    ctx.mock.changeBatches.push({ cursor: 'cursor-budget-prefix', changes: prefixBatch });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-budget', waitSec: 0, limit: 50 },
    });
    expect(response.status, response.rawText).toBe(200);
    const wireBytes = Buffer.byteLength(response.rawText, 'utf8');
    expect(wireBytes, `response ${wireBytes} bytes must stay under Core 1 MiB`).toBeLessThanOrEqual(1024 * 1024);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(6);
    expect(events.map(event => event.providerMessageId)).toEqual(ids.slice(0, 6));
    // Cursor belongs to the smaller re-read page so the tail is re-delivered.
    expect(response.json.cursor).toBe('cursor-budget-prefix');
    const changesGets = ctx.mock.requests.filter(request => request.pathname === '/agent/v1/changes');
    expect(changesGets.length, 'initial pull + same-since shrink re-pull').toBe(2);
    for (const event of events) {
      expect(event.text.length).toBeLessThanOrEqual(8_000);
    }
  });

  it('P1-deadline: a long-poll wait longer than enrichment budget must not consume it (delayed thin envelope)', async () => {
    // Enrichment budget is 500ms but /changes waits 1200ms before returning a
    // items:0 thin envelope. The budget must start AFTER the wait, so the
    // detail + conversation enrichment still runs and the message is delivered.
    const ctx = await setup({ inboundEnrichBudgetMs: 500 });
    cleanups.push(ctx.close);
    const feedId = '7620761272323000200';
    const messageId = '7620761272323000201';
    ctx.mock.setResponse('GET', `/agent/v1/messages/${messageId}`, {
      item: {
        id: messageId,
        feedId,
        where: { feedId, kind: 'group' },
        author: { id: OTHER_ID, name: 'Alice', userType: 'user' },
        time: 1764501000000,
        text: 'delayed thin message body',
        parts: [{ type: 'text', text: 'delayed thin message body' }],
      },
    });
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${feedId}`, {
      feedId,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-delayed-c1',
      delayMs: 1_200,
      changes: [
        // Thin compact envelope: numeric id + feedId only, no item/parts/text.
        { seq: 201, kind: 'message', op: 'add', id: messageId, feedId },
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-delayed', waitSec: 20 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length, 'delayed thin message must not be silently dropped').toBe(1);
    expect(events[0]?.text).toBe('delayed thin message body');
    expect(events[0]?.isExternal).toBe(false);
    // Cursor legitimately advances only because the message was delivered.
    expect(response.json.cursor).toBe('cursor-delayed-c1');
    expect(
      ctx.mock.requests.some(request => request.pathname === `/agent/v1/messages/${messageId}`),
      'detail enrichment must run after the long wait',
    ).toBe(true);
    expect(
      ctx.mock.requests.some(request => request.pathname === `/agent/v1/conversations/${feedId}`),
      'conversation scope enrichment must run after the long wait',
    ).toBe(true);
  }, 30_000);

  it('P3: captures inline external evidence before message-detail merge (detail false must not overwrite)', async () => {
    const ctx = await setup();
    cleanups.push(ctx.close);
    const feedId = '7620761272325000300';
    const messageId = '7620761272325000301';
    // Detail enrichment returns a complete INTERNAL conversation whose
    // sparse-synthesized isExternal:false would spread over the inline true.
    ctx.mock.setResponse('GET', `/agent/v1/messages/${messageId}`, {
      item: {
        id: messageId,
        feedId,
        isGroup: true,
        chatMode: 'group',
        groupTags: [],
        author: { id: OTHER_ID, name: 'Alice' },
        parts: [{ type: 'text', text: 'p3 merge evidence' }],
      },
    });
    ctx.mock.setResponse('GET', `/agent/v1/conversations/${feedId}`, {
      feedId,
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
    });
    ctx.mock.changeBatches.push({
      cursor: 'cursor-p3-merge',
      changes: [
        {
          seq: 301,
          kind: 'message',
          op: 'add',
          id: messageId,
          feedId,
          where: { feedId, kind: 'group', isExternal: true },
        },
      ],
    });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-p3-merge', waitSec: 0 },
    });
    expect(response.status, response.rawText).toBe(200);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(1);
    expect(events[0]?.text).toBe('p3 merge evidence');
    expect(events[0]?.isExternal, 'pre-merge inline true must remain monotonic').toBe(true);
  });

  it('P2-deadline-shrink: a slow detail re-read on the shrink page gets a fresh budget and stays internal', async () => {
    // 250ms per conversation detail. The large first page keeps workers busy
    // past the 2500ms window budget; the byte-shrink re-read must receive its
    // OWN fresh budget so the 12-message prefix is confirmed internal rather
    // than fail-closed external via a shared expired deadline.
    const ctx = await setup({ inboundEnrichBudgetMs: 2_500 });
    cleanups.push(ctx.close);
    ctx.mock.setRouteDelay('GET', '/agent/v1/conversations/', 250);

    const total = 44;
    const prefixCount = 12;
    const longText = '字'.repeat(8_000);
    const changes = Array.from({ length: total }, (_, index) => {
      const feedId = `7620761272324${String(3_000 + index)}`;
      const messageId = `7620761272324${String(4_000 + index)}`;
      ctx.mock.addConversation({
        feedId,
        openChatId: `oc_slow_${index}`,
        chatType: 'group',
        chatMode: 'group',
        isP2p: false,
        isExternal: false,
        name: `slow group ${index}`,
        messages: [],
        members: [],
      });
      return textChange(messageId, feedId, longText);
    });
    ctx.mock.changeBatches.push({ cursor: 'cursor-slow-full', changes });
    ctx.mock.changeBatches.push({ cursor: 'cursor-slow-prefix', changes: changes.slice(0, prefixCount) });

    const response = await bridgeCall({
      port: ctx.service.port,
      method: 'POST',
      path: INBOUND_PATH,
      body: { platform: 'lark', since: 'cursor-slow', waitSec: 0, limit: 50 },
    });
    expect(response.status, response.rawText).toBe(200);
    const wireBytes = Buffer.byteLength(response.rawText, 'utf8');
    expect(wireBytes).toBeLessThanOrEqual(1024 * 1024);
    const events = response.json.messages as unknown as ImUserBridgeInboundEvent[];
    expect(events.length).toBe(prefixCount);
    for (const event of events) {
      expect(event.isExternal, `shrink prefix feed ${event.providerChatId} must stay internal`).toBe(false);
    }
    expect(response.json.cursor).toBe('cursor-slow-prefix');

    const telemetryRaw = ctx.warnings.find(message => message.startsWith('{"event":"inbound_poll"'));
    expect(telemetryRaw).toBeTruthy();
    const telemetry = JSON.parse(telemetryRaw!) as Record<string, unknown>;
    expect(telemetry.budgetExhausted, 'shrink window must not exhaust its fresh budget').toBe(0);
  }, 30_000);
});
