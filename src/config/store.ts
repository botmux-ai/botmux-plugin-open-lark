import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LoadedPluginSettings, PluginConfig } from '../types.ts';
import { PLUGIN_ID } from '../types.ts';
import {
  acquireSecureLock,
  ensureSecureDir,
  readSecureFileIfExists,
  removeSecureFileIfExists,
  writeSecureFileAtomic,
} from '../security/fs.ts';
import {
  createDefaultConfig,
  normalizeAndValidateConfig,
  validateAgentToken,
} from './schema.ts';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;

export function resolvePluginHome(opts?: {
  pluginHome?: string;
  configPath?: string;
}): string {
  if (opts?.pluginHome && opts.pluginHome.trim()) {
    return resolve(opts.pluginHome.trim());
  }
  if (opts?.configPath && opts.configPath.trim()) {
    return dirname(resolve(opts.configPath.trim()));
  }
  const envHome = process.env.BOTMUX_PLUGIN_HOME?.trim();
  if (envHome) {
    return resolve(envHome);
  }
  return join(os.homedir(), '.botmux', 'plugins', PLUGIN_ID);
}

export function getConfigPath(pluginHome: string): string {
  return join(resolve(pluginHome), 'config.json');
}

export function getPrivateDir(pluginHome: string): string {
  return join(resolve(pluginHome), 'private');
}

export function getAgentTokenPath(pluginHome: string): string {
  return join(getPrivateDir(pluginHome), 'agent.token');
}

export function getControlTokenPath(pluginHome: string): string {
  return join(getPrivateDir(pluginHome), 'control.token');
}

export async function readAgentTokenIfExists(pluginHome: string): Promise<string | null> {
  const tokenPath = getAgentTokenPath(pluginHome);
  const raw = await readSecureFileIfExists(tokenPath, {
    maxBytes: MAX_TOKEN_BYTES,
    requireMode0600: true,
  });
  if (!raw) return null;
  const trimmed = raw.toString('utf8').trim();
  if (!trimmed) return null;
  return validateAgentToken(trimmed);
}

export async function writeAgentToken(pluginHome: string, token: string | null): Promise<void> {
  await ensureSecureDir(pluginHome);
  const tokenPath = getAgentTokenPath(pluginHome);
  const lockPath = join(resolve(pluginHome), '.token.lock');
  const lock = await acquireSecureLock(lockPath);
  try {
    if (token === null) {
      await removeSecureFileIfExists(tokenPath);
      return;
    }
    const validated = validateAgentToken(token);
    await ensureSecureDir(dirname(tokenPath));
    await writeSecureFileAtomic(tokenPath, `${validated}\n`);
  } finally {
    await lock.release();
  }
}

export async function loadPluginConfig(pluginHome: string): Promise<PluginConfig> {
  const cfgPath = getConfigPath(pluginHome);
  const raw = await readSecureFileIfExists(cfgPath, {
    maxBytes: MAX_CONFIG_BYTES,
    requireMode0600: true,
    rejectHardlinks: false,
  });
  if (!raw) {
    return createDefaultConfig();
  }
  const parsed: unknown = JSON.parse(raw.toString('utf8'));
  return normalizeAndValidateConfig(parsed);
}

export async function loadPluginSettings(pluginHome: string): Promise<LoadedPluginSettings> {
  const cfgPath = getConfigPath(pluginHome);
  const [rawCfg, privateToken] = await Promise.all([
    readSecureFileIfExists(cfgPath, {
      maxBytes: MAX_CONFIG_BYTES,
      requireMode0600: true,
      rejectHardlinks: false,
    }),
    readAgentTokenIfExists(pluginHome),
  ]);

  let config: PluginConfig;
  let legacyConfigToken: string | null = null;
  if (!rawCfg) {
    config = createDefaultConfig();
  } else {
    const parsed: unknown = JSON.parse(rawCfg.toString('utf8'));
    config = normalizeAndValidateConfig(parsed);
    // Fallback compatibility if a user manually placed openLark.token in config.json
    if (!privateToken && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const openLarkObj = (parsed as Record<string, unknown>).openLark;
      if (openLarkObj && typeof openLarkObj === 'object' && !Array.isArray(openLarkObj)) {
        const rawLegacy = (openLarkObj as Record<string, unknown>).token;
        if (typeof rawLegacy === 'string' && rawLegacy.trim()) {
          legacyConfigToken = validateAgentToken(rawLegacy);
        }
      }
    }
  }

  return {
    config,
    token: privateToken ?? legacyConfigToken,
  };
}

export async function savePluginConfig(
  pluginHome: string,
  config: PluginConfig,
): Promise<PluginConfig> {
  const validated = normalizeAndValidateConfig(config);
  const cfgPath = getConfigPath(pluginHome);
  const lockPath = join(resolve(pluginHome), '.config.lock');
  await ensureSecureDir(pluginHome);
  const lock = await acquireSecureLock(lockPath);
  try {
    await writeSecureFileAtomic(cfgPath, `${JSON.stringify(validated, null, 2)}\n`);
    return validated;
  } finally {
    await lock.release();
  }
}

export async function savePluginSettings(
  pluginHome: string,
  config: PluginConfig,
  token: string | null | undefined,
): Promise<LoadedPluginSettings> {
  const savedConfig = await savePluginConfig(pluginHome, config);
  if (token !== undefined) {
    await writeAgentToken(pluginHome, token);
  }
  const activeToken = token !== undefined ? token : await readAgentTokenIfExists(pluginHome);
  return {
    config: savedConfig,
    token: activeToken,
  };
}

export async function ensureControlToken(pluginHome: string): Promise<string> {
  await ensureSecureDir(pluginHome);
  const tokenPath = getControlTokenPath(pluginHome);
  const existing = await readSecureFileIfExists(tokenPath, {
    maxBytes: 1024,
    requireMode0600: true,
  });
  if (existing) {
    const trimmed = existing.toString('utf8').trim();
    if (trimmed.length >= 32) {
      return trimmed;
    }
  }
  await ensureSecureDir(dirname(tokenPath));
  const token = randomBytes(32).toString('base64url');
  await writeSecureFileAtomic(tokenPath, `${token}\n`);
  return token;
}

export async function readControlTokenIfExists(pluginHome: string): Promise<string | null> {
  const tokenPath = getControlTokenPath(pluginHome);
  const existing = await readSecureFileIfExists(tokenPath, {
    maxBytes: 1024,
    requireMode0600: true,
  });
  if (!existing) return null;
  const trimmed = existing.toString('utf8').trim();
  return trimmed.length >= 32 ? trimmed : null;
}
