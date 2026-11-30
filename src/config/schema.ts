import type {
  PluginConfig,
  PluginConfigPatch,
  RedactedPluginConfig,
} from '../types.ts';
import {
  DEFAULT_OPEN_LARK_BASE_URL,
  DEFAULT_SERVICE_PORT,
} from '../types.ts';
import { maskTokenHint, SecretRegistry } from '../security/redact.ts';

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata',
  'fd00:ec2::254',
]);

export function createDefaultConfig(): PluginConfig {
  return {
    schemaVersion: 1,
    openLark: {
      baseUrl: DEFAULT_OPEN_LARK_BASE_URL,
    },
    service: {
      port: DEFAULT_SERVICE_PORT,
    },
  };
}

export function validateOpenLarkBaseUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new Error('Open Lark Base URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Open Lark Base URL is required');
  }
  if (/[\r\n\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error('Open Lark Base URL must not contain whitespace or control characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Open Lark Base URL must be a valid HTTP or HTTPS URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Open Lark Base URL must use http:// or https://');
  }
  if (!parsed.hostname) {
    throw new Error('Open Lark Base URL must include a hostname');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Open Lark Base URL must not include embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Open Lark Base URL must not include query string or fragment');
  }
  if (parsed.pathname.split('/').some(seg => seg === '..')) {
    throw new Error('Open Lark Base URL must not contain path traversal segments');
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!bareHost || BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw new Error(`Open Lark Base URL host is blocked: ${parsed.hostname}`);
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '/agent/v1') {
    pathname = '';
  }

  return `${parsed.origin}${pathname}`;
}

export function validateAgentToken(rawToken: unknown): string {
  if (typeof rawToken !== 'string') {
    throw new Error('Open Lark Agent Token must be a string');
  }
  const trimmed = rawToken.trim();
  if (!trimmed) {
    throw new Error('Open Lark Agent Token must not be empty');
  }
  if (trimmed.length > 4096) {
    throw new Error('Open Lark Agent Token exceeds maximum length (4096)');
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Open Lark Agent Token must not contain control characters or newlines');
  }
  return trimmed;
}

export function parseOptionalAccountIndex(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error('Account Index must be a non-negative integer');
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1000) {
      throw new Error('Account Index must be an integer between 0 and 1000');
    }
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 1000) {
      throw new Error('Account Index must be an integer between 0 and 1000');
    }
    return raw;
  }
  throw new Error('Account Index must be a non-negative integer');
}

export function parseServicePort(raw: unknown, fallback = DEFAULT_SERVICE_PORT): number {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('Service port must be an integer between 1 and 65535');
  }
  return num;
}

export function normalizeAndValidateConfig(raw: unknown): PluginConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Plugin configuration must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const openLarkRaw =
    obj.openLark && typeof obj.openLark === 'object' && !Array.isArray(obj.openLark)
      ? (obj.openLark as Record<string, unknown>)
      : {};
  const serviceRaw =
    obj.service && typeof obj.service === 'object' && !Array.isArray(obj.service)
      ? (obj.service as Record<string, unknown>)
      : {};

  const baseUrlRaw =
    openLarkRaw.baseUrl !== undefined ? openLarkRaw.baseUrl : DEFAULT_OPEN_LARK_BASE_URL;
  const baseUrl = validateOpenLarkBaseUrl(baseUrlRaw);
  const accountIndex = parseOptionalAccountIndex(openLarkRaw.accountIndex);
  const port = parseServicePort(serviceRaw.port, DEFAULT_SERVICE_PORT);

  return {
    schemaVersion: 1,
    openLark: {
      baseUrl,
      ...(accountIndex !== undefined ? { accountIndex } : {}),
    },
    service: {
      port,
    },
  };
}

export function applyConfigPatch(
  current: PluginConfig,
  currentToken: string | null,
  patch: PluginConfigPatch,
): { config: PluginConfig; token: string | null; tokenChanged: boolean } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Settings patch must be a JSON object');
  }

  const nextBaseUrl =
    patch.openLark?.baseUrl !== undefined
      ? validateOpenLarkBaseUrl(patch.openLark.baseUrl)
      : current.openLark.baseUrl;

  const nextAccountIndex =
    patch.openLark && Object.hasOwn(patch.openLark, 'accountIndex')
      ? parseOptionalAccountIndex(patch.openLark.accountIndex)
      : current.openLark.accountIndex;

  const nextPort =
    patch.service && Object.hasOwn(patch.service, 'port')
      ? parseServicePort(patch.service.port, current.service.port)
      : current.service.port;

  let nextToken = currentToken;
  let tokenChanged = false;
  if (patch.openLark?.clearToken === true) {
    nextToken = null;
    tokenChanged = true;
  } else if (typeof patch.openLark?.token === 'string' && patch.openLark.token.trim().length > 0) {
    nextToken = validateAgentToken(patch.openLark.token);
    tokenChanged = true;
  }

  const nextConfig: PluginConfig = {
    schemaVersion: 1,
    openLark: {
      baseUrl: nextBaseUrl,
      ...(nextAccountIndex !== undefined ? { accountIndex: nextAccountIndex } : {}),
    },
    service: {
      port: nextPort,
    },
  };

  return {
    config: normalizeAndValidateConfig(nextConfig),
    token: nextToken,
    tokenChanged,
  };
}

export function baseUrlOriginChanged(currentUrl: string, nextUrl: string | undefined): boolean {
  if (!nextUrl || !nextUrl.trim()) return false;
  try {
    return new URL(currentUrl).origin !== new URL(nextUrl.trim()).origin;
  } catch {
    return true;
  }
}

export function redactConfig(
  config: PluginConfig,
  token: string | null | undefined,
): RedactedPluginConfig {
  const hasToken = Boolean(token && token.trim().length > 0);
  return {
    schemaVersion: 1,
    openLark: {
      baseUrl: config.openLark.baseUrl,
      ...(config.openLark.accountIndex !== undefined
        ? { accountIndex: config.openLark.accountIndex }
        : {}),
      hasToken,
      tokenHint: hasToken ? maskTokenHint(token) : null,
    },
    service: {
      port: config.service.port,
    },
  };
}

export function registerSettingsSecrets(
  token: string | null | undefined,
  registry: SecretRegistry,
): void {
  if (token) {
    registry.register(token);
  }
}
