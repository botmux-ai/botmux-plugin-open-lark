import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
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

  before(async () => {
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

  it('advertises optional features alongside the additive inbound capability', async () => {
    const status = await bridgeJsonCall({
      port: service.port,
      method: 'GET',
      path: '/botmux/im-user-bridge/status?fresh=1',
    });
    assert.equal(status.status, 200);
    assert.deepEqual(status.json.capabilities, ['status', 'send', 'react', 'inbound']);
    assert.deepEqual(status.json.features, IM_USER_BRIDGE_FEATURES);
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
    assert.equal(first.status, 200);
    assert.equal(mock.sentImages.length, 1);
    assert.equal(mock.sentMessages.length, 0);
    assert.equal(mock.uploadedImages.length, 0);
    assert.equal(mock.sentImages[0]?.feedId, FEED_ID);
    assert.equal(mock.sentImages[0]?.body.data, dataBase64);
    assert.equal(mock.sentImages[0]?.body.mimeType, 'image/png');
    assert.equal(mock.sentImages[0]?.body.name, 'pixel.png');
    assert.match(String(mock.sentImages[0]?.body.clientId), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const replay = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.deduplicated, true);
    assert.equal(replay.json.messageId, first.json.messageId);
    assert.equal(mock.sentImages.length, 1, 'Attachment replay must not repeat the upstream upload/send');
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
    assert.equal(result.status, 200);
    assert.equal(mock.uploadedImages.length, 2);
    assert.equal(mock.sentImages.length, 0);
    assert.equal(mock.sentMessages.length, 1);
    const rich = mock.sentMessages[0]!;
    const expectedImageIds = [
      deriveStableClientId('attachment-rich-images-001', 'image-reference-1'),
      deriveStableClientId('attachment-rich-images-001', 'image-reference-2'),
    ];
    assert.equal(rich.kind, 'chat');
    assert.match(String(rich.body.text), /^@ReviewBot Caption\n/);
    assert.ok(String(rich.body.text).includes(`￼${expectedImageIds[0]}￼`));
    assert.ok(String(rich.body.text).includes(`￼${expectedImageIds[1]}￼`));
    assert.deepEqual(rich.body.mentions, [{ userId: '7009998887776665551', name: 'ReviewBot' }]);
    const images = rich.body.images as Array<Record<string, unknown>>;
    assert.equal(images.length, 2);
    assert.deepEqual(images.map(image => image.id), expectedImageIds);
    assert.deepEqual(images.map(image => image.key), mock.uploadedImages.map(upload => upload.key));
    assert.equal(images[0]?.width, 640);
    assert.equal(images[0]?.height, 480);
    assert.notEqual(
      mock.uploadedImages[0]?.body.clientId,
      mock.uploadedImages[1]?.body.clientId,
    );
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
    assert.equal(result.status, 200);
    assert.equal(mock.sentFiles.length, 1);
    assert.deepEqual(mock.sentFiles[0]?.bytes, bytes);
    assert.equal(mock.sentFiles[0]?.query.name, 'payload.bin');
    assert.equal(mock.sentFiles[0]?.query.mime, 'application/octet-stream');
    assert.equal(mock.sentFiles[0]?.query.replyTo, QUOTE_ID);
    assert.equal(mock.sentFiles[0]?.query.threadRootId, ROOT_ID);
    assert.equal(mock.sentMessages.length, 1);
    assert.equal(mock.sentMessages[0]?.kind, 'thread');
    assert.equal(mock.sentMessages[0]?.targetId, QUOTE_ID);
    assert.equal(mock.sentMessages[0]?.body.text, 'File explanation');
    assert.equal(result.json.messageId, mock.sentFiles[0]?.messageId);
    assert.deepEqual(result.json.extraMessageIds, [mock.sentMessages[0]?.messageId]);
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
    assert.equal(chat.status, 200);
    assert.equal(mock.sentMessages[0]?.kind, 'direct');
    assert.equal(mock.sentMessages[0]?.targetId, QUOTE_ID);
    assert.equal(mock.sentMessages[0]?.body.replyMode, 'direct');
    assert.equal(Object.hasOwn(mock.sentMessages[0]!.body, 'replyToMessageId'), false);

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
    assert.equal(thread.status, 200);
    assert.equal(mock.sentMessages[1]?.kind, 'thread');
    assert.equal(mock.sentMessages[1]?.targetId, QUOTE_ID);
    assert.equal(mock.sentMessages[1]?.body.replyMode, 'thread');
    assert.equal(Object.hasOwn(mock.sentMessages[1]!.body, 'replyToMessageId'), false);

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
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'reply_to_message_not_found');
    assert.equal(mock.sentMessages.length, sentBeforeMiss);
  });

  it('validates attachment-only text rules and the enlarged send-only HTTP body boundary', async () => {
    const empty = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/send',
      body: { chatId: 'oc_attachment_test', scope: 'chat', text: '', attachments: [] },
    });
    assert.equal(empty.status, 400);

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
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, 'invalid_attachment_base64');
    assert.ok(!invalid.rawText.includes(invalidBase64));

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
    assert.equal(oversized.status, 413);
    assert.equal(JSON.parse(oversized.body).code, 'payload_too_large');
  });

  it('completes reaction add/remove with emojiType and rejects unsafe action or conflicting aliases', async () => {
    const add = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emojiType: 'THUMBSUP', action: 'add' },
    });
    assert.equal(add.status, 200);
    const remove = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emojiType: 'THUMBSUP', action: 'remove' },
    });
    assert.equal(remove.status, 200);
    assert.deepEqual(mock.reactions, [
      { action: 'add', messageId: ROOT_ID, emoji: 'THUMBSUP' },
      { action: 'remove', messageId: ROOT_ID, emoji: 'THUMBSUP' },
    ]);
    const addRequest = mock.requests.find(
      request => request.method === 'POST' && request.pathname === `/agent/v1/messages/${ROOT_ID}/reactions`,
    );
    assert.deepEqual(addRequest?.body, { key: 'THUMBSUP' });

    const invalidAction = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emoji: 'OK', action: 'replace' },
    });
    assert.equal(invalidAction.status, 400);
    const conflict = await bridgeJsonCall({
      port: service.port,
      method: 'POST',
      path: '/botmux/im-user-bridge/react',
      body: { messageId: ROOT_ID, emoji: 'OK', emojiType: 'THUMBSUP' },
    });
    assert.equal(conflict.status, 400);
    assert.equal(mock.reactions.length, 2);
  });
});
