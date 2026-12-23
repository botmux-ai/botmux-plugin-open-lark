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
});
