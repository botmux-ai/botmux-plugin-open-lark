import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deriveStableClientId } from '../../src/bridge/client-id.ts';
import {
  OPEN_LARK_ATTACHMENT_TIMEOUT_MS,
  parseOpenLarkEmojiCatalog,
  parseOpenLarkMessage,
  parseOpenLarkMessageList,
} from '../../src/openlark/client.ts';
import {
  validateAndFilterEmojis,
  validateAndFilterMentions,
} from '../../src/bridge/engine.ts';

const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('Open Lark wire contract fixtures', () => {
  it('derives stable RFC-4122 UUIDv5 client IDs from the SHA-256 seed and operation', () => {
    const first = deriveStableClientId('client-request-001', 'rich-message');
    assert.match(first, UUID_V5_RE);
    assert.equal(first, deriveStableClientId('client-request-001', 'rich-message'));
    assert.notEqual(first, deriveStableClientId('client-request-001', 'image-upload-1'));
    assert.notEqual(first, deriveStableClientId('client-request-002', 'rich-message'));
    assert.equal(first[14], '5');
    assert.ok(['8', '9', 'a', 'b'].includes(first[19]!));
  });

  it('unwraps {attachments,item} details and concatenates only text-bearing parts', () => {
    const parsed = parseOpenLarkMessage({
      attachments: [{ key: 'attachment_1', name: 'payload.bin' }],
      item: {
        messageId: '7620761272321200001',
        feedId: '7620761272321200002',
        createTimeMs: 1764501000000,
        senderName: 'Test Sender',
        parts: [
          { type: 'text', text: 'First half ' },
          { type: 'image', key: 'image_1' },
          { type: 'text', text: 'and second half' },
        ],
        textPreview: 'Fallback preview must not replace parts',
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.messageId, '7620761272321200001');
    assert.equal(parsed.feedId, '7620761272321200002');
    assert.equal(parsed.text, 'First half and second half');
    assert.equal(parsed.senderName, 'Test Sender');
  });

  it('parses real items[] pages with textPreview fallback and parts text for anchor matching', () => {
    const parsed = parseOpenLarkMessageList({
      items: [
        {
          messageId: '7620761272321200003',
          textPreview: 'Preview-only anchor text',
          position: 41,
        },
        {
          messageId: '7620761272321200004',
          parts: [{ type: 'text', text: 'Part-based anchor text' }],
          textPreview: 'Duplicate preview',
          position: 42,
        },
      ],
      hasOlder: true,
      nextOlderCursor: '41',
      minPosition: '40',
    });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.text, 'Preview-only anchor text');
    assert.equal(parsed[1]?.text, 'Part-based anchor text');
  });

  it('parses the real emoji {items,groups} catalog and allowlists only safe icon filenames', () => {
    const parsed = parseOpenLarkEmojiCatalog({
      items: [
        {
          key: 'OK',
          label: 'OK',
          imageUrl: '/agent/v1/media/emoji_ok_v2.png',
          skinKeys: ['OK_LIGHT', 'OK_DARK'],
          description: 'must not become a public response field',
        },
        { key: 'NEW', label: 'New', imageUrl: '/agent/v1/media/v2_extensionless', skinKeys: [] },
        { key: 'BAD', label: 'Bad', imageUrl: '/agent/v1/media/emoji_bad..png', skinKeys: [] },
        { key: '', label: 'missing key', imageUrl: '/agent/v1/media/emoji_missing.png' },
      ],
      groups: [{ id: 'people', keys: ['OK', 'NEW', 'BAD'] }],
    });
    assert.equal(parsed.items.length, 3);
    assert.deepEqual(parsed.items[0], {
      key: 'OK',
      label: 'OK',
      iconKey: 'emoji_ok_v2.png',
      resourceKey: 'emoji_ok_v2.png',
      skinKeys: ['OK_LIGHT', 'OK_DARK'],
    });
    assert.equal(parsed.items[1]?.iconKey, undefined);
    assert.equal(parsed.items[2]?.iconKey, undefined);
    assert.deepEqual(parsed.groups, [{ id: 'people', keys: ['OK', 'NEW', 'BAD'] }]);
  });

  it('filters mentions and emojis against exact source-text markers', () => {
    const text = '@Alice @所有人 [OK]';
    assert.deepEqual(validateAndFilterMentions([
      { id: '1001', name: 'Alice' },
      { id: '1002', name: 'Missing' },
      { id: 'all', name: '所有人', isAll: true },
    ], text), [
      { userId: '1001', name: 'Alice' },
      { userId: 'all', name: '所有人' },
    ]);
    assert.deepEqual(validateAndFilterEmojis([
      { key: 'OK', label: 'OK' },
      { key: 'NO', label: 'Missing' },
      { key: '', label: 'OK' },
    ], text), [{ key: 'OK', label: 'OK' }]);
  });

  it('keeps each attachment upstream timeout below the 40-second gateway budget', () => {
    assert.equal(OPEN_LARK_ATTACHMENT_TIMEOUT_MS, 25_000);
    assert.ok(OPEN_LARK_ATTACHMENT_TIMEOUT_MS < 40_000);
  });
});
