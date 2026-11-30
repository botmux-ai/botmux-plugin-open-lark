import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSaveConfigPatch,
  describeBridgeStatus,
  validateAccountIndexInput,
  validateBaseUrlInput,
  validateServicePortInput,
} from '../../src/dashboard/helpers.ts';

describe('Dashboard validation and formatting helpers', () => {
  it('validates Base URL, Account Index, and Service Port inputs cleanly', () => {
    assert.equal(validateBaseUrlInput('http://127.0.0.1:8081').ok, true);
    assert.equal(validateBaseUrlInput('https://open-lark.example.com').ok, true);
    assert.equal(validateBaseUrlInput('').ok, false);
    assert.equal(validateBaseUrlInput('ws://127.0.0.1:8081').ok, false);
    assert.equal(validateBaseUrlInput('http://user:pass@127.0.0.1:8081').ok, false);

    assert.equal(validateAccountIndexInput('').ok, true);
    assert.equal(validateAccountIndexInput('0').ok, true);
    assert.equal(validateAccountIndexInput('3').ok, true);
    assert.equal(validateAccountIndexInput('-2').ok, false);
    assert.equal(validateAccountIndexInput('foo').ok, false);

    assert.equal(validateServicePortInput('').ok, true);
    assert.equal(validateServicePortInput('18950').ok, true);
    assert.equal(validateServicePortInput('0').ok, false);
    assert.equal(validateServicePortInput('70000').ok, false);
  });

  it('builds write-only save patches without sending empty tokens', () => {
    const keepExisting = buildSaveConfigPatch({
      baseUrl: 'http://127.0.0.1:8081',
      tokenInput: '',
      clearToken: false,
      accountIndexInput: '2',
      servicePortInput: '18951',
    });
    assert.deepEqual(keepExisting, {
      openLark: {
        baseUrl: 'http://127.0.0.1:8081',
        accountIndex: 2,
      },
      service: { port: 18951 },
    });

    const cleared = buildSaveConfigPatch({
      baseUrl: 'http://127.0.0.1:8081',
      tokenInput: 'ignored-when-clear-true',
      clearToken: true,
      accountIndexInput: '',
    });
    assert.deepEqual(cleared, {
      openLark: {
        baseUrl: 'http://127.0.0.1:8081',
        accountIndex: null,
        clearToken: true,
      },
    });
  });

  it('formats bridge status summaries for all states', () => {
    const cfg = {
      schemaVersion: 1 as const,
      openLark: { baseUrl: 'http://127.0.0.1:8081', hasToken: true, tokenHint: 'ol••••99' },
      service: { port: 18950 },
    };

    const okSummary = describeBridgeStatus(
      {
        ok: true,
        platform: 'lark',
        ready: true,
        authenticated: true,
        reason: null,
        user: { id: '1001', name: 'Alice' },
        capabilities: ['status', 'send', 'react'],
        detail: 'Connected to Open Lark',
      },
      cfg,
    );
    assert.equal(okSummary.tone, 'ok');
    assert.ok(okSummary.title.includes('Alice'));

    const expiredSummary = describeBridgeStatus(
      {
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        reason: 'auth_expired',
        user: null,
        capabilities: ['status', 'send', 'react'],
        detail: 'HTTP 401',
      },
      cfg,
    );
    assert.equal(expiredSummary.tone, 'err');
    assert.ok(expiredSummary.title.includes('auth_expired'));

    const notCfg = describeBridgeStatus(
      {
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        reason: 'not_configured',
        user: null,
        capabilities: ['status', 'send', 'react'],
        detail: 'Open Lark Agent Token is not configured.',
      },
      cfg,
    );
    assert.equal(notCfg.tone, 'warn');
  });
});
