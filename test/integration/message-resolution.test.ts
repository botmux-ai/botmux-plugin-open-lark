import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOpenLarkService, type RunningOpenLarkService } from '../../src/service/runner.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { loopbackHttpRequest } from '../../src/openlark/client.ts';
import type { OpenLarkMessageItem } from '../../src/types.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

const BRIDGE_TOKEN = 'host-bridge-shared-secret-token-resolution-0123456789';
const AGENT_TOKEN = 'ol_resolution_agent_secret_token_must_not_leak_99887766';
const FEED_ID = '7620761272321100900';
const ANCHOR_TIME = 1735689600000;

async function sendThread(port: number, body: Record<string, unknown>): Promise<{
  status: number;
  json: Record<string, unknown>;
}> {
  const res = await loopbackHttpRequest({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/botmux/im-user-bridge/send',
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'X-Botmux-Plugin-Id': 'open-lark',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    timeoutMs: 15_000,
  });
  return { status: res.status, json: JSON.parse(res.body.toString('utf8')) as Record<string, unknown> };
}

describe('deep read-only message resolution and real Open Lark pagination', () => {
  let tmp: string;
  let mock: MockOpenLarkServer;
  let service: RunningOpenLarkService;
  let deepTarget: OpenLarkMessageItem;
  let hydrationTarget: OpenLarkMessageItem;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-resolution-it-'));
    mock = new MockOpenLarkServer({
      validToken: AGENT_TOKEN,
      paginationStyle: 'position',
      distinctOlderCursor: true,
    });
    const messages: OpenLarkMessageItem[] = Array.from({ length: 650 }, (_, index) => ({
      messageId: (7620761272321200000n + BigInt(index)).toString(),
      openMessageId: `om_history_${index}`,
      createTimeMs: ANCHOR_TIME + index * 60_000,
      senderName: index % 2 === 0 ? 'Test Sender' : 'Other Participant',
      text: index === 0
        ? 'Ancient release planning root with unique identifying details'
        : index === 10
          ? 'Old topic requiring indexed text discovery and safe detail hydration'
          : `History message ${index}`,
      position: index + 1,
    }));
    deepTarget = messages[0]!;
    hydrationTarget = messages[10]!;
    mock.addConversation({
      openChatId: 'oc_deep_history',
      feedId: FEED_ID,
      chatType: 'group',
      messages,
      members: [],
    });
    const mockUrl = await mock.start();
    const config = createDefaultConfig();
    config.openLark.baseUrl = mockUrl;
    await savePluginSettings(tmp, config, AGENT_TOKEN);
    service = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: BRIDGE_TOKEN,
    });
  });

  afterAll(async () => {
    await service.close();
    await mock.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    mock.resetRequests();
    mock.sentMessages.length = 0;
    mock.searchPageResults.clear();
    mock.inChatSearchResults.clear();
    mock.storedSearchResults.clear();
  });

  it('uses hasOlder/nextOlderCursor as beforePosition and finds a >500-message-deep root through read-only time-window search', async () => {
    const { openMessageId: _omitted, ...searchCandidate } = deepTarget;
    mock.searchPageResults.set(FEED_ID, [searchCandidate]);

    const result = await sendThread(service.port, {
      chatId: 'oc_deep_history',
      scope: 'thread',
      rootMessageId: deepTarget.openMessageId,
      rootMessageAnchor: {
        createTimeMs: deepTarget.createTimeMs,
        senderName: deepTarget.senderName,
        textSnippet: 'Ancient release planning root with unique...',
      },
      text: 'Reply to the deep history root',
      clientRequestId: 'deep-history-search-001',
    });
    expect(result.status).toBe(200);
    expect(mock.sentMessages.length).toBe(1);
    expect(mock.sentMessages[0]?.kind).toBe('thread');
    expect(mock.sentMessages[0]?.targetId).toBe(deepTarget.messageId);

    const listCalls = mock.requests.filter(
      request => request.method === 'GET' && request.pathname === `/agent/v1/conversations/${FEED_ID}/messages`,
    );
    expect(listCalls.length, 'Only the bounded five recent pages should be scanned').toBe(5);
    expect(listCalls[0]?.query.tail).toBe('1');
    expect(listCalls.slice(1).map(request => request.query.beforePosition), 'nextOlderCursor must take precedence over the deliberately different minPosition').toEqual(['551', '451', '351', '251']);
    for (const request of listCalls.slice(1)) {
      expect(request.query.beforePosition, 'Real Open Lark pagination must use beforePosition').toBeTruthy();
      expect(request.query.cursor).toBe(undefined);
      expect(request.query.before).toBe(undefined);
    }

    const searchCall = mock.requests.find(request => request.pathname === '/agent/v1/search/page');
    expect(searchCall).toBeTruthy();
    if (!searchCall) throw new Error('expected /search/page request');
    expect(searchCall.method).toBe('POST');
    const searchBody = searchCall.body as Record<string, unknown>;
    expect(searchBody.tab).toBe('messages');
    expect(searchBody.feedId).toBe(FEED_ID);
    expect(searchBody.query).toBe('');
    expect(searchBody.startTime).toBe(Math.floor(ANCHOR_TIME / 1000) - 300);
    expect(searchBody.endTime).toBe(Math.ceil(ANCHOR_TIME / 1000) + 300);
    expect(searchBody.allHistory).toBe(true);
    expect(searchBody.limit).toBe(50);

    for (const request of mock.requests) {
      expect(!/read-position|read-all|unread/.test(request.pathname)).toBeTruthy();
    }

    mock.resetRequests();
    const cached = await sendThread(service.port, {
      chatId: 'oc_deep_history',
      scope: 'thread',
      rootMessageId: deepTarget.openMessageId,
      text: 'Cached deep history follow-up',
    });
    expect(cached.status).toBe(200);
    expect(mock.requests.filter(request => request.pathname.includes('/messages')).length).toBe(1);
    expect(mock.requests[0]?.method).toBe('POST');
    expect(mock.requests[0]?.pathname).toBe(`/agent/v1/messages/${deepTarget.messageId}/replies`);
  });

  it('falls back to in-chat text search and hydrates only a bounded read-only candidate detail', async () => {
    mock.inChatSearchResults.set(FEED_ID, [{ messageId: hydrationTarget.messageId }]);
    const result = await sendThread(service.port, {
      chatId: 'oc_deep_history',
      scope: 'thread',
      rootMessageId: hydrationTarget.openMessageId,
      rootMessageAnchor: {
        textSnippet: 'Old topic requiring indexed text discovery...',
      },
      text: 'Reply after safe in-chat hydration',
    });
    expect(result.status).toBe(200);
    expect(mock.sentMessages[0]?.targetId).toBe(hydrationTarget.messageId);
    const inChat = mock.requests.find(request => request.pathname === '/agent/v1/search/in-chat');
    expect(inChat).toBeTruthy();
    if (!inChat) throw new Error('expected /search/in-chat request');
    expect(inChat.query.feedId).toBe(FEED_ID);
    expect(inChat.query.q).toBe('Old topic requiring indexed text discovery...');
    expect(inChat.query.limit).toBe('30');
    expect(mock.requests.filter(request => request.pathname === `/agent/v1/messages/${hydrationTarget.messageId}`).length).toBe(1);
    expect(!mock.requests.some(request => request.pathname === '/agent/v1/search/page')).toBeTruthy();
    expect(!mock.requests.some(request => /read-position|read-all|unread/.test(request.pathname))).toBeTruthy();
  });

  it('remains fail-closed when deep search has no high-confidence match', async () => {
    const result = await sendThread(service.port, {
      chatId: 'oc_deep_history',
      scope: 'thread',
      rootMessageId: 'om_definitely_not_present',
      rootMessageAnchor: {
        createTimeMs: ANCHOR_TIME,
        senderName: 'Unknown Sender',
        textSnippet: 'Unique text that cannot match any stored candidate',
      },
      text: 'This must never be posted at top level',
    });
    expect(result.status).toBe(404);
    expect(result.json.code).toBe('thread_root_not_found');
    expect(mock.sentMessages.length).toBe(0);
    expect(mock.requests.some(request => request.pathname === '/agent/v1/search/page')).toBeTruthy();
    expect(mock.requests.some(request => request.pathname === '/agent/v1/search/in-chat')).toBeTruthy();
    expect(!mock.requests.some(request => /read-position|read-all|unread/.test(request.pathname))).toBeTruthy();
  });
});
