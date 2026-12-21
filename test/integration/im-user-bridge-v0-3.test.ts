import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOpenLarkService, type RunningOpenLarkService } from '../../src/service/runner.ts';
import { ImUserBridgeEngine } from '../../src/bridge/engine.ts';
import { PersistentIdCache } from '../../src/state/cache.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { loopbackHttpRequest } from '../../src/openlark/client.ts';
import { IM_USER_BRIDGE_FEATURES } from '../../src/types.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

const BRIDGE_TOKEN = 'host-bridge-shared-secret-token-v03-0123456789';
const AGENT_TOKEN = 'ol_v03_agent_secret_token_must_not_leak_99887766';
const FEED_ID = '7620761272321300000';
const ROOT_ID = '7620761272321300001';
const QUOTE_ID = '7620761272321300002';
const INLINE = '￼';
const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function bridgeCall(opts: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  token?: string;
  extraHeaders?: Record<string, string>;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; rawText: string; json: Record<string, unknown> }> {
  const res = await loopbackHttpRequest({
    host: '127.0.0.1',
    port: opts.port,
    method: opts.method,
    path: opts.path,
    headers: {
      Host: `127.0.0.1:${opts.port}`,
      ...(opts.token === undefined ? { Authorization: `Bearer ${BRIDGE_TOKEN}` } : opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      'X-Botmux-Plugin-Id': 'open-lark',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.extraHeaders ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: 20_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });
  const rawText = res.body.toString('utf8');
  let json: Record<string, unknown> = {};
  if ((res.headers['content-type'] ?? '').toString().includes('application/json')) {
    json = JSON.parse(rawText) as Record<string, unknown>;
  }
  return { status: res.status, headers: res.headers, body: res.body, rawText, json };
}

function imageAttachment(inlineId?: string): Record<string, unknown> {
  return {
    kind: 'image',
    name: 'inline.png',
    mimeType: 'image/png',
    dataBase64: Buffer.from('v03-inline-image').toString('base64'),
    width: 320,
    height: 200,
    ...(inlineId ? { inlineId } : {}),
  };
}

describe('imUserBridge v0.3 backward-compatible protocol extensions', () => {
  let tmp: string;
  let mock: MockOpenLarkServer;
  let service: RunningOpenLarkService;

  before(async () => {
    tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-v03-it-'));
    mock = new MockOpenLarkServer({ validToken: AGENT_TOKEN });
    mock.addConversation({
      openChatId: 'oc_v03_group',
      feedId: FEED_ID,
      chatType: 'group',
      isP2p: false,
      messages: [
        { messageId: ROOT_ID, createTimeMs: 1764501000000, text: 'Thread root' },
        { messageId: QUOTE_ID, createTimeMs: 1764501001000, text: 'Quote target' },
      ],
      members: [
        {
          userId: '7001002003004005101',
          displayName: 'Member One',
          enName: 'member.one',
          namePinyin: 'memberone',
          userType: 'user',
          avatarUrl: 'https://example.invalid/private-avatar.png',
          description: `private ${AGENT_TOKEN}`,
        },
        {
          userId: '7001002003004005102',
          displayName: 'Automation Agent',
          enName: 'automation',
          namePinyin: 'automation',
          userType: 'agent',
          avatarUrl: 'https://example.invalid/private-agent.png',
        },
        {
          userId: '7001002003004005103',
          displayName: 'Member Three',
          enName: 'member.three',
          namePinyin: 'memberthree',
          userType: 'user',
        },
        {
          userId: '7001002003004005104',
          displayName: 'Legacy App',
          enName: 'legacy.app',
          namePinyin: 'legacyapp',
          userType: 'app',
          isBot: true,
        },
      ],
    });
    mock.addConversation({
      openChatId: 'oc_v03_p2p',
      feedId: '7620761272321300099',
      chatType: 'p2p',
      isP2p: true,
      messages: [],
      members: [
        { userId: '7001002003004005101', displayName: 'Member One', userType: 'user' },
      ],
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

  after(async () => {
    await service.close();
    await mock.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    mock.resetRequests();
    mock.sentMessages.length = 0;
    mock.sentImages.length = 0;
    mock.sentFiles.length = 0;
    mock.uploadedImages.length = 0;
    mock.reactions.length = 0;
  });

  it('advertises every v0.3 feature and extension endpoint alongside additive inbound capability', async () => {
    const status = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/status?fresh=1',
    });
    assert.equal(status.status, 200);
    assert.deepEqual(status.json.capabilities, ['status', 'send', 'react', 'inbound']);
    assert.deepEqual(status.json.features, IM_USER_BRIDGE_FEATURES);
    assert.deepEqual(status.json.features, {
      image: true,
      file: true,
      quote: true,
      react: true,
      inboundPoll: true,
      mentions: true,
      emojis: true,
      richText: true,
      postTitle: true,
      inlineImages: true,
      maxImageBytes: 7340032,
      maxFileBytes: 20971520,
      maxAttachments: 5,
      endpoints: {
        members: '/botmux/im-user-bridge/members',
        emojis: '/botmux/im-user-bridge/emojis',
        media: '/botmux/im-user-bridge/media',
      },
    });
  });

  it('uses real items[] member/list search contracts, clamps limit, redacts metadata, and detects P2P', async () => {
    const listed = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { platform: 'lark', chatId: 'oc_v03_group', limit: 1000 },
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.ok, true);
    assert.equal(listed.json.platform, 'lark');
    assert.equal(listed.json.supportsMentionAll, true);
    assert.deepEqual(listed.json.members, [
      {
        id: '7001002003004005101',
        name: 'Member One',
        enName: 'member.one',
        pinyin: 'memberone',
        kind: 'user',
      },
      {
        id: '7001002003004005102',
        name: 'Automation Agent',
        enName: 'automation',
        pinyin: 'automation',
        kind: 'bot',
      },
      {
        id: '7001002003004005103',
        name: 'Member Three',
        enName: 'member.three',
        pinyin: 'memberthree',
        kind: 'user',
      },
      {
        id: '7001002003004005104',
        name: 'Legacy App',
        enName: 'legacy.app',
        pinyin: 'legacyapp',
        kind: 'user',
      },
    ]);
    assert.ok(!listed.rawText.includes('avatarUrl'));
    assert.ok(!listed.rawText.includes('description'));
    assert.ok(!listed.rawText.includes(AGENT_TOKEN));
    const listRequest = mock.requests.find(request => request.pathname.endsWith('/members'));
    assert.equal(listRequest?.method, 'GET');
    assert.equal(listRequest?.query.limit, '100');

    mock.resetRequests();
    const searched = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_group', q: '  member.one  ', limit: 0 },
    });
    assert.equal(searched.status, 200);
    assert.equal((searched.json.members as unknown[]).length, 1);
    const searchRequest = mock.requests.find(request => request.pathname.endsWith('/members/search'));
    assert.equal(searchRequest?.method, 'GET');
    assert.equal(searchRequest?.query.q, 'member.one');
    assert.equal(searchRequest?.query.limit, '1');
    assert.equal(mock.requests.some(request => request.pathname.endsWith('/members')), false);

    const p2p = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_p2p' },
    });
    assert.equal(p2p.status, 200);
    assert.equal(p2p.json.supportsMentionAll, false);

    const missing = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_unknown_v03' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.ok, false);

    const tooLarge = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_group', q: 'x'.repeat(17 * 1024) },
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.code, 'payload_too_large');

    const unauthenticated = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
      token: '',
    });
    assert.equal(unauthenticated.status, 401);
    const withOrigin = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
      extraHeaders: { Origin: 'https://example.invalid' },
    });
    assert.equal(withOrigin.status, 403);
  });

  it('returns all 684 emoji entries, exposes only safe icon keys, and caches the catalog', async () => {
    mock.emojiItems = Array.from({ length: 684 }, (_, index) => ({
      key: index === 0 ? 'OK' : `E${index}`,
      label: index === 0 ? 'OK' : `Label ${index}`,
      imageUrl: index < 395
        ? `/agent/v1/media/${index === 0 ? 'emoji_ok_v2.png' : `emoji_${index}_v2.png`}`
        : `/agent/v1/media/v2_${index}_extensionless`,
      skinKeys: [],
      ...(index === 0 ? { description: `private ${AGENT_TOKEN}` } : {}),
    }));
    mock.emojiGroups = [{ id: 'all', keys: mock.emojiItems.map(item => item.key) }];
    service.engine.updateSettings(service.engine.getSettings());

    const first = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    const emojis = first.json.emojis as Array<Record<string, unknown>>;
    assert.equal(emojis.length, 684);
    assert.equal(emojis.filter(emoji => emoji.iconKey !== undefined).length, 395);
    assert.deepEqual(emojis[0], { key: 'OK', label: 'OK', iconKey: 'emoji_ok_v2.png', skinKeys: [] });
    assert.equal(emojis[395]?.iconKey, undefined);
    assert.equal((first.json.groups as Array<Record<string, unknown>>)[0]?.id, 'all');
    assert.ok(!first.rawText.includes('imageUrl'));
    assert.ok(!first.rawText.includes('description'));
    assert.ok(!first.rawText.includes(AGENT_TOKEN));

    const second = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
    });
    assert.equal(second.status, 200);
    assert.equal(
      mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length,
      1,
      'Fresh in-memory catalog must be reused',
    );
  });

  it('coalesces cold emoji reads and expires the in-memory catalog after ten minutes', async () => {
    let nowMs = 1_000_000;
    const config = createDefaultConfig();
    config.openLark.baseUrl = mock.baseUrl;
    const engine = new ImUserBridgeEngine({
      settings: { config, token: AGENT_TOKEN },
      idCache: new PersistentIdCache(tmp),
      emojiCacheTtlMs: 10 * 60_000,
      now: () => nowMs,
    });
    mock.resetRequests();
    const [first, concurrent] = await Promise.all([engine.getEmojis(), engine.getEmojis()]);
    assert.equal(first, concurrent);
    assert.equal(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length, 1);
    await engine.getEmojis();
    assert.equal(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length, 1);
    nowMs += 10 * 60_000 + 1;
    await engine.getEmojis();
    assert.equal(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length, 2);
  });

  it('proxies only allowlisted emoji bytes and fails closed for arbitrary, missing, redirected, or unsafe media', async () => {
    service.engine.updateSettings(service.engine.getSettings());
    mock.resetRequests();
    const media = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
    });
    assert.equal(media.status, 200);
    assert.deepEqual(media.body, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.equal(media.headers['content-type'], 'image/png');
    assert.equal(media.headers['cache-control'], 'private, max-age=86400');
    assert.equal(media.headers['x-content-type-options'], 'nosniff');
    assert.equal(
      mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length,
      1,
      'Cold media request must populate the catalog allowlist first',
    );

    const beforeDenied = mock.requests.length;
    for (const [key, expected] of [
      ['emoji_not_listed.png', 404],
      ['emoji_bad..png', 400],
      ['avatar.png', 400],
      ['emoji_slash%2Fname.png', 400],
    ] as const) {
      const denied = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: `/botmux/im-user-bridge/media?key=${encodeURIComponent(key)}`,
      });
      assert.equal(denied.status, expected);
      assert.equal(denied.json.ok, false);
    }
    assert.equal(mock.requests.length, beforeDenied, 'Denied keys must never reach Open Lark media');

    const original = mock.emojiMedia.get('emoji_ok_v2.png')!;
    try {
      mock.emojiMedia.set('emoji_ok_v2.png', { body: Buffer.from('<html>'), contentType: 'text/html' });
      const wrongType = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
      });
      assert.equal(wrongType.status, 502);

      mock.emojiMedia.set('emoji_ok_v2.png', {
        body: Buffer.alloc(0),
        contentType: 'image/png',
        status: 302,
        headers: { Location: 'https://example.invalid/redirect-target' },
      });
      const redirect = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
      });
      assert.equal(redirect.status, 502);

      mock.emojiMedia.set('emoji_ok_v2.png', {
        body: Buffer.alloc(512 * 1024 + 1, 1),
        contentType: 'image/png',
      });
      const oversized = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
      });
      assert.equal(oversized.status, 502);
      assert.equal(oversized.json.code, 'emoji_media_too_large');
    } finally {
      mock.emojiMedia.set('emoji_ok_v2.png', original);
    }
  });

  it('sends inline images, exact mentions, native emojis, and a post title in one idempotent chat message', async () => {
    const inlineId = '123e4567-e89b-42d3-a456-426614174010';
    const text = `Hello @Member One @所有人 [OK] ${INLINE}${inlineId}${INLINE}`;
    const body = {
      chatId: 'oc_v03_group',
      scope: 'chat',
      editorType: 'simple',
      title: '  Draft title  ',
      text,
      mentions: [
        { id: '7001002003004005101', name: 'Member One' },
        { id: 'all', name: '所有人', isAll: true },
        { id: '7001002003004005103', name: 'Member Three' },
      ],
      emojis: [
        { key: 'OK', label: 'OK' },
        { key: 'MISSING', label: 'Missing' },
      ],
      mentionBot: { enabled: true, botUserId: '7001002003004005102', botName: 'Bot' },
      attachments: [imageAttachment(inlineId)],
      clientRequestId: 'v03-inline-chat-001',
    };
    const sent = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    assert.equal(sent.status, 200, sent.rawText);
    assert.equal(mock.uploadedImages.length, 1);
    assert.equal(mock.sentMessages.length, 1);
    assert.equal(mock.sentImages.length, 0);
    const message = mock.sentMessages[0]!;
    assert.equal(message.kind, 'chat');
    assert.equal(message.targetId, FEED_ID);
    assert.equal(message.body.text, text);
    assert.equal(message.body.editorType, 'post');
    assert.equal(message.body.title, 'Draft title');
    assert.deepEqual(message.body.mentions, [
      { userId: '7001002003004005101', name: 'Member One' },
      { userId: 'all', name: '所有人' },
    ]);
    assert.deepEqual(message.body.emojis, [{ key: 'OK', label: 'OK' }]);
    assert.deepEqual(message.body.images, [{
      id: inlineId,
      key: mock.uploadedImages[0]!.key,
      name: 'inline.png',
      width: 320,
      height: 200,
    }]);
    assert.match(String(message.body.clientId), UUID_V5_RE);
    assert.match(String(mock.uploadedImages[0]?.body.clientId), UUID_V5_RE);

    const replay = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.deduplicated, true);
    assert.equal(replay.json.messageId, sent.json.messageId);
    assert.equal(mock.uploadedImages.length, 1);
    assert.equal(mock.sentMessages.length, 1);
  });

  it('passes markdown through on quote replies and supports inline post messages in threads', async () => {
    const markdownId = '123e4567-e89b-42d3-a456-426614174000';
    const markdownText = `**Quote** ${INLINE}${markdownId}${INLINE}`;
    const markdown = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_v03_group',
        scope: 'chat',
        replyToMessageId: QUOTE_ID,
        editorType: 'markdown',
        title: 'Markdown title',
        text: markdownText,
        mentions: [],
        mentionBot: { enabled: true, botUserId: '7001002003004005102', botName: 'Bot' },
        attachments: [imageAttachment(markdownId)],
      },
    });
    assert.equal(markdown.status, 200, markdown.rawText);
    const quoted = mock.sentMessages[0]!;
    assert.equal(quoted.kind, 'direct');
    assert.equal(quoted.targetId, QUOTE_ID);
    assert.equal(quoted.body.replyMode, 'direct');
    assert.equal(quoted.body.editorType, 'markdown');
    assert.equal(quoted.body.title, 'Markdown title');
    assert.equal(quoted.body.text, markdownText);
    assert.deepEqual(quoted.body.mentions, []);

    const threadId = '123e4567-e89b-42d3-a456-426614174020';
    const threadText = `Thread image ${INLINE}${threadId}${INLINE}`;
    const thread = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_v03_group',
        scope: 'thread',
        rootMessageId: ROOT_ID,
        editorType: 'post',
        title: 'Thread title',
        text: threadText,
        attachments: [imageAttachment(threadId)],
      },
    });
    assert.equal(thread.status, 200, thread.rawText);
    const threaded = mock.sentMessages[1]!;
    assert.equal(threaded.kind, 'thread');
    assert.equal(threaded.targetId, ROOT_ID);
    assert.equal(threaded.body.replyMode, 'thread');
    assert.equal(threaded.body.editorType, 'post');
    assert.equal(threaded.body.title, 'Thread title');
    assert.equal(threaded.body.text, threadText);
  });

  it('keeps legacy sending behavior while adding title/editor filtering and explicit empty mention semantics', async () => {
    const simple = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_v03_group',
        scope: 'chat',
        editorType: 'simple',
        title: 'Simple editor must not forward this title',
        text: 'Plain text',
        mentions: [],
        mentionBot: { enabled: true, botUserId: '7001002003004005102', botName: 'Bot' },
      },
    });
    assert.equal(simple.status, 200, simple.rawText);
    assert.equal(mock.sentMessages[0]?.body.editorType, 'simple');
    assert.equal(mock.sentMessages[0]?.body.title, undefined);
    assert.equal(mock.sentMessages[0]?.body.text, 'Plain text');
    assert.deepEqual(mock.sentMessages[0]?.body.mentions, []);

    const rich = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_v03_group',
        scope: 'chat',
        editorType: 'rich',
        title: '  Rich title  ',
        text: 'Rich text',
      },
    });
    assert.equal(rich.status, 200, rich.rawText);
    assert.equal(mock.sentMessages[1]?.body.editorType, 'rich');
    assert.equal(mock.sentMessages[1]?.body.title, 'Rich title');

    const unmatchedInlineId = '123e4567-e89b-42d3-a456-426614174030';
    const legacy = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_v03_group',
        scope: 'chat',
        text: 'No inline placeholder',
        attachments: [imageAttachment(unmatchedInlineId)],
      },
    });
    assert.equal(legacy.status, 200, legacy.rawText);
    const legacyMessage = mock.sentMessages[2]!;
    const fallbackImageId = String((legacyMessage.body.images as Array<Record<string, unknown>>)[0]?.id);
    assert.equal(legacyMessage.body.editorType, 'rich');
    assert.match(fallbackImageId, UUID_V5_RE);
    assert.notEqual(fallbackImageId, unmatchedInlineId);
    assert.equal(legacyMessage.body.text, `No inline placeholder\n${INLINE}${fallbackImageId}${INLINE}`);
  });

  it('rejects invalid editor, title, mention, emoji, and inlineId inputs before any upstream write', async () => {
    const invalidBodies: unknown[] = [
      { chatId: 'oc_v03_group', scope: 'chat', text: 'test', editorType: 'html' },
      { chatId: 'oc_v03_group', scope: 'chat', text: 'test', title: 'x'.repeat(257) },
      { chatId: 'oc_v03_group', scope: 'chat', text: 'test', mentions: [{}] },
      { chatId: 'oc_v03_group', scope: 'chat', text: 'test', emojis: Array.from({ length: 101 }, () => ({ key: 'OK', label: 'OK' })) },
      {
        chatId: 'oc_v03_group',
        scope: 'chat',
        text: `Bad ${INLINE}bad/id${INLINE}`,
        attachments: [imageAttachment('bad/id')],
      },
      {
        chatId: 'oc_v03_group',
        scope: 'chat',
        text: 'Legacy non-UUID inline IDs are rejected',
        attachments: [imageAttachment('inline-image-001')],
      },
    ];
    for (const body of invalidBodies) {
      const response = await bridgeCall({
        port: service.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        body,
      });
      assert.equal(response.status, 400, response.rawText);
      assert.equal(response.json.ok, false);
      assert.ok(!response.rawText.includes(AGENT_TOKEN));
    }
    assert.equal(mock.sentMessages.length, 0);
    assert.equal(mock.uploadedImages.length, 0);
  });
});
