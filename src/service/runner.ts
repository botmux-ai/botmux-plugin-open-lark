import http from 'node:http';
import { createHash } from 'node:crypto';
import { watch as fsWatch, realpathSync, type FSWatcher } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ImUserBridgeInboundPollRequest,
  ImUserBridgeMembersRequest,
  ImUserBridgeReactRequest,
  ImUserBridgeSendRequest,
  LoadedPluginSettings,
} from '../types.ts';
import {
  DEFAULT_SERVICE_PORT,
  IM_USER_BRIDGE_ENDPOINTS,
  IM_USER_BRIDGE_EXTENSION_ENDPOINTS,
  IM_USER_BRIDGE_TOKEN_ENV,
  PLUGIN_ID,
} from '../types.ts';
import {
  ensureControlToken,
  getAgentTokenPath,
  getConfigPath,
  getPrivateDir,
  loadPluginSettings,
  resolvePluginHome,
} from '../config/store.ts';
import { redactConfig, registerSettingsSecrets } from '../config/schema.ts';
import { PersistentIdCache, RuntimeStateStore, makeCacheNamespaceKey } from '../state/cache.ts';
import { BridgeProtocolError, ImUserBridgeEngine } from '../bridge/engine.ts';
import {
  MAX_BRIDGE_BODY_BYTES,
  MAX_BRIDGE_MEMBERS_BODY_BYTES,
  MAX_BRIDGE_SEND_BODY_BYTES,
  MAX_CONTROL_BODY_BYTES,
  RequestBodyError,
  authorizeImUserBridgeRequest,
  authorizeLocalControlRequest,
  isAllowedLoopbackHost,
  isLoopbackRemoteAddress,
  readRawBodyBounded,
} from '../security/auth.ts';
import { readSecureFileIfExists } from '../security/fs.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';

export interface ReloadOutcome {
  ok: boolean;
  portRestartRequired?: boolean;
  error?: string;
}

export interface RunningOpenLarkService {
  port: number;
  controlToken: string;
  registry: SecretRegistry;
  engine: ImUserBridgeEngine;
  idCache: PersistentIdCache;
  server: http.Server;
  reload(): Promise<ReloadOutcome>;
  close(): Promise<void>;
}

export interface StartServiceOptions {
  pluginHome?: string;
  port?: number;
  registry?: SecretRegistry;
  imUserBridgeToken?: string;
  statusTimeoutMs?: number;
  statusCacheTtlMs?: number;
  emojiCacheTtlMs?: number;
  inboundEnrichBudgetMs?: number;
  configPollIntervalMs?: number;
  warn?: (message: string) => void;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendEmojiMedia(
  res: http.ServerResponse,
  media: { bytes: Buffer; contentType: string },
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    'Content-Type': media.contentType,
    'Content-Length': String(media.bytes.length),
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(media.bytes);
}

async function computeSettingsFingerprint(pluginHome: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of [getConfigPath(pluginHome), getAgentTokenPath(pluginHome)]) {
    try {
      const buf = await readSecureFileIfExists(file, {
        maxBytes: 256 * 1024,
        rejectHardlinks: false,
      });
      hash.update(buf ? buf : 'missing');
    } catch {
      hash.update('unreadable');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function parseJsonBody(raw: Buffer): Record<string, unknown> {
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BridgeProtocolError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeProtocolError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export async function startOpenLarkService(
  opts: StartServiceOptions = {},
): Promise<RunningOpenLarkService> {
  const pluginHome = resolvePluginHome({ pluginHome: opts.pluginHome });
  const registry = opts.registry ?? new SecretRegistry();
  const stateStore = new RuntimeStateStore(pluginHome);
  const idCache = new PersistentIdCache(pluginHome);
  const controlToken = await ensureControlToken(pluginHome);
  registry.register(controlToken);

  let settings: LoadedPluginSettings = await loadPluginSettings(pluginHome);
  registerSettingsSecrets(settings.token, registry);

  const envPort = Number(process.env.PORT ?? process.env.BOTMUX_OPEN_LARK_PORT ?? '');
  const desiredPort =
    opts.port !== undefined
      ? opts.port
      : Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535
        ? envPort
        : settings.config.service.port || DEFAULT_SERVICE_PORT;

  // Host-injected shared secret strictly isolated to /botmux/im-user-bridge/*
  const imUserBridgeToken =
    (opts.imUserBridgeToken !== undefined
      ? opts.imUserBridgeToken
      : process.env[IM_USER_BRIDGE_TOKEN_ENV]
    )?.trim() || undefined;
  if (imUserBridgeToken) registry.register(imUserBridgeToken);

  const hostBearerTokens = [
    process.env.BOTMUX_PLUGIN_SERVICE_TOKEN,
    process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    process.env.BOTMUX_SERVICE_AUTH,
  ].filter((t): t is string => Boolean(t && t.trim()));
  for (const t of hostBearerTokens) registry.register(t);

  const engine = new ImUserBridgeEngine({
    settings,
    idCache,
    registry,
    statusTimeoutMs: opts.statusTimeoutMs,
    statusCacheTtlMs: opts.statusCacheTtlMs,
    emojiCacheTtlMs: opts.emojiCacheTtlMs,
    inboundEnrichBudgetMs: opts.inboundEnrichBudgetMs,
    warn: opts.warn,
  });

  const startedAtMs = Date.now();
  let boundPort = desiredPort;
  let inFlightRequests = 0;
  const maxInFlightRequests = 32;

  let lastFingerprint = await computeSettingsFingerprint(pluginHome);
  let reloadPromise: Promise<ReloadOutcome> | null = null;

  const reload = async (): Promise<ReloadOutcome> => {
    if (reloadPromise) return reloadPromise;
    reloadPromise = (async (): Promise<ReloadOutcome> => {
      try {
        const nextFingerprint = await computeSettingsFingerprint(pluginHome);
        const nextSettings = await loadPluginSettings(pluginHome);
        registerSettingsSecrets(nextSettings.token, registry);
        engine.updateSettings(nextSettings);
        settings = nextSettings;
        lastFingerprint = nextFingerprint;
        return {
          ok: true,
          portRestartRequired: settings.config.service.port !== boundPort,
        };
      } catch (err) {
        return {
          ok: false,
          error: formatSafeError(err, registry),
        };
      } finally {
        reloadPromise = null;
      }
    })();
    return reloadPromise;
  };

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
    } catch {
      sendJson(res, 400, { ok: false, code: 'invalid_url', message: 'Invalid request URL' });
      return;
    }
    const pathname = parsedUrl.pathname;

    // 1. Minimal unauthenticated health route (still enforces loopback + Host + no Origin)
    if (method === 'GET' && (pathname === '/' || pathname === '/health')) {
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Loopback access only' });
        return;
      }
      if (req.headers.origin) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Origin header forbidden' });
        return;
      }
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, code: 'invalid_host', message: 'Invalid Host header' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        pluginId: PLUGIN_ID,
        configured: Boolean(settings.token),
        port: boundPort,
        configuredPort: settings.config.service.port,
        portRestartRequired: settings.config.service.port !== boundPort,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    // 2. Host-authenticated imUserBridge v1 protocol routes (/botmux/im-user-bridge/*)
    if (pathname.startsWith('/botmux/im-user-bridge/')) {
      const auth = authorizeImUserBridgeRequest({
        req,
        boundPort,
        expectedToken: imUserBridgeToken,
        expectedPluginId: PLUGIN_ID,
      });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, code: auth.code, message: auth.message });
        return;
      }

      if (pathname === IM_USER_BRIDGE_ENDPOINTS.status) {
        if (method !== 'GET' && method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET or POST' });
          return;
        }
        let requestedPlatform = parsedUrl.searchParams.get('platform')?.trim();
        if (method === 'POST') {
          const raw = await readRawBodyBounded(req, {
            maxBytes: MAX_BRIDGE_BODY_BYTES,
            timeoutMs: 10_000,
          });
          const body = parseJsonBody(raw);
          if (body.platform !== undefined && typeof body.platform !== 'string') {
            throw new BridgeProtocolError(400, 'unsupported_platform', 'platform must be "lark".');
          }
          requestedPlatform = typeof body.platform === 'string'
            ? body.platform.trim()
            : requestedPlatform;
        }
        if (requestedPlatform && requestedPlatform !== 'lark') {
          sendJson(res, 400, {
            ok: false,
            code: 'unsupported_platform',
            message: `Unsupported platform "${requestedPlatform}"; only "lark" is supported.`,
          });
          return;
        }
        const bypassCache =
          parsedUrl.searchParams.get('fresh') === '1' ||
          parsedUrl.searchParams.get('bypassCache') === '1';
        const status = await engine.getStatus({ bypassCache });
        sendJson(res, 200, status);
        return;
      }

      if (pathname === IM_USER_BRIDGE_EXTENSION_ENDPOINTS.members) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' });
          return;
        }
        const raw = await readRawBodyBounded(req, {
          maxBytes: MAX_BRIDGE_MEMBERS_BODY_BYTES,
          timeoutMs: 10_000,
        });
        const body = parseJsonBody(raw) as unknown as ImUserBridgeMembersRequest;
        const result = await engine.getMembers(body);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === IM_USER_BRIDGE_EXTENSION_ENDPOINTS.emojis) {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET' });
          return;
        }
        sendJson(res, 200, await engine.getEmojis());
        return;
      }

      if (pathname === IM_USER_BRIDGE_EXTENSION_ENDPOINTS.media) {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET' });
          return;
        }
        const keys = parsedUrl.searchParams.getAll('key');
        if (keys.length !== 1) {
          throw new BridgeProtocolError(400, 'invalid_media_key', 'Exactly one emoji media key is required.');
        }
        sendEmojiMedia(res, await engine.getEmojiMedia(keys[0]!));
        return;
      }

      if (pathname === IM_USER_BRIDGE_ENDPOINTS.inboundPoll) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' });
          return;
        }
        const raw = await readRawBodyBounded(req, {
          maxBytes: MAX_BRIDGE_BODY_BYTES,
          timeoutMs: 10_000,
        });
        const body = parseJsonBody(raw) as unknown as ImUserBridgeInboundPollRequest;
        const result = await engine.pollInbound(body);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === IM_USER_BRIDGE_ENDPOINTS.send) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' });
          return;
        }
        const raw = await readRawBodyBounded(req, {
          maxBytes: MAX_BRIDGE_SEND_BODY_BYTES,
          timeoutMs: 30_000,
        });
        const body = parseJsonBody(raw) as unknown as ImUserBridgeSendRequest;
        const result = await engine.send(body);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === IM_USER_BRIDGE_ENDPOINTS.react) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' });
          return;
        }
        const raw = await readRawBodyBounded(req, {
          maxBytes: MAX_BRIDGE_BODY_BYTES,
          timeoutMs: 10_000,
        });
        const body = parseJsonBody(raw) as unknown as ImUserBridgeReactRequest;
        const result = await engine.react(body);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, code: 'not_found', message: 'Unknown bridge endpoint' });
      return;
    }

    // 3. Authenticated local plugin control routes (/api/*) for Dashboard/CLI IPC
    if (pathname.startsWith('/api/')) {
      const auth = authorizeLocalControlRequest({
        req,
        boundPort,
        controlToken,
        hostBearerTokens,
      });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.code, message: auth.message });
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const nsKey = makeCacheNamespaceKey(
          settings.config.openLark.baseUrl,
          settings.config.openLark.accountIndex,
        );
        const [bridgeStatus, cacheStats] = await Promise.all([
          engine.getStatus({
            bypassCache: parsedUrl.searchParams.get('fresh') === '1',
          }),
          idCache.getStats(nsKey),
        ]);
        sendJson(res, 200, {
          ok: true,
          pluginId: PLUGIN_ID,
          port: boundPort,
          configuredPort: settings.config.service.port,
          portRestartRequired: settings.config.service.port !== boundPort,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          config: redactConfig(settings.config, settings.token),
          bridge: bridgeStatus,
          cacheStats,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/test-connection') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        const bridgeStatus = await engine.getStatus({ bypassCache: true });
        sendJson(res, 200, {
          ok: bridgeStatus.ready,
          bridge: bridgeStatus,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/reload') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        const reloadRes = await reload();
        sendJson(res, reloadRes.ok ? 200 : 500, reloadRes);
        return;
      }

      if (method === 'POST' && pathname === '/api/clear-cache') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        await idCache.clear();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    sendJson(res, 404, { ok: false, code: 'not_found', message: 'Not found' });
  };

  const server = http.createServer(async (req, res) => {
    if (inFlightRequests >= maxInFlightRequests) {
      sendJson(res, 503, { ok: false, code: 'server_busy', message: 'Too many concurrent requests' });
      return;
    }
    inFlightRequests++;
    try {
      await handleRequest(req, res);
    } catch (err) {
      if (err instanceof BridgeProtocolError) {
        sendJson(res, err.status, err.toResponse());
      } else if (err instanceof RequestBodyError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.status === 413 ? 'payload_too_large' : err.status === 408 ? 'request_timeout' : 'bad_request',
          message: err.message,
        });
      } else {
        sendJson(res, 500, {
          ok: false,
          code: 'internal_error',
          message: formatSafeError(err, registry),
        });
      }
    } finally {
      inFlightRequests--;
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 64;

  // Strictly bind ONLY to 127.0.0.1 loopback!
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(desiredPort, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolvePromise();
    });
  });

  await stateStore.update(s => {
    s.service.boundPort = boundPort;
    s.service.pid = process.pid;
    s.service.startedAt = new Date(startedAtMs).toISOString();
    s.service.lastHeartbeatAt = new Date().toISOString();
  });

  const checkReload = async () => {
    try {
      const nextFp = await computeSettingsFingerprint(pluginHome);
      if (nextFp !== lastFingerprint) {
        await reload();
      }
    } catch {
      // Never crash daemon on background poll
    }
  };

  const watchers: FSWatcher[] = [];
  for (const watchDir of [pluginHome, getPrivateDir(pluginHome)]) {
    try {
      const w = fsWatch(watchDir, (_eventType, filename) => {
        if (!filename || filename === 'config.json' || filename === 'agent.token') {
          void checkReload();
        }
      });
      w.unref?.();
      watchers.push(w);
    } catch {
      // Fallback poll handles reload
    }
  }

  const pollInterval = setInterval(() => {
    void checkReload();
  }, opts.configPollIntervalMs ?? 5_000);
  pollInterval.unref?.();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(pollInterval);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    watchers.length = 0;
    await new Promise<void>(resolvePromise => {
      server.close(() => resolvePromise());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
    await stateStore
      .update(s => {
        if (s.service.pid === process.pid) {
          delete s.service.boundPort;
          delete s.service.pid;
        }
      })
      .catch(() => {});
  };

  return {
    port: boundPort,
    controlToken,
    registry,
    engine,
    idCache,
    server,
    reload,
    close,
  };
}

function isExecutedDirectly(): boolean {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolvePath(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}

if (isExecutedDirectly()) {
  let handle: RunningOpenLarkService | null = null;
  let shuttingDown = false;
  const sharedRegistry = defaultSecretRegistry;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (handle) await handle.close();
    } catch (err) {
      process.stderr.write(
        `[plugin-open-lark] Error during ${signal} shutdown: ${formatSafeError(err, handle?.registry ?? sharedRegistry)}\n`,
      );
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  startOpenLarkService({ registry: sharedRegistry })
    .then(h => {
      handle = h;
      process.stdout.write(
        `[plugin-open-lark] listening on http://127.0.0.1:${h.port}\n`,
      );
    })
    .catch(err => {
      process.stderr.write(
        `[plugin-open-lark] fatal startup error: ${formatSafeError(err, sharedRegistry)}\n`,
      );
      process.exit(1);
    });
}
