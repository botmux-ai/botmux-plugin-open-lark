import type { ImUserBridgeStatusResponse, RedactedPluginConfig } from '../types.ts';
import {
  DEFAULT_OPEN_LARK_BASE_URL,
  DEFAULT_SERVICE_PORT,
  PREREQUISITE_NOT_READY_NOTICE,
} from '../types.ts';
import {
  buildSaveConfigPatch,
  describeBridgeStatus,
  validateAccountIndexInput,
  validateBaseUrlInput,
  validateServicePortInput,
} from './helpers.ts';

interface HostReact {
  createElement: (...args: unknown[]) => unknown;
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => void;
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => T;
  useMemo: <T>(factory: () => T, deps: unknown[]) => T;
}

export interface PluginDashboardApi {
  react: HostReact;
  getSettings(): Promise<unknown>;
  saveSettings(value: unknown): Promise<unknown>;
  getServiceStatus?: () => Promise<unknown>;
  startService?: () => Promise<unknown>;
  stopService?: () => Promise<unknown>;
  restartService?: () => Promise<unknown>;
}

interface SettingsEnvelope {
  ok?: boolean;
  error?: string;
  config?: RedactedPluginConfig;
  service?: {
    online: boolean;
    port: number;
    configuredPort: number;
    portRestartRequired?: boolean;
    uptimeSec?: number;
  };
  bridge?: ImUserBridgeStatusResponse | null;
  cacheStats?: { chats: number; messages: number };
}

const STYLES = {
  page: {
    maxWidth: '860px',
    margin: '0 auto',
    padding: '20px 16px 48px',
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    color: 'inherit',
    lineHeight: 1.5,
  },
  card: {
    border: '1px solid rgba(128,128,128,0.24)',
    borderRadius: '12px',
    padding: '16px 18px',
    marginBottom: '16px',
    background: 'rgba(128,128,128,0.035)',
  },
  subCard: {
    border: '1px solid rgba(128,128,128,0.22)',
    borderRadius: '10px',
    padding: '14px 16px',
    marginTop: '12px',
    background: 'rgba(128,128,128,0.03)',
  },
  banner: (tone: 'ok' | 'warn' | 'err' | 'neutral' | 'info') => ({
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap' as const,
    gap: '12px',
    padding: '12px 14px',
    borderRadius: '10px',
    border:
      tone === 'ok'
        ? '1px solid rgba(22,163,74,0.45)'
        : tone === 'warn'
          ? '1px solid rgba(234,179,8,0.45)'
          : tone === 'err'
            ? '1px solid rgba(220,38,38,0.45)'
            : tone === 'info'
              ? '1px solid rgba(37,99,235,0.4)'
              : '1px solid rgba(128,128,128,0.28)',
    background:
      tone === 'ok'
        ? 'rgba(22,163,74,0.09)'
        : tone === 'warn'
          ? 'rgba(234,179,8,0.09)'
          : tone === 'err'
            ? 'rgba(220,38,38,0.09)'
            : tone === 'info'
              ? 'rgba(37,99,235,0.08)'
              : 'rgba(128,128,128,0.06)',
  }),
  row: {
    display: 'flex',
    flexWrap: 'wrap' as const,
    gap: '8px',
    alignItems: 'center',
  },
  between: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap' as const,
    gap: '10px',
  },
  grid2: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
    gap: '12px',
  },
  kpiGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
    gap: '10px',
    marginTop: '12px',
  },
  kpiTile: {
    border: '1px solid rgba(128,128,128,0.18)',
    borderRadius: '8px',
    padding: '10px 12px',
    background: 'rgba(128,128,128,0.03)',
  },
  kpiLabel: {
    fontSize: '11.5px',
    opacity: 0.72,
    marginBottom: '4px',
  },
  kpiValue: {
    fontSize: '14px',
    fontWeight: 600,
  },
  label: {
    display: 'block',
    fontSize: '12.5px',
    fontWeight: 600,
    marginBottom: '5px',
    opacity: 0.9,
  },
  hint: {
    fontSize: '12px',
    opacity: 0.72,
    marginTop: '4px',
  },
  input: {
    width: '100%',
    boxSizing: 'border-box' as const,
    padding: '8px 10px',
    borderRadius: '7px',
    border: '1px solid rgba(128,128,128,0.35)',
    background: 'transparent',
    color: 'inherit',
    fontSize: '13px',
  },
  btn: {
    padding: '7px 13px',
    borderRadius: '7px',
    border: '1px solid rgba(128,128,128,0.35)',
    background: 'rgba(128,128,128,0.09)',
    color: 'inherit',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 500,
  },
  btnPrimary: {
    padding: '7px 14px',
    borderRadius: '7px',
    border: '1px solid #2563eb',
    background: '#2563eb',
    color: '#ffffff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  },
  btnDanger: {
    padding: '6px 11px',
    borderRadius: '7px',
    border: '1px solid rgba(220,38,38,0.45)',
    background: 'rgba(220,38,38,0.08)',
    color: '#ef4444',
    cursor: 'pointer',
    fontSize: '12px',
  },
  collapseBtn: {
    width: '100%',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap' as const,
    gap: '8px',
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid rgba(128,128,128,0.2)',
    background: 'rgba(128,128,128,0.05)',
    color: 'inherit',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
    textAlign: 'left' as const,
  },
  badge: (tone: 'ok' | 'warn' | 'muted' | 'err' | 'info') => ({
    display: 'inline-block',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background:
      tone === 'ok'
        ? 'rgba(22,163,74,0.18)'
        : tone === 'warn'
          ? 'rgba(234,179,8,0.22)'
          : tone === 'err'
            ? 'rgba(220,38,38,0.2)'
            : tone === 'info'
              ? 'rgba(37,99,235,0.18)'
              : 'rgba(128,128,128,0.2)',
    color:
      tone === 'ok'
        ? '#16a34a'
        : tone === 'warn'
          ? '#ca8a04'
          : tone === 'err'
            ? '#ef4444'
            : tone === 'info'
              ? '#3b82f6'
              : 'inherit',
  }),
};

/**
 * Integrated prerequisite management surface for Botmux's plugin management dialog.
 * Allows users to verify or configure their self-hosted Open Lark Base URL & Token
 * before enabling the plugin, and reports readiness directly to Botmux.
 */
function OpenLarkPrerequisiteGate(props: {
  pluginId: string;
  api: PluginDashboardApi;
  onReadinessChange(ready: boolean): void;
}) {
  const { api, onReadinessChange } = props;
  const React = api.react;
  const h = React.createElement;
  const { useState, useEffect, useCallback } = React;

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [cfg, setCfg] = useState<RedactedPluginConfig | undefined>(undefined);
  const [bridge, setBridge] = useState<ImUserBridgeStatusResponse | null>(null);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_OPEN_LARK_BASE_URL);
  const [tokenInput, setTokenInput] = useState('');
  const [accountIndex, setAccountIndex] = useState('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const env = (await api.getSettings()) as SettingsEnvelope;
      if (env?.config) {
        setCfg(env.config);
        setBaseUrl(env.config.openLark.baseUrl || DEFAULT_OPEN_LARK_BASE_URL);
        setAccountIndex(
          env.config.openLark.accountIndex !== undefined
            ? String(env.config.openLark.accountIndex)
            : '',
        );
      }
      const b = env?.bridge ?? null;
      setBridge(b);
      onReadinessChange(Boolean(b?.ready && b?.authenticated));
    } catch (err) {
      onReadinessChange(false);
      setMessage({ kind: 'err', text: `读取配置失败：${String(err)}` });
    } finally {
      setLoading(false);
    }
  }, [api, onReadinessChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveAndTest = useCallback(async () => {
    const urlCheck = validateBaseUrlInput(baseUrl);
    if (!urlCheck.ok) {
      setMessage({ kind: 'err', text: urlCheck.error || 'Base URL 无效' });
      return;
    }
    const acctCheck = validateAccountIndexInput(accountIndex);
    if (!acctCheck.ok) {
      setMessage({ kind: 'err', text: acctCheck.error || 'Account Index 无效' });
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      const saveRes = (await api.saveSettings({
        action: 'saveConfig',
        patch: buildSaveConfigPatch({
          baseUrl,
          tokenInput,
          clearToken: false,
          accountIndexInput: accountIndex,
        }),
      })) as { ok?: boolean; error?: string; config?: RedactedPluginConfig };

      if (saveRes?.ok === false) {
        setMessage({ kind: 'err', text: saveRes.error || '保存配置失败' });
        return;
      }

      // Immediately clear write-only token input after save
      setTokenInput('');
      if (saveRes?.config) setCfg(saveRes.config);

      const testRes = (await api.saveSettings({
        action: 'testConnection',
      })) as { ok?: boolean; error?: string; bridge?: ImUserBridgeStatusResponse };

      const nextBridge = testRes?.bridge ?? null;
      setBridge(nextBridge);
      const ready = Boolean(nextBridge?.ready && nextBridge?.authenticated);
      onReadinessChange(ready);

      if (ready) {
        setMessage({
          kind: 'ok',
          text: `连接成功：当前登录账号 ${nextBridge?.user?.name ?? 'Open Lark User'}`,
        });
      } else {
        const detail =
          typeof nextBridge?.detail === 'string' && nextBridge.detail
            ? nextBridge.detail
            : testRes?.error || '连接未就绪';
        setMessage({ kind: 'err', text: `连接检查未通过：${detail}` });
      }
    } catch (err) {
      setMessage({ kind: 'err', text: `操作失败：${String(err)}` });
    } finally {
      setBusy(false);
    }
  }, [api, baseUrl, tokenInput, accountIndex, onReadinessChange]);

  const summary = describeBridgeStatus(bridge, cfg);

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-section': 'prerequisite-gate' },
    h(
      'div',
      { style: STYLES.banner('info') },
      h('div', { style: { fontSize: '12.5px' } }, `${PREREQUISITE_NOT_READY_NOTICE}。`),
    ),
    h(
      'div',
      { style: STYLES.banner(loading ? 'neutral' : summary.tone) },
      h(
        'div',
        { style: { flex: '1 1 220px' } },
        h('div', { style: { fontSize: '13.5px', fontWeight: 600 } }, loading ? '正在检查 Open Lark 连接状态…' : summary.title),
        h('div', { style: { fontSize: '12px', opacity: 0.82, marginTop: '2px' } }, summary.subtitle),
      ),
      h(
        'button',
        { type: 'button', style: STYLES.btn, disabled: busy || loading, onClick: () => void load() },
        '重新检测',
      ),
    ),
    message
      ? h(
          'div',
          {
            style: STYLES.banner(message.kind === 'ok' ? 'ok' : 'err'),
            'data-notice': message.kind,
          },
          h('span', { style: { fontSize: '12.5px' } }, message.text),
        )
      : null,
    !bridge?.ready
      ? h(
          'div',
          { style: STYLES.subCard },
          h(
            'div',
            { style: STYLES.grid2 },
            h(
              'div',
              null,
              h('label', { style: STYLES.label }, 'Open Lark Base URL'),
              h('input', {
                style: STYLES.input,
                'data-field': 'gate-base-url',
                value: baseUrl,
                placeholder: DEFAULT_OPEN_LARK_BASE_URL,
                onChange: (e: { target: { value: string } }) => setBaseUrl(e.target.value),
              }),
            ),
            h(
              'div',
              null,
              h(
                'label',
                { style: STYLES.label },
                'Agent Token ',
                cfg?.openLark.hasToken
                  ? h('span', { style: STYLES.badge('ok') }, cfg.openLark.tokenHint || '已配置')
                  : null,
              ),
              h('input', {
                style: STYLES.input,
                type: 'password',
                autoComplete: 'new-password',
                'data-field': 'gate-token',
                value: tokenInput,
                placeholder: cfg?.openLark.hasToken ? '已安全保存，留空保持不变' : '请输入 Open Lark Agent Token',
                onChange: (e: { target: { value: string } }) => setTokenInput(e.target.value),
              }),
            ),
          ),
          h(
            'div',
            { style: { ...STYLES.row, marginTop: '10px', justifyContent: 'space-between' } },
            h(
              'div',
              { style: { width: '180px' } },
              h('input', {
                style: STYLES.input,
                'data-field': 'gate-account-index',
                value: accountIndex,
                placeholder: 'Account Index（可选整数）',
                onChange: (e: { target: { value: string } }) => setAccountIndex(e.target.value),
              }),
            ),
            h(
              'button',
              {
                type: 'button',
                style: STYLES.btnPrimary,
                disabled: busy,
                'data-action': 'gate-save-test',
                onClick: () => void handleSaveAndTest(),
              },
              busy ? '检查中…' : '保存并测试连接',
            ),
          ),
        )
      : null,
  );
}

export const management = {
  version: 1 as const,
  placement: 'before-scope-controls' as const,
  Component: OpenLarkPrerequisiteGate,
};

export default function OpenLarkPluginDashboard(props: {
  pluginId: string;
  api: PluginDashboardApi;
}) {
  const { api } = props;
  const React = api.react;
  const h = React.createElement;
  const { useState, useEffect, useCallback, useMemo } = React;

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [envelope, setEnvelope] = useState<SettingsEnvelope | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<ImUserBridgeStatusResponse | null>(null);

  // Form fields (Agent Token is strictly write-only and always initializes blank!)
  const [baseUrl, setBaseUrl] = useState(DEFAULT_OPEN_LARK_BASE_URL);
  const [tokenInput, setTokenInput] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [accountIndex, setAccountIndex] = useState('');
  const [servicePort, setServicePort] = useState(String(DEFAULT_SERVICE_PORT));
  const [showAdvanced, setShowAdvanced] = useState(false);

  const hydrate = useCallback((env: SettingsEnvelope) => {
    setEnvelope(env);
    if (env.bridge !== undefined) {
      setBridgeStatus(env.bridge ?? null);
    }
    const cfg = env.config;
    if (!cfg) return;
    setBaseUrl(cfg.openLark.baseUrl || DEFAULT_OPEN_LARK_BASE_URL);
    setAccountIndex(
      cfg.openLark.accountIndex !== undefined ? String(cfg.openLark.accountIndex) : '',
    );
    setServicePort(String(cfg.service.port || DEFAULT_SERVICE_PORT));
    // Never retain or echo plaintext token
    setTokenInput('');
    setClearToken(false);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [raw, hostSvc] = await Promise.all([
        api.getSettings(),
        typeof api.getServiceStatus === 'function'
          ? api.getServiceStatus().catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const env = (raw && typeof raw === 'object' ? raw : {}) as SettingsEnvelope;
      if (
        hostSvc &&
        typeof hostSvc === 'object' &&
        (hostSvc as { status?: unknown }).status === 'online' &&
        env.service
      ) {
        env.service.online = true;
      }
      hydrate(env);
    } catch (err) {
      setNotice({ kind: 'err', text: `加载 Open Lark 插件配置失败：${String(err)}` });
    } finally {
      setLoading(false);
    }
  }, [api, hydrate]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const baseUrlValidation = useMemo(() => validateBaseUrlInput(baseUrl), [baseUrl]);
  const accountValidation = useMemo(() => validateAccountIndexInput(accountIndex), [accountIndex]);
  const portValidation = useMemo(() => validateServicePortInput(servicePort), [servicePort]);

  const handleSave = useCallback(async () => {
    if (!baseUrlValidation.ok) {
      setNotice({ kind: 'err', text: baseUrlValidation.error || 'Base URL 无效' });
      return;
    }
    if (!accountValidation.ok) {
      setNotice({ kind: 'err', text: accountValidation.error || 'Account Index 无效' });
      return;
    }
    if (!portValidation.ok) {
      setNotice({ kind: 'err', text: portValidation.error || '服务端口无效' });
      return;
    }

    setBusy(true);
    setNotice(null);
    try {
      const patch = buildSaveConfigPatch({
        baseUrl,
        tokenInput,
        clearToken,
        accountIndexInput: accountIndex,
        servicePortInput: servicePort,
      });
      const res = (await api.saveSettings({
        action: 'saveConfig',
        patch,
      })) as { ok?: boolean; error?: string; portRestartRequired?: boolean };

      if (res?.ok === false) {
        setNotice({ kind: 'err', text: res.error || '保存配置失败' });
        return;
      }
      setNotice({
        kind: 'ok',
        text: res?.portRestartRequired
          ? '配置已保存（Token 以 0600 权限安全落盘，已修改端口请重启服务生效）。'
          : '配置已保存（Token 已按 0600 权限落盘且不回显）。',
      });
      await refresh();
    } catch (err) {
      setNotice({ kind: 'err', text: `保存配置失败：${String(err)}` });
    } finally {
      setBusy(false);
    }
  }, [
    api,
    baseUrl,
    tokenInput,
    clearToken,
    accountIndex,
    servicePort,
    baseUrlValidation,
    accountValidation,
    portValidation,
    refresh,
  ]);

  const handleTestConnection = useCallback(async () => {
    if (!baseUrlValidation.ok) {
      setNotice({ kind: 'err', text: baseUrlValidation.error || 'Base URL 无效' });
      return;
    }
    if (!accountValidation.ok) {
      setNotice({ kind: 'err', text: accountValidation.error || 'Account Index 无效' });
      return;
    }

    setTesting(true);
    setNotice(null);
    try {
      const hasUnsaved =
        baseUrl.trim() !== (envelope?.config?.openLark.baseUrl || DEFAULT_OPEN_LARK_BASE_URL) ||
        accountIndex.trim() !==
          (envelope?.config?.openLark.accountIndex !== undefined
            ? String(envelope.config.openLark.accountIndex)
            : '') ||
        Boolean(tokenInput.trim()) ||
        clearToken;

      const res = (await api.saveSettings({
        action: 'testConnection',
        ...(hasUnsaved
          ? {
              patch: buildSaveConfigPatch({
                baseUrl,
                tokenInput,
                clearToken,
                accountIndexInput: accountIndex,
              }),
            }
          : {}),
      })) as { ok?: boolean; error?: string; bridge?: ImUserBridgeStatusResponse };

      if (res?.bridge) {
        setBridgeStatus(res.bridge);
        if (res.bridge.ready && res.bridge.authenticated) {
          setNotice({
            kind: 'ok',
            text: `连接测试成功：当前账号 ${res.bridge.user?.name ?? 'Open Lark User'}${res.bridge.user?.id ? ` (${res.bridge.user.id})` : ''}`,
          });
        } else {
          const detail =
            typeof res.bridge.detail === 'string' && res.bridge.detail
              ? res.bridge.detail
              : res.bridge.reason || '未就绪';
          setNotice({
            kind: 'err',
            text: `连接测试未通过 (${res.bridge.reason ?? 'error'})：${detail}`,
          });
        }
      } else {
        setNotice({
          kind: res?.ok ? 'ok' : 'err',
          text: res?.ok ? '连接测试通过。' : res?.error || '连接测试失败。',
        });
      }
    } catch (err) {
      setNotice({ kind: 'err', text: `连接测试失败：${String(err)}` });
    } finally {
      setTesting(false);
    }
  }, [api, baseUrl, accountIndex, tokenInput, clearToken, envelope, baseUrlValidation, accountValidation]);

  const handleClearTokenNow = useCallback(async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = (await api.saveSettings({ action: 'clearToken' })) as { ok?: boolean; error?: string };
      if (res?.ok === false) {
        setNotice({ kind: 'err', text: res.error || '清除 Token 失败' });
      } else {
        setNotice({ kind: 'ok', text: '已清除本地保存的 Open Lark Agent Token。' });
        await refresh();
      }
    } catch (err) {
      setNotice({ kind: 'err', text: `清除 Token 失败：${String(err)}` });
    } finally {
      setBusy(false);
    }
  }, [api, refresh]);

  const handleClearCache = useCallback(async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = (await api.saveSettings({ action: 'clearCache' })) as { ok?: boolean; error?: string };
      if (res?.ok === false) {
        setNotice({ kind: 'err', text: res.error || '清理缓存失败' });
      } else {
        setNotice({ kind: 'ok', text: '已清理本地 oc_/om_ ID 映射缓存。' });
        await refresh();
      }
    } catch (err) {
      setNotice({ kind: 'err', text: `清理缓存失败：${String(err)}` });
    } finally {
      setBusy(false);
    }
  }, [api, refresh]);

  const handleServiceOp = useCallback(
    async (op: 'start' | 'stop' | 'restart') => {
      const fn =
        op === 'start'
          ? api.startService
          : op === 'stop'
            ? api.stopService
            : api.restartService;
      if (typeof fn !== 'function') return;
      setBusy(true);
      setNotice(null);
      try {
        await fn();
        setNotice({
          kind: 'ok',
          text: `已发送服务${op === 'start' ? '启动' : op === 'stop' ? '停止' : '重启'}指令。`,
        });
        await refresh();
      } catch (err) {
        setNotice({ kind: 'err', text: `服务操作失败：${String(err)}` });
      } finally {
        setBusy(false);
      }
    },
    [api, refresh],
  );

  const cfg = envelope?.config;
  const svc = envelope?.service;
  const cacheStats = envelope?.cacheStats ?? { chats: 0, messages: 0 };
  const summary = describeBridgeStatus(bridgeStatus, cfg);

  return h(
    'div',
    { style: STYLES.page, 'data-page': 'open-lark-plugin-dashboard' },

    // 1. Overview Header + Disclaimer Banner
    h(
      'div',
      { style: STYLES.card, 'data-section': 'overview' },
      h(
        'div',
        { style: STYLES.between },
        h(
          'div',
          null,
          h('h2', { style: { margin: '0 0 4px', fontSize: '19px' } }, 'Open Lark 桥接插件 (IM User Bridge)'),
          h(
            'div',
            { style: { ...STYLES.row, fontSize: '12.5px' } },
            h(
              'span',
              { style: STYLES.badge(svc?.online ? 'ok' : 'muted') },
              svc?.online ? `服务运行中 (127.0.0.1:${svc.port})` : '服务未启动',
            ),
            h(
              'span',
              { style: STYLES.badge(bridgeStatus?.ready ? 'ok' : bridgeStatus?.reason === 'not_configured' ? 'warn' : 'muted') },
              bridgeStatus?.ready ? '桥接就绪' : bridgeStatus?.reason ?? '待检测',
            ),
            svc?.portRestartRequired
              ? h('span', { style: STYLES.badge('warn') }, '端口变更待重启')
              : null,
          ),
        ),
        h(
          'div',
          { style: STYLES.row },
          h(
            'button',
            { type: 'button', style: STYLES.btn, disabled: busy || loading, onClick: () => void refresh() },
            '刷新',
          ),
          h(
            'button',
            {
              type: 'button',
              style: STYLES.btnPrimary,
              disabled: busy || testing,
              'data-action': 'test-connection',
              onClick: () => void handleTestConnection(),
            },
            testing ? '测试中…' : '测试连接',
          ),
          api.startService && !svc?.online
            ? h(
                'button',
                { type: 'button', style: STYLES.btn, disabled: busy, onClick: () => void handleServiceOp('start') },
                '启动服务',
              )
            : null,
          api.restartService && svc?.online
            ? h(
                'button',
                { type: 'button', style: STYLES.btn, disabled: busy, onClick: () => void handleServiceOp('restart') },
                '重启',
              )
            : null,
          api.stopService && svc?.online
            ? h(
                'button',
                { type: 'button', style: STYLES.btn, disabled: busy, onClick: () => void handleServiceOp('stop') },
                '停止',
              )
            : null,
        ),
      ),

      // Explicit self-hosted Open Lark requirement banner
      h(
        'div',
        { style: { ...STYLES.banner('info'), marginTop: '12px' }, 'data-section': 'self-hosted-notice' },
        h(
          'div',
          { style: { fontSize: '12.5px' } },
          h('strong', null, '使用前提：'),
          `${PREREQUISITE_NOT_READY_NOTICE}。请在您的本机或内网启动 Open Lark /agent/v1 服务后再配置下方连接参数。`,
        ),
      ),

      // Connection & account status banner
      h(
        'div',
        { style: { ...STYLES.banner(summary.tone), marginTop: '10px' }, 'data-section': 'bridge-status' },
        h(
          'div',
          { style: { flex: '1 1 280px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 600 } }, summary.title),
          h('div', { style: { fontSize: '12px', opacity: 0.84, marginTop: '3px' } }, summary.subtitle),
        ),
        h('span', { style: STYLES.badge(bridgeStatus?.ready ? 'ok' : 'muted') }, summary.capabilitiesText),
      ),

      // 3 crisp KPI tiles
      h(
        'div',
        { style: STYLES.kpiGrid },
        h(
          'div',
          { style: STYLES.kpiTile },
          h('div', { style: STYLES.kpiLabel }, '当前登录账号'),
          h(
            'div',
            { style: STYLES.kpiValue },
            bridgeStatus?.user?.name
              ? `${bridgeStatus.user.name}${bridgeStatus.user.id ? ` (${bridgeStatus.user.id})` : ''}`
              : '未登录 / 未连接',
          ),
        ),
        h(
          'div',
          { style: STYLES.kpiTile },
          h('div', { style: STYLES.kpiLabel }, 'Agent Token 状态'),
          h(
            'div',
            { style: STYLES.kpiValue },
            cfg?.openLark.hasToken ? cfg.openLark.tokenHint || '已配置（不回显）' : '未配置',
          ),
        ),
        h(
          'div',
          { style: STYLES.kpiTile },
          h('div', { style: STYLES.kpiLabel }, '本地 ID 映射缓存'),
          h(
            'div',
            { style: STYLES.kpiValue },
            `${cacheStats.chats} 个会话 · ${cacheStats.messages} 条消息`,
          ),
        ),
      ),
    ),

    // Feedback notice
    notice
      ? h(
          'div',
          {
            style: {
              ...STYLES.card,
              borderColor:
                notice.kind === 'ok' ? 'rgba(22,163,74,0.45)' : 'rgba(220,38,38,0.45)',
              background:
                notice.kind === 'ok' ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.08)',
              padding: '10px 14px',
              fontSize: '13px',
            },
            'data-notice': notice.kind,
          },
          notice.text,
        )
      : null,

    // 2. Open Lark Connection Settings Form
    h(
      'div',
      { style: STYLES.card, 'data-section': 'config-form' },
      h(
        'div',
        { style: { ...STYLES.between, marginBottom: '12px' } },
        h('h3', { style: { margin: 0, fontSize: '15px' } }, 'Open Lark 连接配置'),
        h('span', { style: { fontSize: '12px', opacity: 0.72 } }, 'Token 严格 0600 落盘 · 保存后永不回显明文'),
      ),

      h(
        'div',
        { style: STYLES.grid2 },
        // Base URL
        h(
          'div',
          null,
          h('label', { style: STYLES.label }, 'Open Lark Base URL（必填）'),
          h('input', {
            style: {
              ...STYLES.input,
              ...(!baseUrlValidation.ok ? { borderColor: 'rgba(220,38,38,0.7)' } : {}),
            },
            'data-field': 'base-url',
            value: baseUrl,
            placeholder: DEFAULT_OPEN_LARK_BASE_URL,
            onChange: (e: { target: { value: string } }) => setBaseUrl(e.target.value),
          }),
          !baseUrlValidation.ok
            ? h('div', { style: { fontSize: '12px', color: '#ef4444', marginTop: '4px' } }, baseUrlValidation.error)
            : h('div', { style: STYLES.hint }, '需用户自行运行 Open Lark /agent/v1 实例（默认 http://127.0.0.1:8081）'),
        ),

        // Account Index
        h(
          'div',
          null,
          h('label', { style: STYLES.label }, 'Account Index（可选整数）'),
          h('input', {
            style: {
              ...STYLES.input,
              ...(!accountValidation.ok ? { borderColor: 'rgba(220,38,38,0.7)' } : {}),
            },
            'data-field': 'account-index',
            value: accountIndex,
            placeholder: '留空使用默认账号，多账号时填 0、1、2…',
            onChange: (e: { target: { value: string } }) => setAccountIndex(e.target.value),
          }),
          !accountValidation.ok
            ? h('div', { style: { fontSize: '12px', color: '#ef4444', marginTop: '4px' } }, accountValidation.error)
            : h('div', { style: STYLES.hint }, '填写后将在请求中携带 X-Open-Lark-Account 请求头'),
        ),
      ),

      // Agent Token (write-only password input)
      h(
        'div',
        { style: { marginTop: '12px' } },
        h(
          'label',
          { style: STYLES.label },
          'Agent Token（只写不回显） ',
          cfg?.openLark.hasToken
            ? h('span', { style: STYLES.badge('ok'), 'data-badge': 'token-status' }, cfg.openLark.tokenHint || '已配置')
            : h('span', { style: STYLES.badge('warn'), 'data-badge': 'token-status' }, '未配置'),
        ),
        h('input', {
          style: STYLES.input,
          type: 'password',
          autoComplete: 'new-password',
          'data-field': 'agent-token',
          value: tokenInput,
          placeholder: cfg?.openLark.hasToken
            ? '已安全保存，留空保持不变；输入新值可覆盖'
            : '请输入您的 Open Lark Agent Token',
          onChange: (e: { target: { value: string } }) => {
            setTokenInput(e.target.value);
            if (e.target.value) setClearToken(false);
          },
        }),
        h(
          'div',
          { style: { ...STYLES.between, marginTop: '6px' } },
          h(
            'div',
            { style: STYLES.hint },
            'Token 仅保存在插件私有数据目录 private/agent.token（0600 权限），服务端与前端均不回显明文。',
          ),
          cfg?.openLark.hasToken
            ? h(
                'div',
                { style: STYLES.row },
                h(
                  'label',
                  { style: { fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                  h('input', {
                    type: 'checkbox',
                    'data-field': 'clear-token',
                    checked: clearToken,
                    onChange: (e: { target: { checked: boolean } }) => setClearToken(e.target.checked),
                  }),
                  '保存时清除 Token',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: STYLES.btnDanger,
                    disabled: busy,
                    'data-action': 'clear-token-now',
                    onClick: () => void handleClearTokenNow(),
                  },
                  '立即清除 Token',
                ),
              )
            : null,
        ),
      ),

      // Save & Test Actions
      h(
        'div',
        { style: { ...STYLES.row, marginTop: '16px' } },
        h(
          'button',
          {
            type: 'button',
            style: STYLES.btnPrimary,
            disabled: busy || testing,
            'data-action': 'save-config',
            onClick: () => void handleSave(),
          },
          busy ? '保存中…' : '保存配置',
        ),
        h(
          'button',
          {
            type: 'button',
            style: STYLES.btn,
            disabled: busy || testing,
            'data-action': 'test-connection-form',
            onClick: () => void handleTestConnection(),
          },
          testing ? '测试中…' : '测试连接',
        ),
      ),
    ),

    // 3. Collapsible Advanced Settings (Local Service Port + Cache Controls)
    h(
      'div',
      { style: STYLES.card, 'data-section': 'advanced' },
      h(
        'button',
        {
          type: 'button',
          style: STYLES.collapseBtn,
          'aria-expanded': showAdvanced,
          'data-toggle': 'advanced',
          onClick: () => setShowAdvanced(v => !v),
        },
        h('span', null, `${showAdvanced ? '▾' : '▸'} 高级设置（本地监听端口与缓存管理）`),
        h(
          'span',
          { style: { fontSize: '12px', fontWeight: 400, opacity: 0.72 } },
          `127.0.0.1:${servicePort || DEFAULT_SERVICE_PORT} · 缓存 ${cacheStats.chats} 会话 / ${cacheStats.messages} 消息`,
        ),
      ),
      showAdvanced
        ? h(
            'div',
            { style: STYLES.subCard, 'data-panel': 'advanced' },
            h(
              'div',
              { style: STYLES.grid2 },
              h(
                'div',
                null,
                h('label', { style: STYLES.label }, '插件本地桥接服务端口（仅监听 127.0.0.1）'),
                h('input', {
                  style: {
                    ...STYLES.input,
                    ...(!portValidation.ok ? { borderColor: 'rgba(220,38,38,0.7)' } : {}),
                  },
                  type: 'number',
                  'data-field': 'service-port',
                  value: servicePort,
                  placeholder: String(DEFAULT_SERVICE_PORT),
                  onChange: (e: { target: { value: string } }) => setServicePort(e.target.value),
                }),
                !portValidation.ok
                  ? h('div', { style: { fontSize: '12px', color: '#ef4444', marginTop: '4px' } }, portValidation.error)
                  : h('div', { style: STYLES.hint }, `默认 ${DEFAULT_SERVICE_PORT}，修改保存后需重启插件服务`),
              ),
              h(
                'div',
                null,
                h('label', { style: STYLES.label }, 'ID 映射缓存（oc_ → feedId / om_ → messageId）'),
                h(
                  'div',
                  { style: { ...STYLES.row, marginTop: '6px' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      style: STYLES.btn,
                      disabled: busy,
                      'data-action': 'clear-cache',
                      onClick: () => void handleClearCache(),
                    },
                    '清理映射缓存',
                  ),
                ),
                h('div', { style: STYLES.hint }, '若切换 Open Lark 账号或映射失效，可手动清理后自动重建'),
              ),
            ),
          )
        : null,
    ),
  );
}
