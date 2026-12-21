import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampInboundLimit,
  clampInboundWaitSec,
  inboundPollTimeoutMs,
  parseOpenLarkInboundMessage,
} from '../../src/openlark/client.ts';

describe('inbound Open Lark message parsing and long-poll bounds', () => {
  it('preserves mention-prefixed command text and parses Lark parts plus nested mention IDs', () => {
    const message = parseOpenLarkInboundMessage({
      messageId: '7620761272321400001',
      feedId: '7620761272321400002',
      openMessageId: 'om_inbound_0001',
      createTimeMs: 1764501000000,
      sender: { userId: '700-other', openId: 'ou_other', name: 'Alice', userType: 'user' },
      chatType: 'group',
      chatMode: 'topic',
      isExternal: false,
      rootMessageId: '7620761272321400000',
      parentMessageId: '7620761272321399999',
      threadId: 'thread-1',
      mentions: [
        {
          key: '@_user_1',
          id: { user_id: '700-self', open_id: 'ou_self', union_id: 'on_self' },
          name: 'Self User',
        },
      ],
      parts: [
        { type: 'mention', text: '@self', userId: '700-self', name: 'Self User' },
        { type: 'text', text: ' /botmux hi\u0000' },
        { type: 'file', fileKey: 'file-private-key' },
      ],
    });
    assert.ok(message);
    assert.equal(message.text, '@self /botmux hi');
    assert.equal(message.hasFullContent, true);
    assert.equal(message.hasAttachments, true);
    assert.deepEqual(message.mentions, [
      {
        key: '@_user_1',
        userId: '700-self',
        openId: 'ou_self',
        unionId: 'on_self',
        name: 'Self User',
      },
    ]);
    assert.equal(message.senderUserId, '700-other');
    assert.equal(message.senderOpenId, 'ou_other');
    assert.equal(message.rootMessageId, '7620761272321400000');
    assert.equal(message.parentMessageId, '7620761272321399999');
    assert.equal(message.conversation?.chatMode, 'topic');
    assert.equal(message.conversation?.isExternal, false);
  });

  it('parses real seq/id/item compact envelopes, refId/isAtMe details, and op/gone removals', () => {
    const envelope = parseOpenLarkInboundMessage({
      seq: 101,
      at: 1764501000100,
      kind: 'message',
      op: 'add',
      id: 42001,
      feedId: '42000',
      item: {
        id: 'msg:999999',
        author: { id: '700-other', name: 'Alice', userType: 'user' },
        time: 1764501000123,
        text: '@self /botmux compact',
        where: { feedId: '42000', openChatId: 'oc_compact', kind: 'group', isExternal: false },
        signals: { isMine: false, openMessageId: 'om_compact_42001' },
      },
    });
    assert.ok(envelope);
    assert.equal(envelope.messageId, '42001', 'Outer numeric id must win over item.id');
    assert.equal(envelope.feedId, '42000');
    assert.equal(envelope.senderUserId, '700-other');
    assert.equal(envelope.createTimeMs, 1764501000123);
    assert.equal(envelope.text, '@self /botmux compact');
    assert.equal(envelope.openMessageId, 'om_compact_42001');
    assert.equal(envelope.conversation?.openChatId, 'oc_compact');

    const detail = parseOpenLarkInboundMessage({
      item: {
        id: '42001',
        parts: [{ type: 'at', refId: 'ou_self', isAtMe: true, text: '@self' }],
      },
    });
    assert.equal(detail?.messageId, '42001');
    assert.equal(detail?.mentions[0]?.openId, 'ou_self');
    assert.equal(detail?.mentions[0]?.isSelf, true);

    const prefixedDetail = parseOpenLarkInboundMessage({ item: { id: 'msg:42001' } });
    assert.equal(prefixedDetail?.messageId, '42001');
    const nonNumericDetail = parseOpenLarkInboundMessage({
      id: 42004,
      item: { id: 'om_detail_alias', text: 'outer id remains authoritative' },
    });
    assert.equal(nonNumericDetail?.messageId, '42004');
    assert.equal(nonNumericDetail?.text, 'outer id remains authoritative');

    const recalled = parseOpenLarkInboundMessage({ id: 42002, op: 'recall', feedId: '42000' });
    const gone = parseOpenLarkInboundMessage({ id: 42003, op: 'delete', feedId: '42000', gone: true });
    assert.equal(recalled?.isRemoved, true);
    assert.equal(gone?.isRemoved, true);
  });

  it('synthesizes missing mention text and degrades to a sanitized preview without parts', () => {
    const fromParts = parseOpenLarkInboundMessage({
      messageId: '1001',
      parts: [
        { type: 'at', user_id: '700-self', name: 'self' },
        { type: 'text', text: ' /botmux status' },
      ],
    });
    assert.equal(fromParts?.text, '@self /botmux status');
    assert.equal(fromParts?.mentions[0]?.userId, '700-self');

    const preview = parseOpenLarkInboundMessage({
      messageId: '1002',
      textPreview: '@self /botmux hi\u0007',
    });
    assert.equal(preview?.text, '@self /botmux hi');
    assert.equal(preview?.hasFullContent, false);
  });

  it('recognizes system, recalled, deleted, and bot messages without exposing raw content fields', () => {
    const system = parseOpenLarkInboundMessage({ messageId: '1', messageTypeName: 'SYSTEM' });
    const recalled = parseOpenLarkInboundMessage({ messageId: '2', recalled: true });
    const deleted = parseOpenLarkInboundMessage({ messageId: '3', changeType: 'message_delete' });
    const bot = parseOpenLarkInboundMessage({
      messageId: '4',
      sender: { id: 'bot-1', userType: 'agent', name: 'Automation' },
    });
    assert.equal(system?.isSystem, true);
    assert.equal(recalled?.isRemoved, true);
    assert.equal(deleted?.isRemoved, true);
    assert.equal(bot?.senderType, 'bot');
    assert.equal('parts' in (bot as unknown as Record<string, unknown>), false);
    assert.equal('attachments' in (bot as unknown as Record<string, unknown>), false);
  });

  it('clamps poll controls and always leaves a ten-second HTTP timeout margin', () => {
    assert.equal(clampInboundWaitSec(undefined), 20);
    assert.equal(clampInboundWaitSec(-4), 0);
    assert.equal(clampInboundWaitSec(99), 25);
    assert.equal(clampInboundLimit(undefined), 30);
    assert.equal(clampInboundLimit(0), 1);
    assert.equal(clampInboundLimit(500), 50);
    assert.equal(inboundPollTimeoutMs(0), 10_000);
    assert.equal(inboundPollTimeoutMs(20), 30_000);
    assert.equal(inboundPollTimeoutMs(25), 35_000);
  });
});
