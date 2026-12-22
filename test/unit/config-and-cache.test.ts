import { describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyConfigPatch,
  createDefaultConfig,
  parseOptionalAccountIndex,
  redactConfig,
  validateOpenLarkBaseUrl,
} from '../../src/config/schema.ts';
import {
  getAgentTokenPath,
  getConfigPath,
  loadPluginSettings,
  savePluginSettings,
} from '../../src/config/store.ts';
import { PersistentIdCache, makeCacheNamespaceKey } from '../../src/state/cache.ts';

describe('Config validation, 0600 token storage, and bounded atomic ID cache', () => {
  it('validates HTTP/HTTPS Open Lark base URLs and rejects unsafe schemes/hosts', () => {
    expect(validateOpenLarkBaseUrl('http://127.0.0.1:8081/')).toBe('http://127.0.0.1:8081');
    expect(validateOpenLarkBaseUrl('http://127.0.0.1:8081/agent/v1')).toBe('http://127.0.0.1:8081');
    expect(validateOpenLarkBaseUrl('https://open-lark.local:8443')).toBe('https://open-lark.local:8443');

    expect(() => validateOpenLarkBaseUrl('ftp://127.0.0.1:8081')).toThrow();
    expect(() => validateOpenLarkBaseUrl('http://user:pass@127.0.0.1:8081')).toThrow();
    expect(() => validateOpenLarkBaseUrl('http://127.0.0.1:8081?token=abc')).toThrow();
    expect(() => validateOpenLarkBaseUrl('http://169.254.169.254/latest')).toThrow();
    expect(() => validateOpenLarkBaseUrl('not-a-url')).toThrow();
  });

  it('validates optional accountIndex strictly as non-negative integer', () => {
    expect(parseOptionalAccountIndex(undefined)).toBe(undefined);
    expect(parseOptionalAccountIndex('')).toBe(undefined);
    expect(parseOptionalAccountIndex(null)).toBe(undefined);
    expect(parseOptionalAccountIndex(0)).toBe(0);
    expect(parseOptionalAccountIndex('2')).toBe(2);
    expect(() => parseOptionalAccountIndex('-1')).toThrow();
    expect(() => parseOptionalAccountIndex('1.5')).toThrow();
    expect(() => parseOptionalAccountIndex('abc')).toThrow();
  });

  it('persists token strictly in 0600 private/agent.token and never writes plaintext token to config.json or redacted output', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-cfg-test-'));
    try {
      const secretToken = 'ol_private_token_must_never_leak_42';
      const { config, token } = applyConfigPatch(createDefaultConfig(), null, {
        openLark: {
          baseUrl: 'http://127.0.0.1:9091',
          accountIndex: 1,
          token: secretToken,
        },
        service: { port: 19455 },
      });

      await savePluginSettings(tmp, config, token);

      const tokenStat = await fsp.stat(getAgentTokenPath(tmp));
      const cfgStat = await fsp.stat(getConfigPath(tmp));
      expect(tokenStat.mode & 0o777).toBe(0o600);
      expect(cfgStat.mode & 0o777).toBe(0o600);

      const rawConfigJson = await fsp.readFile(getConfigPath(tmp), 'utf8');
      expect(!rawConfigJson.includes(secretToken), 'config.json must not contain plaintext token').toBeTruthy();

      const loaded = await loadPluginSettings(tmp);
      expect(loaded.config.openLark.baseUrl).toBe('http://127.0.0.1:9091');
      expect(loaded.config.openLark.accountIndex).toBe(1);
      expect(loaded.token).toBe(secretToken);

      const redacted = redactConfig(loaded.config, loaded.token);
      expect(redacted.openLark.hasToken).toBe(true);
      expect(!JSON.stringify(redacted).includes(secretToken)).toBeTruthy();
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('persists oc_/om_ mappings atomically with 0600 mode, namespace isolation, and bounded LRU size', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-cache-test-'));
    try {
      const cache = new PersistentIdCache(tmp, { maxChats: 10, maxMessages: 10 });
      const nsA = makeCacheNamespaceKey('http://127.0.0.1:8081', 0);
      const nsB = makeCacheNamespaceKey('http://127.0.0.1:8081', 1);

      for (let i = 0; i < 15; i++) {
        await cache.setChatMapping(nsA, `oc_chat_${i}`, { feedId: `76207612723211000${i}` });
      }
      await cache.setChatMapping(nsB, 'oc_chat_0', { feedId: '9999999999999999999' });
      await cache.setMessageMapping(nsA, 'om_msg_1', { messageId: '7620761272321199999', feedId: '7620761272321100014' });

      const st = await fsp.stat(cache.filePath);
      expect(st.mode & 0o777).toBe(0o600);

      // Re-instantiate fresh instance to verify durable disk persistence
      const reloaded = new PersistentIdCache(tmp, { maxChats: 10, maxMessages: 10 });
      const statsA = await reloaded.getStats(nsA);
      expect(statsA.chats, 'LRU eviction must cap entries at maxChats').toBe(10);
      expect(statsA.messages).toBe(1);

      const chatB = await reloaded.getChatMapping(nsB, 'oc_chat_0');
      expect(chatB?.feedId).toBe('9999999999999999999');

      const msgA = await reloaded.getMessageMapping(nsA, 'om_msg_1');
      expect(msgA?.messageId).toBe('7620761272321199999');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
