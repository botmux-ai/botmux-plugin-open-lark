import { dirname } from 'node:path';
import type { PluginConfigPatch } from '../types.ts';
import {
  applyConfigPatch,
  redactConfig,
  registerSettingsSecrets,
} from '../config/schema.ts';
import {
  loadPluginSettings,
  readControlTokenIfExists,
  resolvePluginHome,
  savePluginSettings,
} from '../config/store.ts';
import { PersistentIdCache, RuntimeStateStore, makeCacheNamespaceKey } from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { loopbackHttpRequest } from '../openlark/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export interface CliConfigApi {
  path?: string;
  get?<T = unknown>(key?: string): T | undefined;
}

export interface CliApi {
  runtime?: string;
  logger?: Console;
  config?: CliConfigApi;
}

export interface CliContext {
  args?: string[];
  api?: CliApi;
}

function parseFlags(args: string[]): {
  flags: Record<string, string | boolean>;
  positional: string[];
} {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const boolFlags = new Set(['json', 'clear-token', 'clear-account', 'token-from-env']);

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const name = token.slice(2);
        const next = args[i + 1];
        if (!boolFlags.has(name) && next !== undefined && !next.startsWith('--')) {
          flags[name] = next;
          i++;
        } else {
          flags[name] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

function resolveCliHome(ctx?: CliContext, api?: CliApi): string {
  const cfgPath = api?.config?.path ?? ctx?.api?.config?.path;
  if (cfgPath) return dirname(cfgPath);
  return resolvePluginHome();
}

async function notifyReloadIfRunning(pluginHome: string, port: number): Promise<boolean> {
  const token = await readControlTokenIfExists(pluginHome);
  if (!token) return false;
  try {
    const res = await loopbackHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/reload',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Botmux-Open-Lark-Token': token,
        'X-Botmux-Plugin-Control': '1',
        'Content-Type': 'application/json',
      },
      body: '{}',
      timeoutMs: 1_500,
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

const commands = {
  'open-lark:status': {
    description: 'Show Open Lark plugin configuration (redacted), service status, and bridge connectivity [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const { flags } = parseFlags(ctx?.args ?? []);
      const asJson = flags.json === true || flags.json === 'true';
      const registry = new SecretRegistry();

      try {
        const pluginHome = resolveCliHome(ctx, api);
        const settings = await loadPluginSettings(pluginHome);
        registerSettingsSecrets(settings.token, registry);

        const idCache = new PersistentIdCache(pluginHome);
        const stateStore = new RuntimeStateStore(pluginHome);
        const state = await stateStore.load();
        const nsKey = makeCacheNamespaceKey(
          settings.config.openLark.baseUrl,
          settings.config.openLark.accountIndex,
        );

        const engine = new ImUserBridgeEngine({
          settings,
          idCache,
          registry,
          statusTimeoutMs: 4_000,
        });
        const [bridge, cacheStats] = await Promise.all([
          engine.getStatus({ bypassCache: true }),
          idCache.getStats(nsKey),
        ]);

        const out = {
          ok: true,
          config: redactConfig(settings.config, settings.token),
          service: {
            boundPort: state.service.boundPort ?? null,
            configuredPort: settings.config.service.port,
            pid: state.service.pid ?? null,
          },
          bridge,
          cacheStats,
        };

        if (asJson) {
          return JSON.stringify(out, null, 2);
        }

        const lines = [
          '@botmux-ai/plugin-open-lark status',
          `  Base URL: ${out.config.openLark.baseUrl}`,
          `  Account Index: ${out.config.openLark.accountIndex ?? '(default)'}`,
          `  Agent Token: ${out.config.openLark.hasToken ? out.config.openLark.tokenHint : '(not configured)'}`,
          `  Bridge Ready: ${bridge.ready} (authenticated=${bridge.authenticated}, reason=${bridge.reason ?? 'none'})`,
          ...(bridge.user ? [`  User: ${bridge.user.name} (id=${bridge.user.id})`] : []),
          `  ID Cache: ${cacheStats.chats} chats, ${cacheStats.messages} messages`,
        ];
        return lines.join('\n');
      } catch (err) {
        const safeErr = formatSafeError(err, registry);
        if (asJson) {
          console.log(JSON.stringify({ ok: false, error: safeErr }, null, 2));
        } else {
          console.error(`open-lark:status failed: ${safeErr}`);
        }
        return 1;
      }
    },
  },

  'open-lark:test': {
    description: 'Test connectivity to the configured Open Lark /agent/v1/capabilities and /agent/v1/me endpoints [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const { flags } = parseFlags(ctx?.args ?? []);
      const asJson = flags.json === true || flags.json === 'true';
      const registry = new SecretRegistry();

      try {
        const pluginHome = resolveCliHome(ctx, api);
        const settings = await loadPluginSettings(pluginHome);
        registerSettingsSecrets(settings.token, registry);

        const idCache = new PersistentIdCache(pluginHome);
        const engine = new ImUserBridgeEngine({
          settings,
          idCache,
          registry,
          statusTimeoutMs: 5_000,
        });
        const status = await engine.getStatus({ bypassCache: true });

        if (asJson) {
          console.log(JSON.stringify(status, null, 2));
          return status.ready ? 0 : 1;
        }

        if (!status.ready) {
          const msg =
            typeof status.detail === 'string' && status.detail
              ? status.detail
              : status.reason ?? 'not_ready';
          console.error(`Open Lark connection FAILED (${status.reason}): ${msg}`);
          return 1;
        }
        return `Open Lark connection OK: ${status.user?.name ?? 'User'} (id=${status.user?.id ?? 'unknown'})`;
      } catch (err) {
        const safeErr = formatSafeError(err, registry);
        if (asJson) {
          console.log(JSON.stringify({ ok: false, error: safeErr }, null, 2));
        } else {
          console.error(`Open Lark connection FAILED: ${safeErr}`);
        }
        return 1;
      }
    },
  },

  'open-lark:configure': {
    description:
      'Configure Open Lark bridge settings [--base-url URL] [--account N | --clear-account] [--port PORT] [--token-from-env | --clear-token] [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const { flags } = parseFlags(ctx?.args ?? []);
      const asJson = flags.json === true || flags.json === 'true';
      const registry = new SecretRegistry();

      try {
        const pluginHome = resolveCliHome(ctx, api);
        const current = await loadPluginSettings(pluginHome);
        registerSettingsSecrets(current.token, registry);

        const patch: PluginConfigPatch = { openLark: {} };
        if (typeof flags['base-url'] === 'string') {
          patch.openLark!.baseUrl = flags['base-url'];
        }
        if (flags['clear-account'] === true) {
          patch.openLark!.accountIndex = null;
        } else if (typeof flags.account === 'string') {
          patch.openLark!.accountIndex = flags.account;
        }
        if (flags['clear-token'] === true) {
          patch.openLark!.clearToken = true;
        } else if (flags['token-from-env'] === true) {
          const envToken = process.env.OPEN_LARK_AGENT_TOKEN?.trim();
          if (!envToken) {
            throw new Error('OPEN_LARK_AGENT_TOKEN environment variable is empty or unset');
          }
          patch.openLark!.token = envToken;
          registry.register(envToken);
        }
        if (typeof flags.port === 'string') {
          patch.service = { port: flags.port };
        }

        const applied = applyConfigPatch(current.config, current.token, patch);
        registerSettingsSecrets(applied.token, registry);
        await savePluginSettings(
          pluginHome,
          applied.config,
          applied.tokenChanged ? applied.token : undefined,
        );

        const state = await new RuntimeStateStore(pluginHome).load();
        const reloaded = await notifyReloadIfRunning(
          pluginHome,
          state.service.boundPort ?? applied.config.service.port,
        );

        const redacted = redactConfig(applied.config, applied.token);
        if (asJson) {
          return JSON.stringify({ ok: true, reloaded, config: redacted }, null, 2);
        }
        return [
          'Saved Open Lark configuration (0600 permissions):',
          `  Base URL: ${redacted.openLark.baseUrl}`,
          `  Account Index: ${redacted.openLark.accountIndex ?? '(default)'}`,
          `  Token: ${redacted.openLark.hasToken ? redacted.openLark.tokenHint : '(not configured)'}`,
          `  Service Port: ${redacted.service.port}`,
        ].join('\n');
      } catch (err) {
        const safeErr = formatSafeError(err, registry);
        if (asJson) {
          console.log(JSON.stringify({ ok: false, error: safeErr }, null, 2));
        } else {
          console.error(`open-lark:configure failed: ${safeErr}`);
        }
        return 1;
      }
    },
  },

  'open-lark:clear-cache': {
    description: 'Clear persisted oc_ -> feedId and om_ -> messageId mapping cache [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const { flags } = parseFlags(ctx?.args ?? []);
      const asJson = flags.json === true || flags.json === 'true';
      try {
        const pluginHome = resolveCliHome(ctx, api);
        const idCache = new PersistentIdCache(pluginHome);
        await idCache.clear();
        if (asJson) {
          return JSON.stringify({ ok: true }, null, 2);
        }
        return 'Cleared Open Lark ID mapping cache.';
      } catch (err) {
        const safeErr = formatSafeError(err);
        if (asJson) {
          console.log(JSON.stringify({ ok: false, error: safeErr }, null, 2));
        } else {
          console.error(`open-lark:clear-cache failed: ${safeErr}`);
        }
        return 1;
      }
    },
  },
};

export default commands;
