import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOpenLarkService, type RunningOpenLarkService } from '../../src/service/runner.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { loopbackHttpRequest } from '../../src/openlark/client.ts';
import { MAX_BRIDGE_SEND_BODY_BYTES } from '../../src/security/auth.ts';
import { IM_USER_BRIDGE_FEATURES } from '../../src/types.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';
import { deriveStableClientId } from '../../src/bridge/client-id.ts';

const BRIDGE_TOKEN = 'host-bridge-shared-secret-token-attachments-0123456789';
const AGENT_TOKEN = 'ol_attachment_agent_secret_token_must_not_leak_99887766';
const FEED_ID = '7620761272321100800';
const ROOT_ID = '7620761272321100100';
const QUOTE_ID = '7620761272321100101';

async function bridgeJsonCall(opts: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  const res = await loopbackHttpRequest({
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
  const rawText = res.body.toString('utf8');
  return { status: res.status, json: JSON.parse(rawText) as Record<string, unknown>, rawText };
}

describe('imUserBridge attachments, quote replies, and reaction safety', () => {
  let tmp: string;
  let mock: MockOpenLarkServer;
  let service: RunningOpenLarkService;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-attachments-it-'));
    mock = new MockOpenLarkServer({ validToken: AGENT_TOKEN });
    mock.addConversation({
      openChatId: 'oc_attachment_test',
      feedId: FEED_ID,
      chatType: 'group',
      messages: [
        { messageId: ROOT_ID, createTimeMs: 1764501000000, text: 'Thread root' },
        { messageId: QUOTE_ID, createTimeMs: 1764501001000, text: 'Quoted reply' },
      ],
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
    mock.sentImages.length = 0;
    mock.sentFiles.length = 0;
    mock.uploadedImages.length = 0;
    mock.reactions.length = 0;
  });

  it('advertises optional features alongside the additive inbound capability', async () => {
    const status = await bridgeJsonCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/status?fresh=1',
    });
    expect(status.status).toBe(200);
    expect(status.json.capabilities).toEqual(['status', 'send', 'react', 'inbound']);
    expect(status.json.features).toEqual(IM_USER_BRIDGE_FEATURES);
  });

  it('sends one pure image through the conversation image route with stable idempotency', async () => {
    const dataBase64 = Buffer.from([0, 1, 2, 3, 250, 251, 252, 255]).toString('base64');
    const body = {
      chatId: 'oc_attachment_test',
      scope: 'chat',
      text: '',
      clientRequestId: 'attachment-single-image-001',
      attachments: [{ kind: 'image', name: 'pixel.png', mimeType: 'image/png', dataBase64 }],
    };
    const first = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    expect(first.status).toBe(200);
    expect(mock.sentImages.length).toBe(1);
    expect(mock.sentMessages.length).toBe(0);
    expect(mock.uploadedImages.length).toBe(0);
    expect(mock.sentImages[0]?.feedId).toBe(FEED_ID);
    expect(mock.sentImages[0]?.body.data).toBe(dataBase64);
    expect(mock.sentImages[0]?.body.mimeType).toBe('image/png');
    expect(mock.sentImages[0]?.body.name).toBe('pixel.png');
    expect(String(mock.sentImages[0]?.body.clientId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const replay = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.deduplicated).toBe(true);
    expect(replay.json.messageId).toBe(first.json.messageId);
    expect(mock.sentImages.length, 'Attachment replay must not repeat the upstream upload/send').toBe(1);
  });

  it('uploads multiple images and sends one rich message containing caption, mention, and placeholders', async () => {
    const result = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'chat',
        text: 'Caption',
        mentionBot: { enabled: true, botUserId: '7009998887776665551', botName: 'ReviewBot' },
        clientRequestId: 'attachment-rich-images-001',
        attachments: [
          {
            kind: 'image',
            name: 'first.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('first-image').toString('base64'),
            width: 640,
            height: 480,
          },
          {
            kind: 'image',
            name: 'second.jpg',
            mimeType: 'image/jpeg',
            dataBase64: Buffer.from('second-image').toString('base64'),
          },
        ],
      },
    });
    expect(result.status).toBe(200);
    expect(mock.uploadedImages.length).toBe(2);
    expect(mock.sentImages.length).toBe(0);
    expect(mock.sentMessages.length).toBe(1);
    const rich = mock.sentMessages[0]!;
    const expectedImageIds = [
      deriveStableClientId('attachment-rich-images-001', 'image-reference-1'),
      deriveStableClientId('attachment-rich-images-001', 'image-reference-2'),
    ];
    expect(rich.kind).toBe('chat');
    expect(String(rich.body.text)).toMatch(/^@ReviewBot Caption\n/);
    expect(String(rich.body.text).includes(`￼${expectedImageIds[0]}￼`)).toBeTruthy();
    expect(String(rich.body.text).includes(`￼${expectedImageIds[1]}￼`)).toBeTruthy();
    expect(rich.body.mentions).toEqual([{ userId: '7009998887776665551', name: 'ReviewBot' }]);
    const images = rich.body.images as Array<Record<string, unknown>>;
    expect(images.length).toBe(2);
    expect(images.map(image => image.id)).toEqual(expectedImageIds);
    expect(images.map(image => image.key)).toEqual(mock.uploadedImages.map(upload => upload.key));
    expect(images[0]?.width).toBe(640);
    expect(images[0]?.height).toBe(480);
    expect(mock.uploadedImages[0]?.body.clientId).not.toBe(mock.uploadedImages[1]?.body.clientId);
  });

  it('uploads raw file bytes in a quoted thread and returns supplementary text in extraMessageIds', async () => {
    const bytes = Buffer.from([0, 255, 1, 2, 3, 128, 127, 10]);
    const result = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'thread',
        rootMessageId: ROOT_ID,
        replyToMessageId: QUOTE_ID,
        text: 'File explanation',
        clientRequestId: 'attachment-file-thread-001',
        attachments: [{
          kind: 'file',
          name: 'payload.bin',
          mimeType: 'application/octet-stream',
          dataBase64: bytes.toString('base64'),
          size: bytes.length,
        }],
      },
    });
    expect(result.status).toBe(200);
    expect(mock.sentFiles.length).toBe(1);
    expect(mock.sentFiles[0]?.bytes).toEqual(bytes);
    expect(mock.sentFiles[0]?.query.name).toBe('payload.bin');
    expect(mock.sentFiles[0]?.query.mime).toBe('application/octet-stream');
    expect(mock.sentFiles[0]?.query.replyTo).toBe(QUOTE_ID);
    expect(mock.sentFiles[0]?.query.threadRootId).toBe(ROOT_ID);
    expect(mock.sentMessages.length).toBe(1);
    expect(mock.sentMessages[0]?.kind).toBe('thread');
    expect(mock.sentMessages[0]?.targetId).toBe(QUOTE_ID);
    expect(mock.sentMessages[0]?.body.text).toBe('File explanation');
    expect(result.json.messageId).toBe(mock.sentFiles[0]?.messageId);
    expect(result.json.extraMessageIds).toEqual([mock.sentMessages[0]?.messageId]);
  });

  it('routes chat and thread quote replies through /messages/:id/replies and fails closed on unresolved quotes', async () => {
    const chat = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'chat',
        replyToMessageId: QUOTE_ID,
        text: 'Direct quote',
      },
    });
    expect(chat.status).toBe(200);
    expect(mock.sentMessages[0]?.kind).toBe('direct');
    expect(mock.sentMessages[0]?.targetId).toBe(QUOTE_ID);
    expect(mock.sentMessages[0]?.body.replyMode).toBe('direct');
    expect(Object.hasOwn(mock.sentMessages[0]!.body, 'replyToMessageId')).toBe(false);

    const thread = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'thread',
        rootMessageId: ROOT_ID,
        replyToMessageId: QUOTE_ID,
        text: 'Thread quote',
      },
    });
    expect(thread.status).toBe(200);
    expect(mock.sentMessages[1]?.kind).toBe('thread');
    expect(mock.sentMessages[1]?.targetId).toBe(QUOTE_ID);
    expect(mock.sentMessages[1]?.body.replyMode).toBe('thread');
    expect(Object.hasOwn(mock.sentMessages[1]!.body, 'replyToMessageId')).toBe(false);

    const sentBeforeMiss = mock.sentMessages.length;
    const missing = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'chat',
        replyToMessageId: 'om_missing_quote',
        replyToAnchor: {
          createTimeMs: 1764501000000,
          textSnippet: 'No matching quote target anywhere',
        },
        text: 'Must not send unquoted',
      },
    });
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe('reply_to_message_not_found');
    expect(mock.sentMessages.length).toBe(sentBeforeMiss);
  });

  it('validates attachment-only text rules and the enlarged send-only HTTP body boundary', async () => {
    const empty = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: { chatId: 'oc_attachment_test', scope: 'chat', text: '', attachments: [] },
    });
    expect(empty.status).toBe(400);

    const invalidBase64 = 'not-valid-base64-content';
    const invalid = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: {
        chatId: 'oc_attachment_test',
        scope: 'chat',
        text: '',
        attachments: [{ kind: 'image', name: 'bad.png', mimeType: 'image/png', dataBase64: invalidBase64 }],
      },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe('invalid_attachment_base64');
    expect(!invalid.rawText.includes(invalidBase64)).toBeTruthy();

    const oversized = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: service.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        headers: {
          Host: `127.0.0.1:${service.port}`,
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'X-Botmux-Plugin-Id': 'open-lark',
          'Content-Type': 'application/json',
          'Content-Length': String(MAX_BRIDGE_SEND_BODY_BYTES + 1),
        },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(oversized.status).toBe(413);
    expect(JSON.parse(oversized.body).code).toBe('payload_too_large');
  });

  it('completes reaction add/remove with emojiType and rejects unsafe action or conflicting aliases', async () => {
    const add = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emojiType: 'THUMBSUP', action: 'add' },
    });
    expect(add.status).toBe(200);
    const remove = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emojiType: 'THUMBSUP', action: 'remove' },
    });
    expect(remove.status).toBe(200);
    expect(mock.reactions).toEqual([
      { action: 'add', messageId: ROOT_ID, emoji: 'THUMBSUP' },
      { action: 'remove', messageId: ROOT_ID, emoji: 'THUMBSUP' },
    ]);
    const addRequest = mock.requests.find(
      request => request.method === 'POST' && request.pathname === `/agent/v1/messages/${ROOT_ID}/reactions`,
    );
    expect(addRequest?.body).toEqual({ key: 'THUMBSUP' });

    const invalidAction = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emoji: 'OK', action: 'replace' },
    });
    expect(invalidAction.status).toBe(400);
    const conflict = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emoji: 'OK', emojiType: 'THUMBSUP' },
    });
    expect(conflict.status).toBe(400);
    expect(mock.reactions.length).toBe(2);
  });
});
