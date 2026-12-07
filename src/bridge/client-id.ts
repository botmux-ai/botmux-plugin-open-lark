import { createHash } from 'node:crypto';

const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Derives a deterministic RFC-4122 UUID with version 5 and variant bits set. */
export function deriveStableClientId(seed: string, operation: string): string {
  const bytes = createHash('sha256').update(seed).update('\0').update(operation).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  if (!UUID_V5_RE.test(uuid)) {
    throw new Error('Failed to derive a valid UUIDv5 clientId.');
  }
  return uuid;
}
