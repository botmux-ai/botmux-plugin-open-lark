import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'bun:test';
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

  beforeAll(async () => {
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

  afterAll(async () => {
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
    expect(status.status).toBe(200);
    expect(status.json.capabilities).toEqual(['status', 'send', 'react', 'inbound']);
    expect(status.json.features).toEqual(IM_USER_BRIDGE_FEATURES);
    expect(status.json.features).toEqual({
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
    expect(listed.status).toBe(200);
    expect(listed.json.ok).toBe(true);
    expect(listed.json.platform).toBe('lark');
    expect(listed.json.supportsMentionAll).toBe(true);
    expect(listed.json.members).toEqual([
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
    expect(!listed.rawText.includes('avatarUrl')).toBeTruthy();
    expect(!listed.rawText.includes('description')).toBeTruthy();
    expect(!listed.rawText.includes(AGENT_TOKEN)).toBeTruthy();
    const listRequest = mock.requests.find(request => request.pathname.endsWith('/members'));
    expect(listRequest?.method).toBe('GET');
    expect(listRequest?.query.limit).toBe('100');

    mock.resetRequests();
    const searched = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_group', q: '  member.one  ', limit: 0 },
    });
    expect(searched.status).toBe(200);
    expect((searched.json.members as unknown[]).length).toBe(1);
    const searchRequest = mock.requests.find(request => request.pathname.endsWith('/members/search'));
    expect(searchRequest?.method).toBe('GET');
    expect(searchRequest?.query.q).toBe('member.one');
    expect(searchRequest?.query.limit).toBe('1');
    expect(mock.requests.some(request => request.pathname.endsWith('/members'))).toBe(false);

    const p2p = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_p2p' },
    });
    expect(p2p.status).toBe(200);
    expect(p2p.json.supportsMentionAll).toBe(false);

    const missing = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_unknown_v03' },
    });
    expect(missing.status).toBe(404);
    expect(missing.json.ok).toBe(false);

    const tooLarge = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/members',
      body: { chatId: 'oc_v03_group', q: 'x'.repeat(17 * 1024) },
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.json.code).toBe('payload_too_large');

    const unauthenticated = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
      token: '',
    });
    expect(unauthenticated.status).toBe(401);
    const withOrigin = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
      extraHeaders: { Origin: 'https://example.invalid' },
    });
    expect(withOrigin.status).toBe(403);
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
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    const emojis = first.json.emojis as Array<Record<string, unknown>>;
    expect(emojis.length).toBe(684);
    expect(emojis.filter(emoji => emoji.iconKey !== undefined).length).toBe(395);
    expect(emojis[0]).toEqual({ key: 'OK', label: 'OK', iconKey: 'emoji_ok_v2.png', skinKeys: [] });
    expect(emojis[395]?.iconKey).toBe(undefined);
    expect((first.json.groups as Array<Record<string, unknown>>)[0]?.id).toBe('all');
    expect(!first.rawText.includes('imageUrl')).toBeTruthy();
    expect(!first.rawText.includes('description')).toBeTruthy();
    expect(!first.rawText.includes(AGENT_TOKEN)).toBeTruthy();

    const second = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/emojis',
    });
    expect(second.status).toBe(200);
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length, 'Fresh in-memory catalog must be reused').toBe(1);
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
    expect(first).toBe(concurrent);
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length).toBe(1);
    await engine.getEmojis();
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length).toBe(1);
    nowMs += 10 * 60_000 + 1;
    await engine.getEmojis();
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length).toBe(2);
  });

  it('proxies only allowlisted emoji bytes and fails closed for arbitrary, missing, redirected, or unsafe media', async () => {
    service.engine.updateSettings(service.engine.getSettings());
    mock.resetRequests();
    const media = await bridgeCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
    });
    expect(media.status).toBe(200);
    expect(media.body).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(media.headers['content-type']).toBe('image/png');
    expect(media.headers['cache-control']).toBe('private, max-age=86400');
    expect(media.headers['x-content-type-options']).toBe('nosniff');
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/resources/emojis').length, 'Cold media request must populate the catalog allowlist first').toBe(1);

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
      expect(denied.status).toBe(expected);
      expect(denied.json.ok).toBe(false);
    }
    expect(mock.requests.length, 'Denied keys must never reach Open Lark media').toBe(beforeDenied);

    const original = mock.emojiMedia.get('emoji_ok_v2.png')!;
    try {
      mock.emojiMedia.set('emoji_ok_v2.png', { body: Buffer.from('<html>'), contentType: 'text/html' });
      const wrongType = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
      });
      expect(wrongType.status).toBe(502);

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
      expect(redirect.status).toBe(502);

      mock.emojiMedia.set('emoji_ok_v2.png', {
        body: Buffer.alloc(512 * 1024 + 1, 1),
        contentType: 'image/png',
      });
      const oversized = await bridgeCall({
        port: service.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/media?key=emoji_ok_v2.png',
      });
      expect(oversized.status).toBe(502);
      expect(oversized.json.code).toBe('emoji_media_too_large');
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
    expect(sent.status, sent.rawText).toBe(200);
    expect(mock.uploadedImages.length).toBe(1);
    expect(mock.sentMessages.length).toBe(1);
    expect(mock.sentImages.length).toBe(0);
    const message = mock.sentMessages[0]!;
    expect(message.kind).toBe('chat');
    expect(message.targetId).toBe(FEED_ID);
    expect(message.body.text).toBe(text);
    expect(message.body.editorType).toBe('post');
    expect(message.body.title).toBe('Draft title');
    expect(message.body.mentions).toEqual([
      { userId: '7001002003004005101', name: 'Member One' },
      { userId: 'all', name: '所有人' },
    ]);
    expect(message.body.emojis).toEqual([{ key: 'OK', label: 'OK' }]);
    expect(message.body.images).toEqual([{
      id: inlineId,
      key: mock.uploadedImages[0]!.key,
      name: 'inline.png',
      width: 320,
      height: 200,
    }]);
    expect(String(message.body.clientId)).toMatch(UUID_V5_RE);
    expect(String(mock.uploadedImages[0]?.body.clientId)).toMatch(UUID_V5_RE);

    const replay = await bridgeCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.deduplicated).toBe(true);
    expect(replay.json.messageId).toBe(sent.json.messageId);
    expect(mock.uploadedImages.length).toBe(1);
    expect(mock.sentMessages.length).toBe(1);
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
    expect(markdown.status, markdown.rawText).toBe(200);
    const quoted = mock.sentMessages[0]!;
    expect(quoted.kind).toBe('direct');
    expect(quoted.targetId).toBe(QUOTE_ID);
    expect(quoted.body.replyMode).toBe('direct');
    expect(quoted.body.editorType).toBe('markdown');
    expect(quoted.body.title).toBe('Markdown title');
    expect(quoted.body.text).toBe(markdownText);
    expect(quoted.body.mentions).toEqual([]);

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
    expect(thread.status, thread.rawText).toBe(200);
    const threaded = mock.sentMessages[1]!;
    expect(threaded.kind).toBe('thread');
    expect(threaded.targetId).toBe(ROOT_ID);
    expect(threaded.body.replyMode).toBe('thread');
    expect(threaded.body.editorType).toBe('post');
    expect(threaded.body.title).toBe('Thread title');
    expect(threaded.body.text).toBe(threadText);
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
    expect(simple.status, simple.rawText).toBe(200);
    expect(mock.sentMessages[0]?.body.editorType).toBe('simple');
    expect(mock.sentMessages[0]?.body.title).toBe(undefined);
    expect(mock.sentMessages[0]?.body.text).toBe('Plain text');
    expect(mock.sentMessages[0]?.body.mentions).toEqual([]);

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
    expect(rich.status, rich.rawText).toBe(200);
    expect(mock.sentMessages[1]?.body.editorType).toBe('rich');
    expect(mock.sentMessages[1]?.body.title).toBe('Rich title');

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
    expect(legacy.status, legacy.rawText).toBe(200);
    const legacyMessage = mock.sentMessages[2]!;
    const fallbackImageId = String((legacyMessage.body.images as Array<Record<string, unknown>>)[0]?.id);
    expect(legacyMessage.body.editorType).toBe('rich');
    expect(fallbackImageId).toMatch(UUID_V5_RE);
    expect(fallbackImageId).not.toBe(unmatchedInlineId);
    expect(legacyMessage.body.text).toBe(`No inline placeholder\n${INLINE}${fallbackImageId}${INLINE}`);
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
      expect(response.status, response.rawText).toBe(400);
      expect(response.json.ok).toBe(false);
      expect(!response.rawText.includes(AGENT_TOKEN)).toBeTruthy();
    }
    expect(mock.sentMessages.length).toBe(0);
    expect(mock.uploadedImages.length).toBe(0);
  });
});
