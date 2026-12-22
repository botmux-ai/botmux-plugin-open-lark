import { describe, it, expect } from 'bun:test';
import {
  buildSaveConfigPatch,
  describeBridgeStatus,
  validateAccountIndexInput,
  validateBaseUrlInput,
  validateServicePortInput,
} from '../../src/dashboard/helpers.ts';

describe('Dashboard validation and formatting helpers', () => {
  it('validates Base URL, Account Index, and Service Port inputs cleanly', () => {
    expect(validateBaseUrlInput('http://127.0.0.1:8081').ok).toBe(true);
    expect(validateBaseUrlInput('https://open-lark.example.com').ok).toBe(true);
    expect(validateBaseUrlInput('').ok).toBe(false);
    expect(validateBaseUrlInput('ws://127.0.0.1:8081').ok).toBe(false);
    expect(validateBaseUrlInput('http://user:pass@127.0.0.1:8081').ok).toBe(false);

    expect(validateAccountIndexInput('').ok).toBe(true);
    expect(validateAccountIndexInput('0').ok).toBe(true);
    expect(validateAccountIndexInput('3').ok).toBe(true);
    expect(validateAccountIndexInput('-2').ok).toBe(false);
    expect(validateAccountIndexInput('foo').ok).toBe(false);

    expect(validateServicePortInput('').ok).toBe(true);
    expect(validateServicePortInput('18950').ok).toBe(true);
    expect(validateServicePortInput('0').ok).toBe(false);
    expect(validateServicePortInput('70000').ok).toBe(false);
  });

  it('builds write-only save patches without sending empty tokens', () => {
    const keepExisting = buildSaveConfigPatch({
      baseUrl: 'http://127.0.0.1:8081',
      tokenInput: '',
      clearToken: false,
      accountIndexInput: '2',
      servicePortInput: '18951',
    });
    expect(keepExisting).toEqual({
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
    expect(cleared).toEqual({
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
    expect(okSummary.tone).toBe('ok');
    expect(okSummary.title.includes('Alice')).toBeTruthy();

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
    expect(expiredSummary.tone).toBe('err');
    expect(expiredSummary.title.includes('auth_expired')).toBeTruthy();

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
    expect(notCfg.tone).toBe('warn');
  });
});
