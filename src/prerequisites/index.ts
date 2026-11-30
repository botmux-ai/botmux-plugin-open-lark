import { realpathSync } from 'node:fs';
import { basename, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrerequisiteCheckResult } from '../types.ts';
import {
  DEFAULT_OPEN_LARK_BASE_URL,
  PLUGIN_ID,
  PREREQUISITE_NOT_READY_NOTICE,
} from '../types.ts';
import { loadPluginSettings, resolvePluginHome } from '../config/store.ts';
import { ensureSecureDir } from '../security/fs.ts';
import { OpenLarkClient, OpenLarkHttpError, OpenLarkNetworkError } from '../openlark/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export function resolvePrerequisitesPluginHome(explicit?: string): string {
  if (explicit && explicit.trim()) {
    return resolvePath(explicit.trim());
  }
  if (process.env.BOTMUX_PLUGIN_HOME?.trim()) {
    return resolvePath(process.env.BOTMUX_PLUGIN_HOME.trim());
  }
  // Botmux runs prerequisites with cwd = <pluginHome>/dist
  const cwd = process.cwd();
  if (basename(cwd) === 'dist' && basename(dirname(cwd)) === PLUGIN_ID) {
    return dirname(cwd);
  }
  return resolvePluginHome();
}

function buildNotReadyMessage(detail: string): string {
  const full = `${PREREQUISITE_NOT_READY_NOTICE}。${detail}`;
  // Botmux prerequisites.ts displays plugin message verbatim when length < 300
  return full.length < 290 ? full : `${full.slice(0, 286)}…`;
}

export async function checkPrerequisites(opts?: {
  pluginHome?: string;
  timeoutMs?: number;
}): Promise<PrerequisiteCheckResult> {
  const pluginHome = resolvePrerequisitesPluginHome(opts?.pluginHome);
  const registry = new SecretRegistry();

  let settings;
  try {
    settings = await loadPluginSettings(pluginHome);
  } catch (err) {
    return {
      ready: false,
      reason: 'invalid_config',
      baseUrl: DEFAULT_OPEN_LARK_BASE_URL,
      message: buildNotReadyMessage(`配置无效：${formatSafeError(err, registry)}`),
    };
  }

  const baseUrl = settings.config.openLark.baseUrl;
  const token = settings.token;
  if (token) registry.register(token);

  if (!baseUrl || !token) {
    return {
      ready: false,
      reason: 'not_configured',
      baseUrl: baseUrl || DEFAULT_OPEN_LARK_BASE_URL,
      message: buildNotReadyMessage(
        '尚未配置有效的 Open Lark Base URL 与 Agent Token，请先在插件设置页完成配置。',
      ),
    };
  }

  const client = new OpenLarkClient({
    baseUrl,
    token,
    accountIndex: settings.config.openLark.accountIndex,
    registry,
  });

  const timeoutMs = opts?.timeoutMs ?? 4_500;
  try {
    await client.getCapabilities({ timeoutMs });
    return {
      ready: true,
      baseUrl,
    };
  } catch (err) {
    if (err instanceof OpenLarkHttpError && (err.status === 401 || err.status === 403)) {
      return {
        ready: false,
        reason: 'auth_expired',
        baseUrl,
        message: buildNotReadyMessage(
          `Open Lark 鉴权失败（HTTP ${err.status}），请检查或更新 Agent Token。`,
        ),
      };
    }
    if (err instanceof OpenLarkNetworkError) {
      return {
        ready: false,
        reason: 'unreachable',
        baseUrl,
        message: buildNotReadyMessage(
          `无法连接 ${baseUrl}/agent/v1/capabilities，请确认 Open Lark 服务已在本机或内网运行。`,
        ),
      };
    }
    return {
      ready: false,
      reason: 'unreachable',
      baseUrl,
      message: buildNotReadyMessage(`检查 Open Lark 服务失败：${formatSafeError(err, registry)}`),
    };
  }
}

export async function handleInstalled(opts?: { pluginHome?: string }): Promise<void> {
  const pluginHome = resolvePrerequisitesPluginHome(opts?.pluginHome);
  // Thin bridge client: never installs or bundles Open Lark server; only ensures 0700 home dir.
  await ensureSecureDir(pluginHome);
}

export default checkPrerequisites;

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
  const action = process.argv[2] ?? 'check';
  if (action === 'installed') {
    handleInstalled()
      .then(() => process.exit(0))
      .catch(() => process.exit(0));
  } else {
    checkPrerequisites()
      .then(result => {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        process.exit(0);
      })
      .catch(err => {
        const fallback: PrerequisiteCheckResult = {
          ready: false,
          reason: 'unreachable',
          message: buildNotReadyMessage(`前置检查异常：${formatSafeError(err)}`),
        };
        process.stdout.write(`${JSON.stringify(fallback)}\n`);
        process.exit(0);
      });
  }
}
