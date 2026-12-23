import { describe, it, expect } from 'bun:test';
import { parseOpenLarkConversation } from '../../src/openlark/client.ts';
import {
  IM_USER_BRIDGE_INBOUND_TEXT_MAX_LENGTH,
  sanitizeInboundEventText,
} from '../../src/bridge/inbound-text.ts';

// The exact host protocol rule from botmux Core
// `parseImUserBridgeInboundMessage` (PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH).
const HOST_FORBIDDEN_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

describe('parseOpenLarkConversation sparse external contract (P0)', () => {
  it('resolves a sparse internal group detail to isExternal=false', () => {
    // Real GET /agent/v1/conversations/:feedId payload for an internal group:
    // isExternal/isExternalGroup are omitted entirely.
    const info = parseOpenLarkConversation({
      feedId: '7620761272321400100',
      openChatId: 'oc_internal_group',
      isGroup: true,
      chatMode: 'group',
      groupTags: [],
      name: '内部群',
    });
    expect(info).toBeTruthy();
    expect(info?.isExternal).toBe(false);
    expect(info?.detailComplete).toBe(true);
    expect(info?.isGroup).toBe(true);
  });

  it('resolves a sparse internal p2p detail to isExternal=false', () => {
    const info = parseOpenLarkConversation({
      feedId: '7620761272321400200',
      isGroup: false,
      chatMode: 'direct',
      name: 'Alice',
    });
    expect(info).toBeTruthy();
    expect(info?.isExternal).toBe(false);
    expect(info?.detailComplete).toBe(true);
    expect(info?.isP2p).toBe(true);
  });

  it('marks an external group via isExternalGroup=true', () => {
    const info = parseOpenLarkConversation({
      feedId: '7620761272321400300',
      isGroup: true,
      chatMode: 'group',
      groupTags: ['外部'],
      isExternalGroup: true,
    });
    expect(info?.isExternal).toBe(true);
  });

  it('marks an external group via snake_case is_external_group', () => {
    const info = parseOpenLarkConversation({
      feed_id: '7620761272321400301',
      is_group: true,
      chat_mode: 'group',
      group_tags: [],
      is_external_group: true,
    });
    expect(info?.isExternal).toBe(true);
  });

  it('marks an external group solely from the Chinese 外部 groupTag', () => {
    const info = parseOpenLarkConversation({
      feedId: '7620761272321400302',
      isGroup: true,
      chatMode: 'group',
      groupTags: ['公开', '外部'],
    });
    expect(info?.isExternal).toBe(true);
  });

  it('marks an external group solely from an English External groupTag', () => {
    const tags = ['external', 'External', 'EXTERNAL'];
    tags.forEach((tag, index) => {
      const info = parseOpenLarkConversation({
        feedId: `762076127232140050${index}`,
        isGroup: true,
        chatMode: 'group',
        groupTags: [tag],
      });
      expect(info?.isExternal, tag).toBe(true);
    });
  });

  it('accepts tag objects and comma-separated tag strings', () => {
    const fromObject = parseOpenLarkConversation({
      feedId: '1',
      chatMode: 'group',
      groupTags: [{ name: '外部' }],
    });
    expect(fromObject?.isExternal).toBe(true);

    const fromLabel = parseOpenLarkConversation({
      feedId: '2',
      chatMode: 'group',
      groupTags: [{ label: 'External' }],
    });
    expect(fromLabel?.isExternal).toBe(true);

    const fromStringList = parseOpenLarkConversation({
      feedId: '3',
      chatMode: 'group',
      group_tags: '公开,外部,合作伙伴',
    });
    expect(fromStringList?.isExternal).toBe(true);
  });

  it('marks an external p2p via isExternal=true and aliases', () => {
    const direct = parseOpenLarkConversation({
      feedId: '7620761272321400400',
      isGroup: false,
      chatMode: 'direct',
      isExternal: true,
    });
    expect(direct?.isExternal).toBe(true);

    const snake = parseOpenLarkConversation({
      feedId: '7620761272321400401',
      chatMode: 'direct',
      is_external: true,
    });
    expect(snake?.isExternal).toBe(true);

    const alias = parseOpenLarkConversation({
      feedId: '7620761272321400402',
      chatMode: 'direct',
      external: true,
    });
    expect(alias?.isExternal).toBe(true);
  });

  it('lets any true external flag win over an explicit false on another spelling', () => {
    const info = parseOpenLarkConversation({
      feedId: '9',
      isGroup: true,
      chatMode: 'group',
      isExternal: false,
      isExternalGroup: true,
    });
    expect(info?.isExternal).toBe(true);
  });

  it('keeps a feed-only partial record unknown (fail-closed input)', () => {
    const info = parseOpenLarkConversation({ feedId: '7620761272321499999' });
    expect(info).toBeTruthy();
    expect(info?.isExternal).toBeUndefined();
    expect(info?.detailComplete).toBe(false);
  });

  it('accepts the fallback feed id and nested conversation wrappers', () => {
    const fallback = parseOpenLarkConversation({}, '4242');
    expect(fallback?.feedId).toBe('4242');
    expect(fallback?.detailComplete).toBe(false);

    const wrapped = parseOpenLarkConversation({
      data: {
        conversation: {
          feedId: '555',
          isGroup: true,
          chatMode: 'group',
          groupTags: [],
        },
      },
    });
    expect(wrapped?.feedId).toBe('555');
    expect(wrapped?.isExternal).toBe(false);
  });

  it('still returns null without any usable feed id', () => {
    expect(parseOpenLarkConversation({ isGroup: true, chatMode: 'group' })).toBeNull();
  });
});

describe('sanitizeInboundEventText protocol safety (P0)', () => {
  it('strips every forbidden C0/DEL control char while keeping tab/LF/CR', () => {
    const input =
      'a\x00b\x01c\x07d\x08e\tf\ng\rh\x0b i\x0c j\x0e k\x1f l\x7f m';
    const out = sanitizeInboundEventText(input);
    expect(out).toBe('abcde\tf\ng\rh i j k l m');
    expect(HOST_FORBIDDEN_CONTROL_RE.test(out)).toBe(false);
  });

  it('truncates the real 18,391-char log message to exactly 8000 units', () => {
    // Mirrors the production poison-pill message length reported in the P0.
    const input = '2026-12-23T10:00:00Z '.repeat(900).slice(0, 18_391);
    expect(input.length).toBe(18_391);
    const out = sanitizeInboundEventText(input);
    expect(out.length).toBe(IM_USER_BRIDGE_INBOUND_TEXT_MAX_LENGTH);
    expect(out.length).toBeLessThanOrEqual(8_000);
    expect(HOST_FORBIDDEN_CONTROL_RE.test(out)).toBe(false);
  });

  it('sanitizes a huge message that also contains control characters', () => {
    const input = `${'x'.repeat(10_000)}\x00\x07${'y'.repeat(10_000)}\x7f`;
    const out = sanitizeInboundEventText(input);
    expect(out.length).toBe(8_000);
    expect(HOST_FORBIDDEN_CONTROL_RE.test(out)).toBe(false);
    expect(out.includes('\x00')).toBe(false);
    expect(out.includes('\x7f')).toBe(false);
  });

  it('does not split an emoji UTF-16 surrogate pair at the truncation edge', () => {
    // 😀 = U+1F600 -> high surrogate at code unit 7999, low at 8000 when the
    // prefix is 7999 ASCII chars. A naive slice(0, 8000) would leave a lone
    // high surrogate as the last unit.
    const input = `${'a'.repeat(7_999)}😀${'b'.repeat(100)}`;
    const out = sanitizeInboundEventText(input);
    expect(out.length).toBeLessThanOrEqual(8_000);
    expect(/[\ud800-\udbff]$/.test(out), 'must not end on a lone high surrogate').toBe(false);
    expect(/[\udc00-\udfff]$/.test(out), 'must not end on a lone low surrogate').toBe(false);

    // When the pair fits exactly inside the limit it must be preserved whole.
    const exactFit = `${'a'.repeat(7_998)}😀`;
    expect(exactFit.length).toBe(8_000);
    const kept = sanitizeInboundEventText(exactFit);
    expect(kept.length).toBe(8_000);
    expect(kept.includes('😀')).toBe(true);
  });

  it('leaves short safe text untouched and handles non-string input', () => {
    expect(sanitizeInboundEventText('hello world')).toBe('hello world');
    expect(sanitizeInboundEventText('line1\nline2\tx\ry')).toBe('line1\nline2\tx\ry');
    expect(sanitizeInboundEventText(undefined)).toBe('');
    expect(sanitizeInboundEventText(null)).toBe('');
    expect(sanitizeInboundEventText(42)).toBe('');
    expect(sanitizeInboundEventText('')).toBe('');
  });
});
