import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  findBestAnchorMatch,
  isOpenLarkProviderMessageId,
  isPageOlderThanAnchor,
  normalizeAnchorTimeMs,
} from '../../src/openlark/anchor.ts';
import type { OpenLarkMessageItem } from '../../src/types.ts';

describe('Open Lark anchor matching engine', () => {
  const baseTime = 1764500000000;

  const sampleMessages: OpenLarkMessageItem[] = [
    {
      messageId: '7620761272321100001',
      createTimeMs: baseTime - 300_000,
      senderName: 'Alice',
      text: 'Earlier message outside window',
    },
    {
      messageId: '7620761272321100002',
      createTimeMs: baseTime - 500,
      senderName: 'Bob',
      text: '@ReviewBot please review PR #42 for the bridge protocol changes',
    },
    {
      messageId: '7620761272321100003',
      openMessageId: 'om_exact_target_3',
      createTimeMs: baseTime + 1_000,
      senderName: 'Charlie',
      text: 'Status update ready',
    },
  ];

  it('wins immediately on exact openMessageId match', () => {
    const matched = findBestAnchorMatch(sampleMessages, {
      openMessageId: 'om_exact_target_3',
      anchor: { createTimeMs: baseTime + 50_000, senderName: 'Other', textSnippet: 'unrelated' },
    });
    assert.equal(matched?.messageId, '7620761272321100003');
  });

  it('matches accurately by createTimeMs + senderName + truncated textSnippet (stripping @mention and ellipsis)', () => {
    const matched = findBestAnchorMatch(sampleMessages, {
      openMessageId: 'om_unknown_2',
      anchor: {
        createTimeMs: baseTime,
        senderName: 'bob',
        textSnippet: 'please review PR #42 for the bridge...',
      },
    });
    assert.equal(matched?.messageId, '7620761272321100002');
  });

  it('rejects candidates outside the timestamp tolerance window (fail-closed)', () => {
    const matched = findBestAnchorMatch(sampleMessages, {
      openMessageId: 'om_old',
      anchor: {
        createTimeMs: baseTime,
        senderName: 'Alice',
        textSnippet: 'Earlier message outside window',
      },
    });
    assert.equal(matched, null);
  });

  it('fails closed on ambiguous identical candidates inside the same time window', () => {
    const dupMessages: OpenLarkMessageItem[] = [
      {
        messageId: '7620761272321100010',
        createTimeMs: baseTime + 1_000,
        senderName: 'Alice',
        text: 'ok',
      },
      {
        messageId: '7620761272321100011',
        createTimeMs: baseTime + 1_500,
        senderName: 'Alice',
        text: 'ok',
      },
    ];
    const matched = findBestAnchorMatch(dupMessages, {
      anchor: {
        createTimeMs: baseTime + 1_200,
        senderName: 'Alice',
        textSnippet: 'ok',
      },
    });
    assert.equal(matched, null);
  });

  it('never matches on senderName alone when both timestamp and text are missing', () => {
    const matched = findBestAnchorMatch(sampleMessages, {
      anchor: { senderName: 'Bob' },
    });
    assert.equal(matched, null);
  });

  it('passes numeric provider message IDs through without treating them as om_ IDs', () => {
    assert.equal(isOpenLarkProviderMessageId('7620761272321100001'), true);
    assert.equal(isOpenLarkProviderMessageId('om_7620761272321100001'), false);
    assert.equal(isOpenLarkProviderMessageId('123abc'), false);
    assert.equal(isOpenLarkProviderMessageId(' 123'), false);
  });

  it('normalizes second-precision timestamps to milliseconds and stops scanning older pages', () => {
    assert.equal(normalizeAnchorTimeMs({ createTimeMs: 1764500000 }), 1764500000000);
    const oldPage: OpenLarkMessageItem[] = [
      { messageId: '1', createTimeMs: baseTime - 20 * 60_000, text: 'very old' },
    ];
    assert.equal(isPageOlderThanAnchor(oldPage, { createTimeMs: baseTime }), true);
    assert.equal(isPageOlderThanAnchor(sampleMessages, { createTimeMs: baseTime }), false);
  });
});
