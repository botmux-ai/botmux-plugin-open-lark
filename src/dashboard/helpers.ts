import type { ImUserBridgeStatusResponse, RedactedPluginConfig } from '../types.ts';
import { DEFAULT_OPEN_LARK_BASE_URL, DEFAULT_SERVICE_PORT } from '../types.ts';

export interface FormValidationResult {
  ok: boolean;
  error?: string;
}

export function validateBaseUrlInput(raw: string): FormValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请填写 Open Lark Base URL（默认 http://127.0.0.1:8081）' };
  }
  if (/[\r\n\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, error: 'Base URL 不能包含空格或换行符' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '请输入合法的 HTTP/HTTPS URL，例如 http://127.0.0.1:8081' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Base URL 仅支持 http:// 或 https:// 协议' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Base URL 缺少主机名' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Base URL 不能包含内嵌用户名或密码' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Base URL 不能包含查询参数或锚点' };
  }
  return { ok: true };
}

export function validateAccountIndexInput(raw: string): FormValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Account Index 必须为非负整数（留空表示使用默认账号）' };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < 0 || n > 1000) {
    return { ok: false, error: 'Account Index 需在 0 到 1000 之间' };
  }
  return { ok: true };
}

export function validateServicePortInput(raw: string): FormValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: '服务端口必须为 1–65535 之间的整数' };
  }
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: '服务端口必须为 1–65535 之间的整数' };
  }
  return { ok: true };
}

export interface BridgeStatusSummary {
  tone: 'ok' | 'warn' | 'err' | 'neutral';
  title: string;
  subtitle: string;
  capabilitiesText: string;
}

export function describeBridgeStatus(
  status: ImUserBridgeStatusResponse | null | undefined,
  cfg: RedactedPluginConfig | undefined,
): BridgeStatusSummary {
  const baseUrl = cfg?.openLark.baseUrl || DEFAULT_OPEN_LARK_BASE_URL;
  const caps = status?.capabilities?.length ? status.capabilities.join(' / ') : 'status / send / react';

  if (!status) {
    return {
      tone: 'neutral',
      title: '尚未检测 Open Lark 连接状态',
      subtitle: `当前目标实例：${baseUrl}。点击「测试连接」验证 Open Lark 实例与账号权限。`,
      capabilitiesText: caps,
    };
  }

  if (status.ready && status.authenticated) {
    const userName = status.user?.name || '已登录用户';
    const userId = status.user?.id ? ` (ID: ${status.user.id})` : '';
    const acctText =
      cfg?.openLark.accountIndex !== undefined ? ` · Account #${cfg.openLark.accountIndex}` : '';
    return {
      tone: 'ok',
      title: `已连接：${userName}${userId}`,
      subtitle: `目标实例：${baseUrl}${acctText} · 已通过 /agent/v1/capabilities 与 /agent/v1/me 校验`,
      capabilitiesText: caps,
    };
  }

  const detailMsg = typeof status.detail === 'string' && status.detail.trim() ? status.detail.trim() : '';

  if (status.reason === 'not_configured') {
    return {
      tone: 'warn',
      title: '尚未配置 Open Lark Agent Token',
      subtitle: `请在下方填写您自行运行的 Open Lark 实例地址（默认 ${DEFAULT_OPEN_LARK_BASE_URL}）与 Agent Token。`,
      capabilitiesText: caps,
    };
  }

  if (status.reason === 'auth_expired') {
    return {
      tone: 'err',
      title: 'Open Lark 鉴权失效或登录态已过期 (auth_expired)',
      subtitle: detailMsg || '请检查 Agent Token 是否有效，或重新在您的 Open Lark 实例中完成账号登录。',
      capabilitiesText: caps,
    };
  }

  return {
    tone: 'err',
    title: '无法连接到 Open Lark 服务 (unreachable)',
    subtitle:
      detailMsg ||
      `请确认 Open Lark /agent/v1 服务已在 ${baseUrl} 运行并可从本机访问。`,
    capabilitiesText: caps,
  };
}

export function buildSaveConfigPatch(input: {
  baseUrl: string;
  tokenInput: string;
  clearToken: boolean;
  accountIndexInput: string;
  servicePortInput?: string;
}): Record<string, unknown> {
  const openLark: Record<string, unknown> = {
    baseUrl: input.baseUrl.trim() || DEFAULT_OPEN_LARK_BASE_URL,
    accountIndex: input.accountIndexInput.trim() === '' ? null : Number(input.accountIndexInput.trim()),
  };
  if (input.clearToken) {
    openLark.clearToken = true;
  } else if (input.tokenInput.trim()) {
    openLark.token = input.tokenInput.trim();
  }

  const patch: Record<string, unknown> = { openLark };
  if (input.servicePortInput !== undefined) {
    const trimmedPort = input.servicePortInput.trim();
    patch.service = {
      port: trimmedPort === '' ? DEFAULT_SERVICE_PORT : Number(trimmedPort),
    };
  }
  return patch;
}
