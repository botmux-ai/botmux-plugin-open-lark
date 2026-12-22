import { describe, it, expect } from 'bun:test';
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
    expect(message).toBeTruthy();
    if (!message) throw new Error('expected parsed inbound message');
    expect(message.text).toBe('@self /botmux hi');
    expect(message.hasFullContent).toBe(true);
    expect(message.hasAttachments).toBe(true);
    expect(message.mentions).toEqual([
      {
        key: '@_user_1',
        userId: '700-self',
        openId: 'ou_self',
        unionId: 'on_self',
        name: 'Self User',
      },
    ]);
    expect(message.senderUserId).toBe('700-other');
    expect(message.senderOpenId).toBe('ou_other');
    expect(message.rootMessageId).toBe('7620761272321400000');
    expect(message.parentMessageId).toBe('7620761272321399999');
    expect(message.conversation?.chatMode).toBe('topic');
    expect(message.conversation?.isExternal).toBe(false);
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
    expect(envelope).toBeTruthy();
    if (!envelope) throw new Error('expected parsed inbound envelope');
    expect(envelope.messageId, 'Outer numeric id must win over item.id').toBe('42001');
    expect(envelope.feedId).toBe('42000');
    expect(envelope.senderUserId).toBe('700-other');
    expect(envelope.createTimeMs).toBe(1764501000123);
    expect(envelope.text).toBe('@self /botmux compact');
    expect(envelope.openMessageId).toBe('om_compact_42001');
    expect(envelope.conversation?.openChatId).toBe('oc_compact');

    const detail = parseOpenLarkInboundMessage({
      item: {
        id: '42001',
        parts: [{ type: 'at', refId: 'ou_self', isAtMe: true, text: '@self' }],
      },
    });
    expect(detail?.messageId).toBe('42001');
    expect(detail?.mentions[0]?.openId).toBe('ou_self');
    expect(detail?.mentions[0]?.isSelf).toBe(true);

    const prefixedDetail = parseOpenLarkInboundMessage({ item: { id: 'msg:42001' } });
    expect(prefixedDetail?.messageId).toBe('42001');
    const nonNumericDetail = parseOpenLarkInboundMessage({
      id: 42004,
      item: { id: 'om_detail_alias', text: 'outer id remains authoritative' },
    });
    expect(nonNumericDetail?.messageId).toBe('42004');
    expect(nonNumericDetail?.text).toBe('outer id remains authoritative');

    const recalled = parseOpenLarkInboundMessage({ id: 42002, op: 'recall', feedId: '42000' });
    const gone = parseOpenLarkInboundMessage({ id: 42003, op: 'delete', feedId: '42000', gone: true });
    expect(recalled?.isRemoved).toBe(true);
    expect(gone?.isRemoved).toBe(true);
  });

  it('synthesizes missing mention text and degrades to a sanitized preview without parts', () => {
    const fromParts = parseOpenLarkInboundMessage({
      messageId: '1001',
      parts: [
        { type: 'at', user_id: '700-self', name: 'self' },
        { type: 'text', text: ' /botmux status' },
      ],
    });
    expect(fromParts?.text).toBe('@self /botmux status');
    expect(fromParts?.mentions[0]?.userId).toBe('700-self');

    const preview = parseOpenLarkInboundMessage({
      messageId: '1002',
      textPreview: '@self /botmux hi\u0007',
    });
    expect(preview?.text).toBe('@self /botmux hi');
    expect(preview?.hasFullContent).toBe(false);
  });

  it('recognizes system, recalled, deleted, and bot messages without exposing raw content fields', () => {
    const system = parseOpenLarkInboundMessage({ messageId: '1', messageTypeName: 'SYSTEM' });
    const recalled = parseOpenLarkInboundMessage({ messageId: '2', recalled: true });
    const deleted = parseOpenLarkInboundMessage({ messageId: '3', changeType: 'message_delete' });
    const bot = parseOpenLarkInboundMessage({
      messageId: '4',
      sender: { id: 'bot-1', userType: 'agent', name: 'Automation' },
    });
    expect(system?.isSystem).toBe(true);
    expect(recalled?.isRemoved).toBe(true);
    expect(deleted?.isRemoved).toBe(true);
    expect(bot?.senderType).toBe('bot');
    expect('parts' in (bot as unknown as Record<string, unknown>)).toBe(false);
    expect('attachments' in (bot as unknown as Record<string, unknown>)).toBe(false);
  });

  it('clamps poll controls and always leaves a ten-second HTTP timeout margin', () => {
    expect(clampInboundWaitSec(undefined)).toBe(20);
    expect(clampInboundWaitSec(-4)).toBe(0);
    expect(clampInboundWaitSec(99)).toBe(25);
    expect(clampInboundLimit(undefined)).toBe(30);
    expect(clampInboundLimit(0)).toBe(1);
    expect(clampInboundLimit(500)).toBe(50);
    expect(inboundPollTimeoutMs(0)).toBe(10_000);
    expect(inboundPollTimeoutMs(20)).toBe(30_000);
    expect(inboundPollTimeoutMs(25)).toBe(35_000);
  });
});
