/**
 * Total byte budget for an inbound poll response.
 *
 * Botmux Core enforces `PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES`
 * (1 MiB) on the raw HTTP response body and rejects the whole envelope with
 * `plugin_im_user_bridge_response_too_large`; because the cursor is not
 * advanced on rejection, an oversize batch becomes a repeating poison pill.
 *
 * The plugin emits the same events under both canonical `messages` and the
 * transitional `events` alias, so every byte is serialized twice and the
 * budget must be measured on the final JSON object (both aliases included).
 */
export const INBOUND_RESPONSE_MAX_BYTES = 1024 * 1024;

/** Safety margin for serializer/framing differences. */
export const INBOUND_RESPONSE_BYTE_RESERVE = 32 * 1024;

export const INBOUND_RESPONSE_BUDGET_BYTES =
  INBOUND_RESPONSE_MAX_BYTES - INBOUND_RESPONSE_BYTE_RESERVE;

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

/** Byte length of the exact JSON body the HTTP layer will serialize. */
export function measureJsonBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

/** Halve the upstream page size while keeping at least one change. */
export function shrinkPollLimit(limit: number): number {
  return Math.max(1, Math.floor(limit / 2));
}

/**
 * Last-resort fit for a single (or very small) batch whose extreme metadata or
 * text still exceeds the budget. Text is the only unbounded field we emit;
 * shorten it on UTF-16 boundaries that never split a surrogate pair. The
 * returned events are copies; input is not mutated.
 */
export function fitEventsToByteBudget<
  T extends { text: string },
>(events: T[], budgetBytes: number, measure: (candidate: T[]) => number): T[] {
  if (events.length === 0 || measure(events) <= budgetBytes) return events;
  const next = events.map(event => ({ ...event }));
  // Shrink the longest texts first until the doubled-alias envelope fits.
  for (let guard = 0; guard < 200; guard += 1) {
    if (measure(next) <= budgetBytes) break;
    let index = -1;
    let longest = 0;
    for (let i = 0; i < next.length; i += 1) {
      const len = next[i]!.text.length;
      if (len > longest) {
        longest = len;
        index = i;
      }
    }
    if (index === -1 || longest === 0) break;
    const current = next[index]!.text;
    // Remove ~12.5% of the longest text, then re-run the surrogate-safe cut.
    const target = Math.max(0, Math.floor(current.length * 0.875));
    let cut = target;
    const edge = current.charCodeAt(cut - 1);
    if (edge >= 0xd800 && edge <= 0xdbff) cut -= 1;
    next[index]!.text = current.slice(0, cut);
  }
  return next;
}
