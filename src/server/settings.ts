import { dirname } from 'node:path';
import type {
  ImUserBridgeStatusResponse,
  PluginConfig,
  PluginConfigPatch,
  RedactedPluginConfig,
} from '../types.ts';
import {
  applyConfigPatch,
  baseUrlOriginChanged,
  createDefaultConfig,
  normalizeAndValidateConfig,
  redactConfig,
  registerSettingsSecrets,
} from '../config/schema.ts';
import {
  readAgentTokenIfExists,
  readControlTokenIfExists,
  resolvePluginHome,
  writeAgentToken,
} from '../config/store.ts';
import {
  PersistentIdCache,
  RuntimeStateStore,
  createEmptyServiceState,
  makeCacheNamespaceKey,
} from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { loopbackHttpRequest } from '../openlark/client.ts';
import { readSecureFileIfExists } from '../security/fs.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export interface PluginConfigApi {
  path: string;
  get<T = unknown>(key?: string): T | undefined;
  set(key: string, value: unknown): void;
  replace(value: Record<string, unknown>): void;
}

export interface SettingsApi {
  config: PluginConfigApi;
}

type LocalServiceCallOutcome =
  | { kind: 'ok'; port: number; status: number; json: unknown }
  | { kind: 'http_error'; port: number; status: number; json: unknown }
  | { kind: 'timeout'; port: number; error: string }
  | { kind: 'unreachable' };

async function loadExistingConfigStrict(api: SettingsApi): Promise<PluginConfig> {
  let onDiskBuf: Buffer | null = null;
  if (api.config.path) {
    onDiskBuf = await readSecureFileIfExists(api.config.path, {
      maxBytes: 256 * 1024,
      rejectHardlinks: false,
    });
  }

  const rawFromApi = api.config.get();
  if (rawFromApi !== undefined) {
    if (!rawFromApi || typeof rawFromApi !== 'object' || Array.isArray(rawFromApi)) {
      throw new Error('Existing configuration must be a JSON object');
    }
    if (Object.keys(rawFromApi as Record<string, unknown>).length > 0) {
      return normalizeAndValidateConfig(rawFromApi);
    }
  }

  if (onDiskBuf !== null) {
    const trimmed = onDiskBuf.toString('utf8').trim();
    if (!trimmed) {
      throw new Error(`Existing config file at ${api.config.path} is empty/corrupt`);
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Existing config file at ${api.config.path} must be a JSON object`);
    }
    return normalizeAndValidateConfig(parsed);
  }

  return createDefaultConfig();
}

function resolveCandidatePorts(boundPort: number | undefined, configPort: number): number[] {
  const envPort = Number(process.env.BOTMUX_OPEN_LARK_PORT ?? '');
  const out: number[] = [];
  for (const p of [boundPort, configPort, envPort]) {
    if (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535 && !out.includes(p)) {
      out.push(p);
    }
  }
  return out;
}

async function callLocalService(opts: {
  pluginHome: string;
  ports: number[];
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  timeoutMs: number;
}): Promise<LocalServiceCallOutcome> {
  const token = await readControlTokenIfExists(opts.pluginHome);
  if (!token) return { kind: 'unreachable' };

  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  for (const port of opts.ports) {
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      'X-Botmux-Open-Lark-Token': token,
      ...(opts.method === 'POST'
        ? {
            'Content-Type': 'application/json',
            'X-Botmux-Plugin-Control': '1',
          }
        : {}),
    };
    try {
      const res = await loopbackHttpRequest({
        host: '127.0.0.1',
        port,
        method: opts.method,
        path: opts.path,
        headers,
        body: bodyStr,
        timeoutMs: opts.timeoutMs,
      });
      let json: unknown = null;
      try {
        json = res.body.length > 0 ? JSON.parse(res.body.toString('utf8')) : null;
      } catch {
        json = null;
      }
      if (res.status >= 200 && res.status < 300) {
        return { kind: 'ok', port, status: res.status, json };
      }
      return { kind: 'http_error', port, status: res.status, json };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        code === 'ECONNREFUSED' ||
        code === 'EHOSTUNREACH' ||
        (opts.method === 'GET' && code === 'ECONNRESET')
      ) {
        continue;
      }
      return {
        kind: 'timeout',
        port,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { kind: 'unreachable' };
}

/**
 * Named export required by Botmux Dashboard `GET /api/plugins/open-lark/settings`.
 * NEVER returns plaintext Agent Token — only redacted config with `hasToken` & masked `tokenHint`.
 */
export async function getSettings(api: SettingsApi): Promise<{
  ok: boolean;
  error?: string;
  configCorrupt?: boolean;
  config: RedactedPluginConfig;
  service: {
    online: boolean;
    port: number;
    configuredPort: number;
    portRestartRequired: boolean;
    uptimeSec?: number;
  };
  bridge: ImUserBridgeStatusResponse | null;
  cacheStats: { chats: number; messages: number };
}> {
  const pluginHome = api?.config?.path ? dirname(api.config.path) : resolvePluginHome();
  const registry = new SecretRegistry();

  let config: PluginConfig;
  let configError: string | undefined;
  try {
    config = await loadExistingConfigStrict(api);
  } catch (err) {
    configError = formatSafeError(err, registry);
    config = createDefaultConfig();
  }

  const token = await readAgentTokenIfExists(pluginHome).catch(() => null);
  registerSettingsSecrets(token, registry);

  const stateStore = new RuntimeStateStore(pluginHome);
  const idCache = new PersistentIdCache(pluginHome);
  const nsKey = makeCacheNamespaceKey(config.openLark.baseUrl, config.openLark.accountIndex);

  const [state, cacheStats] = await Promise.all([
    stateStore.load().catch(() => createEmptyServiceState()),
    idCache.getStats(nsKey).catch(() => ({ chats: 0, messages: 0 })),
  ]);

  const live = await callLocalService({
    pluginHome,
    ports: resolveCandidatePorts(state.service.boundPort, config.service.port),
    method: 'GET',
    path: '/api/status',
    timeoutMs: 2_500,
  });

  const liveJson =
    live.kind === 'ok' && live.json && typeof live.json === 'object'
      ? (live.json as Record<string, unknown>)
      : null;

  let bridgeStatus: ImUserBridgeStatusResponse | null =
    liveJson?.bridge && typeof liveJson.bridge === 'object'
      ? (liveJson.bridge as ImUserBridgeStatusResponse)
      : null;

  // When service is offline (e.g. during initial prerequisite check before enable), run a fast in-process probe
  if (!bridgeStatus && !configError) {
    const engine = new ImUserBridgeEngine({
      settings: { config, token },
      idCache,
      registry,
      statusTimeoutMs: 2_500,
    });
    bridgeStatus = await engine.getStatus({ bypassCache: true }).catch(() => null);
  }

  const effectivePort =
    typeof liveJson?.port === 'number'
      ? liveJson.port
      : live.kind === 'ok'
        ? live.port
        : config.service.port;

  return {
    ok: !configError,
    ...(configError ? { error: configError, configCorrupt: true } : {}),
    config: redactConfig(config, token),
    service: {
      online: Boolean(liveJson),
      port: effectivePort,
      configuredPort: config.service.port,
      portRestartRequired: Boolean(
        liveJson?.portRestartRequired ?? (Boolean(liveJson) && effectivePort !== config.service.port),
      ),
      ...(typeof liveJson?.uptimeSec === 'number' ? { uptimeSec: liveJson.uptimeSec } : {}),
    },
    bridge: bridgeStatus,
    cacheStats:
      liveJson?.cacheStats && typeof liveJson.cacheStats === 'object'
        ? (liveJson.cacheStats as { chats: number; messages: number })
        : cacheStats,
  };
}

/**
 * Named export required by Botmux Dashboard `PUT /api/plugins/open-lark/settings`.
 * - Persists non-secret config via `api.config.replace` and Agent Token strictly to `private/agent.token` (mode 0600)
 * - Never echoes plaintext token in responses or error strings
 * - Guards against sending stored token to an unsaved changed origin during `testConnection`
 */
export async function saveSettings(
  api: SettingsApi,
  value: unknown,
): Promise<Record<string, unknown>> {
  const pluginHome = api?.config?.path ? dirname(api.config.path) : resolvePluginHome();
  const registry = new SecretRegistry();

  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'Invalid settings payload: expected JSON object' };
    }

    const payload = value as Record<string, unknown>;
    const action = typeof payload.action === 'string' ? payload.action : 'saveConfig';

    const currentConfig = await loadExistingConfigStrict(api);
    const currentToken = await readAgentTokenIfExists(pluginHome);
    registerSettingsSecrets(currentToken, registry);

    const stateStore = new RuntimeStateStore(pluginHome);
    const idCache = new PersistentIdCache(pluginHome);
    const state = await stateStore.load().catch(() => createEmptyServiceState());
    const candidatePorts = resolveCandidatePorts(state.service.boundPort, currentConfig.service.port);

    if (action === 'clearCache') {
      await idCache.clear();
      await callLocalService({
        pluginHome,
        ports: candidatePorts,
        method: 'POST',
        path: '/api/clear-cache',
        body: {},
        timeoutMs: 1_500,
      });
      return { ok: true };
    }

    if (action === 'clearToken') {
      await writeAgentToken(pluginHome, null);
      const reloadRes = await callLocalService({
        pluginHome,
        ports: candidatePorts,
        method: 'POST',
        path: '/api/reload',
        body: {},
        timeoutMs: 1_500,
      });
      return {
        ok: true,
        reloaded: reloadRes.kind === 'ok',
        config: redactConfig(currentConfig, null),
      };
    }

    if (action === 'testConnection') {
      let incomingPatch: PluginConfigPatch | undefined;
      if (Object.hasOwn(payload, 'patch') && payload.patch !== undefined) {
        if (!payload.patch || typeof payload.patch !== 'object' || Array.isArray(payload.patch)) {
          return { ok: false, error: 'Invalid settings patch: expected JSON object' };
        }
        incomingPatch = payload.patch as PluginConfigPatch;
      }

      // Prevent leaking the saved Agent Token to an unsaved different origin
      if (
        incomingPatch &&
        baseUrlOriginChanged(currentConfig.openLark.baseUrl, incomingPatch.openLark?.baseUrl)
      ) {
        const suppliedToken = Boolean(incomingPatch.openLark?.token?.trim());
        if (!suppliedToken && currentToken) {
          return {
            ok: false,
            error:
              '修改 Open Lark Base URL 的站点来源后，请同时输入新实例对应的 Agent Token 再测试连接。',
          };
        }
      }

      const effective = incomingPatch
        ? applyConfigPatch(currentConfig, currentToken, incomingPatch)
        : { config: currentConfig, token: currentToken, tokenChanged: false };
      registerSettingsSecrets(effective.token, registry);

      if (!incomingPatch) {
        const viaService = await callLocalService({
          pluginHome,
          ports: candidatePorts,
          method: 'POST',
          path: '/api/test-connection',
          body: {},
          timeoutMs: 6_000,
        });
        if (viaService.kind === 'ok' && viaService.json && typeof viaService.json === 'object') {
          return viaService.json as Record<string, unknown>;
        }
      }

      const engine = new ImUserBridgeEngine({
        settings: { config: effective.config, token: effective.token },
        idCache,
        registry,
        statusTimeoutMs: 4_500,
      });
      const bridge = await engine.getStatus({ bypassCache: true });
      return {
        ok: bridge.ready,
        bridge,
      };
    }

    // Default: saveConfig
    let patch: PluginConfigPatch;
    if (Object.hasOwn(payload, 'patch') && payload.patch !== undefined) {
      if (!payload.patch || typeof payload.patch !== 'object' || Array.isArray(payload.patch)) {
        return { ok: false, error: 'Invalid settings patch: expected JSON object' };
      }
      patch = payload.patch as PluginConfigPatch;
    } else {
      patch = payload as PluginConfigPatch;
    }

    const applied = applyConfigPatch(currentConfig, currentToken, patch);
    registerSettingsSecrets(applied.token, registry);

    // Non-secret config goes to config.json (0600 via Botmux config API)
    api.config.replace(applied.config as unknown as Record<string, unknown>);
    // Sensitive Agent Token strictly goes to private/agent.token (0600 atomic write)
    if (applied.tokenChanged) {
      await writeAgentToken(pluginHome, applied.token);
    }

    const reloadRes = await callLocalService({
      pluginHome,
      ports: candidatePorts,
      method: 'POST',
      path: '/api/reload',
      body: {},
      timeoutMs: 1_500,
    });

    const effectiveBoundPort = reloadRes.kind === 'ok' ? reloadRes.port : state.service.boundPort;
    return {
      ok: true,
      reloaded: reloadRes.kind === 'ok',
      portRestartRequired: Boolean(
        effectiveBoundPort && effectiveBoundPort !== applied.config.service.port,
      ),
      config: redactConfig(applied.config, applied.token),
    };
  } catch (err) {
    return {
      ok: false,
      error: formatSafeError(err, registry),
    };
  }
}
