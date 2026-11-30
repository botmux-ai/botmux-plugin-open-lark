import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.equal(validateOpenLarkBaseUrl('http://127.0.0.1:8081/'), 'http://127.0.0.1:8081');
    assert.equal(validateOpenLarkBaseUrl('http://127.0.0.1:8081/agent/v1'), 'http://127.0.0.1:8081');
    assert.equal(validateOpenLarkBaseUrl('https://open-lark.local:8443'), 'https://open-lark.local:8443');

    assert.throws(() => validateOpenLarkBaseUrl('ftp://127.0.0.1:8081'));
    assert.throws(() => validateOpenLarkBaseUrl('http://user:pass@127.0.0.1:8081'));
    assert.throws(() => validateOpenLarkBaseUrl('http://127.0.0.1:8081?token=abc'));
    assert.throws(() => validateOpenLarkBaseUrl('http://169.254.169.254/latest'));
    assert.throws(() => validateOpenLarkBaseUrl('not-a-url'));
  });

  it('validates optional accountIndex strictly as non-negative integer', () => {
    assert.equal(parseOptionalAccountIndex(undefined), undefined);
    assert.equal(parseOptionalAccountIndex(''), undefined);
    assert.equal(parseOptionalAccountIndex(null), undefined);
    assert.equal(parseOptionalAccountIndex(0), 0);
    assert.equal(parseOptionalAccountIndex('2'), 2);
    assert.throws(() => parseOptionalAccountIndex('-1'));
    assert.throws(() => parseOptionalAccountIndex('1.5'));
    assert.throws(() => parseOptionalAccountIndex('abc'));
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
      assert.equal(tokenStat.mode & 0o777, 0o600);
      assert.equal(cfgStat.mode & 0o777, 0o600);

      const rawConfigJson = await fsp.readFile(getConfigPath(tmp), 'utf8');
      assert.ok(!rawConfigJson.includes(secretToken), 'config.json must not contain plaintext token');

      const loaded = await loadPluginSettings(tmp);
      assert.equal(loaded.config.openLark.baseUrl, 'http://127.0.0.1:9091');
      assert.equal(loaded.config.openLark.accountIndex, 1);
      assert.equal(loaded.token, secretToken);

      const redacted = redactConfig(loaded.config, loaded.token);
      assert.equal(redacted.openLark.hasToken, true);
      assert.ok(!JSON.stringify(redacted).includes(secretToken));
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
      assert.equal(st.mode & 0o777, 0o600);

      // Re-instantiate fresh instance to verify durable disk persistence
      const reloaded = new PersistentIdCache(tmp, { maxChats: 10, maxMessages: 10 });
      const statsA = await reloaded.getStats(nsA);
      assert.equal(statsA.chats, 10, 'LRU eviction must cap entries at maxChats');
      assert.equal(statsA.messages, 1);

      const chatB = await reloaded.getChatMapping(nsB, 'oc_chat_0');
      assert.equal(chatB?.feedId, '9999999999999999999');

      const msgA = await reloaded.getMessageMapping(nsA, 'om_msg_1');
      assert.equal(msgA?.messageId, '7620761272321199999');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
