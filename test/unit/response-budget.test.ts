import { describe, it, expect } from 'bun:test';
import {
  INBOUND_RESPONSE_BUDGET_BYTES,
  INBOUND_RESPONSE_MAX_BYTES,
  fitEventsToByteBudget,
  measureJsonBytes,
  shrinkPollLimit,
  utf8ByteLength,
} from '../../src/bridge/response-budget.ts';

describe('inbound response byte budget', () => {
  it('mirrors Core 1 MiB limit with a safety reserve', () => {
    expect(INBOUND_RESPONSE_MAX_BYTES).toBe(1024 * 1024);
    expect(INBOUND_RESPONSE_BUDGET_BYTES).toBeLessThan(INBOUND_RESPONSE_MAX_BYTES);
  });

  it('counts UTF-8 bytes (CJK is 3 bytes per code unit)', () => {
    expect(utf8ByteLength('a')).toBe(1);
    expect(utf8ByteLength('字')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
  });

  it('measures the serialized JSON including both aliases', () => {
    const event = { text: '字'.repeat(8_000) };
    const single = measureJsonBytes({ events: [event] });
    const doubled = measureJsonBytes({ events: [event], messages: [event] });
    expect(doubled).toBeGreaterThan(single * 1.9);
    // ~22 max-length CJK events cross the 1 MiB cap once duplicated.
    const batch = Array.from({ length: 22 }, () => ({ text: '字'.repeat(8_000) }));
    const batchBytes = measureJsonBytes({ events: batch, messages: batch });
    expect(batchBytes).toBeGreaterThan(INBOUND_RESPONSE_MAX_BYTES);
  });

  it('halves the limit but never below one', () => {
    expect(shrinkPollLimit(50)).toBe(25);
    expect(shrinkPollLimit(25)).toBe(12);
    expect(shrinkPollLimit(3)).toBe(1);
    expect(shrinkPollLimit(1)).toBe(1);
  });

  it('fits an over-budget event batch by shortening the longest text', () => {
    const events = [
      ...Array.from({ length: 24 }, () => ({ text: '字'.repeat(8_000) })),
      { text: 'short' },
    ];
    const measure = (candidate: Array<{ text: string }>) =>
      measureJsonBytes({ events: candidate, messages: candidate });
    expect(measure(events)).toBeGreaterThan(INBOUND_RESPONSE_BUDGET_BYTES);
    const fitted = fitEventsToByteBudget(events, INBOUND_RESPONSE_BUDGET_BYTES, measure);
    expect(measure(fitted)).toBeLessThanOrEqual(INBOUND_RESPONSE_BUDGET_BYTES);
    // The short event is untouched; long events are shortened but present.
    expect(fitted[24]?.text).toBe('short');
    expect(fitted[0]!.text.length).toBeLessThan(8_000);
    expect(fitted.length).toBe(25);
    // Input is not mutated.
    expect(events[0]!.text.length).toBe(8_000);
  });

  it('leaves a fitting batch untouched', () => {
    const events = [{ text: 'ok' }];
    const measure = (candidate: Array<{ text: string }>) =>
      measureJsonBytes({ events: candidate, messages: candidate });
    const fitted = fitEventsToByteBudget(events, INBOUND_RESPONSE_BUDGET_BYTES, measure);
    expect(fitted[0]?.text).toBe('ok');
  });
});
