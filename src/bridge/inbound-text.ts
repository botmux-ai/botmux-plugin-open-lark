/**
 * Inbound text safety at the Botmux imUserBridge protocol boundary.
 *
 * The host (Botmux Core `parseImUserBridgeInboundMessage`) rejects an inbound
 * event when `text` is not a string, exceeds
 * `PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH` (8000 UTF-16 code units), or contains
 * C0/DEL control characters other than TAB (0x09), LF (0x0A) and CR (0x0D).
 * A single offending event makes the whole poll envelope fail validation and
 * can poison every subsequent poll, so every emitted text must be normalized
 * here as the last line of defence.
 */
export const IM_USER_BRIDGE_INBOUND_TEXT_MAX_LENGTH = 8_000;

// Mirrors the host protocol regex: \u0000-\u0008, \u000b, \u000c,
// \u000e-\u001f and \u007f. TAB/LF/CR are intentionally retained.
const FORBIDDEN_INBOUND_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;

/**
 * Remove protocol-forbidden control characters and cap the text at the
 * protocol length. Truncation never splits a UTF-16 surrogate pair: when the
 * cut would leave a leading surrogate as the final code unit, that surrogate
 * is dropped together with the (not-yet-included) trailing unit.
 */
export function sanitizeInboundEventText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const cleaned = value.replace(FORBIDDEN_INBOUND_CONTROL_RE, '');
  if (cleaned.length <= IM_USER_BRIDGE_INBOUND_TEXT_MAX_LENGTH) return cleaned;

  let cut = IM_USER_BRIDGE_INBOUND_TEXT_MAX_LENGTH;
  const codeUnitAtCutEdge = cleaned.charCodeAt(cut - 1);
  if (
    codeUnitAtCutEdge >= HIGH_SURROGATE_START &&
    codeUnitAtCutEdge <= HIGH_SURROGATE_END
  ) {
    // The retained prefix ends with a lone leading surrogate; drop it so the
    // emitted string never contains a half surrogate pair.
    cut -= 1;
  }
  return cleaned.slice(0, cut);
}
