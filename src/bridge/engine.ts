import { randomUUID } from 'node:crypto';
import type {
  BridgeUserInfo,
  ImUserBridgeEditorType,
  ImUserBridgeEmoji,
  ImUserBridgeEmojiCatalogResponse,
  ImUserBridgeIdentity,
  ImUserBridgeInboundEvent,
  ImUserBridgeInboundMention,
  ImUserBridgeInboundPollRequest,
  ImUserBridgeInboundPollResponse,
  ImUserBridgeMembersRequest,
  ImUserBridgeMembersResponse,
  ImUserBridgeMention,
  ImUserBridgeReactRequest,
  ImUserBridgeReactResponse,
  ImUserBridgeSendRequest,
  ImUserBridgeSendResponse,
  ImUserBridgeSelf,
  ImUserBridgeStatusResponse,
  LoadedPluginSettings,
  MentionBotConfig,
  MessageAnchor,
  OpenLarkConversationInfo,
  OpenLarkEmojiCatalogItem,
  OpenLarkInboundMessage,
  OpenLarkMemberItem,
  OpenLarkMessageChange,
  OpenLarkMessageItem,
  OpenLarkMention,
} from '../types.ts';
import { IM_USER_BRIDGE_CAPABILITIES, IM_USER_BRIDGE_FEATURES } from '../types.ts';
import {
  OpenLarkClient,
  OpenLarkHttpError,
  OpenLarkNetworkError,
  clampInboundLimit,
  clampInboundWaitSec,
  type OpenLarkImageReference,
  type SendMessageResult,
} from '../openlark/client.ts';
import {
  findBestAnchorMatch,
  isOpenLarkProviderMessageId,
  isPageOlderThanAnchor,
  normalizeAnchorTimeMs,
} from '../openlark/anchor.ts';
import { PersistentIdCache, makeCacheNamespaceKey } from '../state/cache.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';
import { BridgeProtocolError } from './errors.ts';
import { deriveStableClientId } from './client-id.ts';
import { sanitizeInboundEventText } from './inbound-text.ts';
import {
  INBOUND_RESPONSE_BUDGET_BYTES,
  INBOUND_RESPONSE_MAX_BYTES,
  fitEventsToByteBudget,
  measureJsonBytes,
  shrinkPollLimit,
} from './response-budget.ts';
import {
  mergeMessageCandidates,
  validateImUserBridgeAttachments,
  type ValidatedImUserBridgeAttachment,
} from './attachments.ts';

export { BridgeProtocolError } from './errors.ts';

const MAX_ANCHOR_SCAN_PAGES = 5;
const MAX_MEMBER_SCAN_PAGES = 3;
const MEMBER_CACHE_TTL_MS = 5 * 60_000;
const MAX_MEMBER_CACHE_CHATS = 200;
const STATUS_READY_CACHE_TTL_MS = 5_000;
const STATUS_ERROR_CACHE_TTL_MS = 2_000;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const MAX_IDEMPOTENCY_ENTRIES = 2_000;
const ANCHOR_SEARCH_WINDOW_SECONDS = 5 * 60;
const MAX_SEARCH_HYDRATIONS = 6;
const SEARCH_REQUEST_TIMEOUT_MS = 5_000;
const HYDRATION_REQUEST_TIMEOUT_MS = 2_000;
const EMOJI_CATALOG_TTL_MS = 10 * 60_000;
const INBOUND_CONVERSATION_TTL_MS = 60_000;
const INBOUND_SELF_TTL_MS = 60_000;
const MAX_INBOUND_CONVERSATION_CACHE = 500;
const INBOUND_ENRICH_CONCURRENCY = 4;
const INBOUND_ENRICH_BUDGET_MS = 10_000;
// Core's gateway times out a plugin poll at `wait + 10s` grace (see
// inboundPollTimeoutMs). The whole pollInbound handler — long poll plus every
// shrink re-read/enrichment — must stay inside this outer wall-clock cap.
const INBOUND_POLL_TOTAL_GRACE_MS = 10_000;
// Do not start another shrink re-read when less than this remains on the cap.
const INBOUND_SHRINK_MIN_REMAINING_MS = 1_000;
const EMOJI_MEDIA_KEY_RE = /^emoji_[A-Za-z0-9._-]{1,120}\.(?:png|webp|gif|jpg|jpeg)$/i;
const INLINE_IMAGE_MARKER = '￼';
const EDITOR_TYPES = new Set<ImUserBridgeEditorType>(['simple', 'rich', 'markdown', 'post']);

interface CachedEmojiCatalogEntry {
  response: ImUserBridgeEmojiCatalogResponse;
  resourceKeys: Map<string, string>;
  expiresAt: number;
}

interface CachedStatusEntry {
  value: ImUserBridgeStatusResponse;
  expiresAt: number;
}

interface CachedInboundConversationEntry {
  value: OpenLarkConversationInfo;
  expiresAt: number;
}

interface CachedInboundSelfEntry {
  value: BridgeUserInfo;
  expiresAt: number;
}

interface CachedMembersEntry {
  members: OpenLarkMemberItem[];
  expiresAt: number;
}

interface IdempotencyRecord {
  response: ImUserBridgeSendResponse;
  expiresAt: number;
}

interface InboundItemTelemetry {
  dropped: boolean;
  degraded: boolean;
  missingFeedId: boolean;
  emptyEnvelope: boolean;
  detailDegraded: boolean;
  conversationDegraded: boolean;
  cacheDegraded: boolean;
  budgetExhausted: boolean;
  error: boolean;
}

function createInboundItemTelemetry(): InboundItemTelemetry {
  return {
    dropped: false,
    degraded: false,
    missingFeedId: false,
    emptyEnvelope: false,
    detailDegraded: false,
    conversationDegraded: false,
    cacheDegraded: false,
    budgetExhausted: false,
    error: false,
  };
}

export interface BridgeEngineOptions {
  settings: LoadedPluginSettings;
  idCache: PersistentIdCache;
  registry?: SecretRegistry;
  statusTimeoutMs?: number;
  statusCacheTtlMs?: number;
  emojiCacheTtlMs?: number;
  inboundEnrichBudgetMs?: number;
  now?: () => number;
  warn?: (message: string) => void;
}

function isDirectChatType(chatType: string | undefined): boolean {
  if (!chatType) return false;
  const norm = chatType.trim().toLowerCase();
  return norm === 'p2p' || norm === 'dm' || norm === 'direct' || norm === 'single';
}

function normalizeName(name: string | undefined): string {
  return (name ?? '').normalize('NFKC').trim().toLowerCase();
}

function isBotMember(member: OpenLarkMemberItem): boolean {
  if (member.isBot === true) return true;
  const t = (member.userType ?? '').toLowerCase();
  return t === 'bot' || t === 'agent' || t === 'app';
}

export function pickTargetBotMember(
  members: readonly OpenLarkMemberItem[],
  mentionBot: MentionBotConfig,
): OpenLarkMemberItem | null {
  const targetOpenId = mentionBot.botOpenId?.trim();
  if (targetOpenId) {
    const byOpenId = members.find(m => m.openId && m.openId === targetOpenId);
    if (byOpenId) return byOpenId;
  }

  const targetName = normalizeName(mentionBot.botName);
  const botMembers = members.filter(isBotMember);

  if (targetName) {
    // 1. Exact name match among bot/agent members
    const exactBot = botMembers.find(m => normalizeName(m.name) === targetName);
    if (exactBot) return exactBot;

    // 2. Partial name match among bot/agent members (only if unique)
    const partialBots = botMembers.filter(m => {
      const mName = normalizeName(m.name);
      return mName.includes(targetName) || targetName.includes(mName);
    });
    if (partialBots.length === 1) return partialBots[0]!;

    // 3. Exact name match across all members (in case server omits userType)
    const exactAny = members.find(m => normalizeName(m.name) === targetName);
    if (exactAny) return exactAny;
  }

  // 4. When botName was not given and there is exactly one bot/agent in the conversation
  if (!targetName && botMembers.length === 1) {
    return botMembers[0]!;
  }

  return null;
}

export function applyBotMentionPrefix(
  text: string,
  bot: { userId: string; name: string },
): { text: string; mentions: OpenLarkMention[] } {
  const cleanName = bot.name.trim();
  const mentionPrefix = `@${cleanName}`;
  const mentions: OpenLarkMention[] = [{ userId: bot.userId, name: cleanName }];

  // Avoid duplicating @<botName> if caller already placed it at the start
  const trimmedStart = text.trimStart();
  if (
    trimmedStart === mentionPrefix ||
    trimmedStart.startsWith(`${mentionPrefix} `) ||
    trimmedStart.startsWith(`${mentionPrefix}\n`) ||
    trimmedStart.startsWith(`${mentionPrefix}\t`)
  ) {
    return { text, mentions };
  }

  return {
    text: `${mentionPrefix} ${text}`,
    mentions,
  };
}

function validateEditorType(raw: unknown): ImUserBridgeEditorType | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !EDITOR_TYPES.has(raw as ImUserBridgeEditorType)) {
    throw new BridgeProtocolError(
      400,
      'invalid_editor_type',
      'editorType must be "simple", "rich", "markdown", or "post".',
    );
  }
  return raw as ImUserBridgeEditorType;
}

function validateTitle(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new BridgeProtocolError(400, 'invalid_title', 'title must be a string.');
  }
  const title = raw.trim();
  if (Array.from(title).length > 256) {
    throw new BridgeProtocolError(400, 'invalid_title', 'title must be at most 256 characters after trim.');
  }
  return title || undefined;
}

export function validateAndFilterMentions(
  raw: ImUserBridgeMention[] | undefined,
  text: string,
): OpenLarkMention[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new BridgeProtocolError(400, 'invalid_mentions', 'mentions must be an array.');
  }
  if (raw.length > 50) {
    throw new BridgeProtocolError(400, 'too_many_mentions', 'At most 50 mentions are allowed.');
  }
  const mentions: OpenLarkMention[] = [];
  for (const value of raw as unknown[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BridgeProtocolError(400, 'invalid_mention', 'Each mention must be an object.');
    }
    const mention = value as ImUserBridgeMention;
    if (
      typeof mention.id !== 'string' ||
      !mention.id.trim() ||
      typeof mention.name !== 'string' ||
      !mention.name.trim() ||
      (mention.isAll !== undefined && typeof mention.isAll !== 'boolean')
    ) {
      throw new BridgeProtocolError(
        400,
        'invalid_mention',
        'Each mention requires non-empty id/name and an optional boolean isAll.',
      );
    }
    const name = mention.isAll === true ? '所有人' : mention.name.trim();
    // Open Lark rejects MENTION_NOT_IN_TEXT; omit mentions without an exact textual @name.
    if (!text.includes(`@${name}`)) continue;
    mentions.push({ userId: mention.isAll === true ? 'all' : mention.id.trim(), name });
  }
  return mentions;
}

export function validateAndFilterEmojis(
  raw: ImUserBridgeEmoji[] | undefined,
  text: string,
): ImUserBridgeEmoji[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new BridgeProtocolError(400, 'invalid_emojis', 'emojis must be an array.');
  }
  if (raw.length > 100) {
    throw new BridgeProtocolError(400, 'too_many_emojis', 'At most 100 emojis are allowed.');
  }
  const emojis: ImUserBridgeEmoji[] = [];
  for (const value of raw as unknown[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const emoji = value as ImUserBridgeEmoji;
    if (typeof emoji.key !== 'string' || typeof emoji.label !== 'string') continue;
    const key = emoji.key.trim();
    const label = emoji.label.trim();
    if (!key || !label || !text.includes(`[${label}]`)) continue;
    emojis.push({ key, label });
  }
  return emojis;
}

function toSelfInfo(user: BridgeUserInfo): ImUserBridgeSelf {
  const id = user.id.trim() || user.userId || user.openId || user.unionId || user.name;
  const userId = user.userId ?? (isOpenLarkProviderMessageId(user.id) ? user.id : undefined);
  const openId = user.openId ?? (user.id.startsWith('ou_') ? user.id : undefined);
  const unionId = user.unionId ?? (user.id.startsWith('on_') ? user.id : undefined);
  return {
    id,
    ...(userId ? { userId } : {}),
    ...(openId ? { openId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(user.name ? { name: user.name } : {}),
    ...(user.email ? { email: user.email } : {}),
  };
}

function sameIdentity(a: ImUserBridgeIdentity, b: ImUserBridgeIdentity | undefined): boolean {
  if (!b) return false;
  return Boolean(
    (a.userId && b.userId && a.userId === b.userId) ||
    (a.openId && b.openId && a.openId === b.openId) ||
    (a.unionId && b.unionId && a.unionId === b.unionId),
  );
}

function mergeInboundMessages(
  base: OpenLarkInboundMessage,
  enriched: OpenLarkInboundMessage,
): OpenLarkInboundMessage {
  const isMine = base.isMine === true || enriched.isMine === true;
  return {
    ...base,
    ...enriched,
    feedId: enriched.feedId ?? base.feedId,
    text: enriched.text ?? base.text,
    mentions: enriched.mentions.length > 0 ? enriched.mentions : base.mentions,
    hasAttachments: base.hasAttachments || enriched.hasAttachments,
    hasFullContent: base.hasFullContent || enriched.hasFullContent,
    isSystem: base.isSystem || enriched.isSystem,
    isRemoved: base.isRemoved || enriched.isRemoved,
    ...((base.isMine !== undefined || enriched.isMine !== undefined) ? { isMine } : {}),
    conversation: { ...base.conversation, ...enriched.conversation },
  };
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await mapper(values[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () => worker()),
  );
  return results;
}

export class ImUserBridgeEngine {
  private settings: LoadedPluginSettings;
  private client: OpenLarkClient | null = null;
  private readonly idCache: PersistentIdCache;
  private readonly registry: SecretRegistry;
  private readonly statusTimeoutMs: number;
  private readonly statusReadyTtlMs: number;
  private readonly emojiCacheTtlMs: number;
  private readonly inboundEnrichBudgetMs: number;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  private statusCache: CachedStatusEntry | null = null;
  private lastKnownUser: BridgeUserInfo | null = null;
  private inboundSelfCache: CachedInboundSelfEntry | null = null;
  private readonly inboundConversationCache = new Map<string, CachedInboundConversationEntry>();
  private readonly inboundConversationInFlight = new Map<string, Promise<OpenLarkConversationInfo>>();
  private readonly membersCache = new Map<string, CachedMembersEntry>();
  private emojiCatalogCache: CachedEmojiCatalogEntry | null = null;
  private emojiCatalogInFlight: Promise<CachedEmojiCatalogEntry> | null = null;
  private readonly completedRequests = new Map<string, IdempotencyRecord>();
  private readonly inFlightRequests = new Map<string, Promise<ImUserBridgeSendResponse>>();

  constructor(opts: BridgeEngineOptions) {
    this.settings = opts.settings;
    this.idCache = opts.idCache;
    this.registry = opts.registry ?? defaultSecretRegistry;
    this.statusTimeoutMs = opts.statusTimeoutMs ?? 2_200;
    this.statusReadyTtlMs = opts.statusCacheTtlMs ?? STATUS_READY_CACHE_TTL_MS;
    this.emojiCacheTtlMs = opts.emojiCacheTtlMs ?? EMOJI_CATALOG_TTL_MS;
    this.inboundEnrichBudgetMs = Math.max(0, opts.inboundEnrichBudgetMs ?? INBOUND_ENRICH_BUDGET_MS);
    this.now = opts.now ?? (() => Date.now());
    this.warn = opts.warn ?? (message => {
      process.stderr.write(`[plugin-open-lark] WARN ${message}\n`);
    });
    this.rebuildClient();
  }

  private rebuildClient(): void {
    this.statusCache = null;
    this.lastKnownUser = null;
    this.inboundSelfCache = null;
    this.inboundConversationCache.clear();
    this.inboundConversationInFlight.clear();
    this.membersCache.clear();
    this.emojiCatalogCache = null;
    this.emojiCatalogInFlight = null;
    if (this.settings.token && this.settings.config.openLark.baseUrl) {
      this.registry.register(this.settings.token);
      this.client = new OpenLarkClient({
        baseUrl: this.settings.config.openLark.baseUrl,
        token: this.settings.token,
        accountIndex: this.settings.config.openLark.accountIndex,
        registry: this.registry,
      });
    } else {
      this.client = null;
    }
  }

  updateSettings(next: LoadedPluginSettings): void {
    this.settings = next;
    this.rebuildClient();
  }

  getSettings(): LoadedPluginSettings {
    return this.settings;
  }

  private getNamespaceKey(): string {
    return makeCacheNamespaceKey(
      this.settings.config.openLark.baseUrl,
      this.settings.config.openLark.accountIndex,
    );
  }

  private requireClient(): OpenLarkClient {
    if (!this.client) {
      throw new BridgeProtocolError(
        503,
        'not_configured',
        'Open Lark bridge is not configured; set Base URL and Agent Token in plugin settings.',
      );
    }
    return this.client;
  }

  /**
   * Implements `GET /botmux/im-user-bridge/status`:
   * Calls Open Lark `GET /agent/v1/capabilities` and `GET /agent/v1/me` with short timeout
   * and lightweight TTL caching. Never leaks any token.
   */
  async getStatus(opts?: { bypassCache?: boolean }): Promise<ImUserBridgeStatusResponse> {
    const nowMs = this.now();
    if (!opts?.bypassCache && this.statusCache && this.statusCache.expiresAt > nowMs) {
      return this.statusCache.value;
    }

    const baseUrl = this.settings.config.openLark.baseUrl;
    const accountIndex = this.settings.config.openLark.accountIndex;
    const accountSuffix = accountIndex !== undefined ? ` (account #${accountIndex})` : '';

    if (!this.client || !this.settings.token) {
      const result: ImUserBridgeStatusResponse = {
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        reason: 'not_configured',
        user: null,
        capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES },
        detail: `Open Lark Agent Token is not configured for ${baseUrl}.`,
      };
      this.statusCache = { value: result, expiresAt: nowMs + STATUS_ERROR_CACHE_TTL_MS };
      return result;
    }

    try {
      const [capabilitiesRaw, me] = await Promise.all([
        this.client.getCapabilities({ timeoutMs: this.statusTimeoutMs }),
        this.client.getMe({ timeoutMs: this.statusTimeoutMs }),
      ]);

      if (!me.authenticated || !me.user) {
        const result: ImUserBridgeStatusResponse = {
          ok: true,
          platform: 'lark',
          ready: false,
          authenticated: false,
          reason: 'auth_expired',
          user: null,
          capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES },
          detail: `Open Lark user session at ${baseUrl}${accountSuffix} is not authenticated or has expired.`,
        };
        this.statusCache = { value: result, expiresAt: nowMs + STATUS_ERROR_CACHE_TTL_MS };
        return result;
      }

      this.lastKnownUser = me.user;
      const versionStr =
        typeof capabilitiesRaw.version === 'string' && capabilitiesRaw.version.trim()
          ? ` v${capabilitiesRaw.version.trim()}`
          : '';
      const result: ImUserBridgeStatusResponse = {
        ok: true,
        platform: 'lark',
        ready: true,
        authenticated: true,
        reason: null,
        user: me.user,
        capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES },
        detail: this.registry.redactString(
          `Connected to Open Lark${versionStr} at ${baseUrl}${accountSuffix}`,
        ),
      };
      this.statusCache = { value: result, expiresAt: nowMs + this.statusReadyTtlMs };
      return result;
    } catch (err) {
      const safeMessage = formatSafeError(err, this.registry);
      let reason: 'unreachable' | 'auth_expired' = 'unreachable';
      if (err instanceof OpenLarkHttpError && (err.status === 401 || err.status === 403)) {
        reason = 'auth_expired';
      } else if (err instanceof OpenLarkNetworkError) {
        reason = 'unreachable';
      }

      const result: ImUserBridgeStatusResponse = {
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        reason,
        user: null,
        capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES },
        detail: safeMessage,
      };
      this.statusCache = { value: result, expiresAt: nowMs + STATUS_ERROR_CACHE_TTL_MS };
      return result;
    }
  }

  private safeWarn(context: string, err?: unknown): void {
    try {
      const suffix = err === undefined ? '' : `: ${formatSafeError(err, this.registry)}`;
      this.warn(this.registry.redactString(`${context}${suffix}`));
    } catch {
      // Logging must never interrupt cursor progress or message delivery.
    }
  }

  private async getInboundSelf(client: OpenLarkClient): Promise<BridgeUserInfo> {
    const nowMs = this.now();
    if (this.inboundSelfCache && this.inboundSelfCache.expiresAt > nowMs) {
      return this.inboundSelfCache.value;
    }
    if (this.lastKnownUser) {
      this.inboundSelfCache = {
        value: this.lastKnownUser,
        expiresAt: nowMs + INBOUND_SELF_TTL_MS,
      };
      return this.lastKnownUser;
    }
    try {
      const me = await this.mapUpstreamErrors(() => client.getMe({ timeoutMs: 3_000 }));
      const user = me.authenticated ? me.user : null;
      if (!user) {
        throw new BridgeProtocolError(
          401,
          'auth_expired',
          'Open Lark account is not authenticated; inbound polling requires a non-empty self.id.',
        );
      }
      if (this.client === client) {
        this.lastKnownUser = user;
        this.inboundSelfCache = { value: user, expiresAt: nowMs + INBOUND_SELF_TTL_MS };
      }
      return user;
    } catch (err) {
      if (this.lastKnownUser) {
        this.safeWarn('Inbound self lookup degraded; using last known account', err);
        return this.lastKnownUser;
      }
      throw err;
    }
  }

  /**
   * Read routing metadata from the short-lived cache. This is ONLY a
   * non-authoritative fallback for display/routing fields; the external-scope
   * authorization decision must never reuse a cached `isExternal`/
   * `detailComplete` value (a group can gain an external member at any time).
   */
  private getCachedConversationRouting(
    nsKey: string,
    feedId: string,
  ): OpenLarkConversationInfo | undefined {
    const cached = this.inboundConversationCache.get(`${nsKey}:${feedId}`);
    if (!cached || cached.expiresAt <= this.now()) return undefined;
    const { isExternal: _isExternal, detailComplete: _detailComplete, ...routing } = cached.value;
    return routing;
  }

  private storeConversationRouting(cacheKey: string, info: OpenLarkConversationInfo): void {
    if (this.inboundConversationCache.size >= MAX_INBOUND_CONVERSATION_CACHE) {
      const oldest = this.inboundConversationCache.keys().next().value;
      if (oldest) this.inboundConversationCache.delete(oldest);
    }
    this.inboundConversationCache.set(cacheKey, {
      value: info,
      expiresAt: this.now() + INBOUND_CONVERSATION_TTL_MS,
    });
  }

  /**
   * Freshly fetch conversation detail for an inbound event. External scope is a
   * security authorization, so the 60s routing cache must not be served as
   * proof across polls; concurrent callers for the same feed share one
   * in-flight request within the engine.
   */
  private async fetchInboundConversationFresh(
    client: OpenLarkClient,
    nsKey: string,
    feedId: string,
    timeoutMs = 3_000,
  ): Promise<OpenLarkConversationInfo> {
    const cacheKey = `${nsKey}:${feedId}`;
    const inFlight = this.inboundConversationInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const request = (async () => {
      const info = await client.getConversation(feedId, { timeoutMs });
      this.storeConversationRouting(cacheKey, info);
      return info;
    })();
    this.inboundConversationInFlight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      if (this.inboundConversationInFlight.get(cacheKey) === request) {
        this.inboundConversationInFlight.delete(cacheKey);
      }
    }
  }

  private buildInboundEvent(
    change: OpenLarkMessageChange,
    self: ImUserBridgeSelf,
    conversation: OpenLarkConversationInfo,
    externalScopeConfirmed: boolean,
  ): ImUserBridgeInboundEvent {
    const message = change.message;
    const p2p =
      conversation.isP2p === true ||
      isDirectChatType(conversation.chatType) ||
      isDirectChatType(conversation.chatMode);
    const mode = conversation.chatMode?.trim().toLowerCase();
    const senderIdentity: ImUserBridgeIdentity = {
      ...(message.senderUserId ? { userId: message.senderUserId } : {}),
      ...(message.senderOpenId ? { openId: message.senderOpenId } : {}),
      ...(message.senderUnionId ? { unionId: message.senderUnionId } : {}),
      ...(message.senderName ? { name: message.senderName } : {}),
    };
    const mentions: ImUserBridgeInboundMention[] = message.mentions.map(mention => {
      const identity: ImUserBridgeIdentity = {
        ...(mention.userId ? { userId: mention.userId } : {}),
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.unionId ? { unionId: mention.unionId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
      };
      return {
        ...(mention.key ? { key: mention.key } : {}),
        ...identity,
        isSelf: mention.isSelf === true || sameIdentity(identity, self),
      };
    });
    return {
      eventId: message.messageId || change.changeId || '',
      platform: 'lark',
      providerMessageId: message.messageId,
      ...(message.openMessageId ? { openMessageId: message.openMessageId } : {}),
      chatId: conversation.openChatId ?? conversation.feedId,
      providerChatId: conversation.feedId,
      ...(conversation.openChatId ? { openChatId: conversation.openChatId } : {}),
      chatType: p2p ? 'p2p' : 'group',
      chatMode: p2p ? 'direct' : mode === 'topic' || mode === 'thread' ? 'topic' : 'group',
      ...(conversation.name ? { chatName: conversation.name } : {}),
      // Internal scope is only trusted when a complete GET conversation detail
      // was successfully parsed and contains no external marker. Any failed,
      // timed-out, budget-exhausted or partial metadata stays fail-closed.
      isExternal: externalScopeConfirmed ? conversation.isExternal === true : true,
      ...(message.rootMessageId ? { rootMessageId: message.rootMessageId } : {}),
      ...(message.parentMessageId ? { parentMessageId: message.parentMessageId } : {}),
      ...(message.threadId ? { threadId: message.threadId } : {}),
      sender: {
        ...senderIdentity,
        senderType: message.senderType ?? 'user',
        isSelf: message.isMine === true || sameIdentity(senderIdentity, self),
      },
      mentions,
      // Redact the FULL text before any length truncation so a registered
      // secret straddling the 8000 boundary cannot leave a matchable prefix.
      // Then strip forbidden controls and cap at 8000 UTF-16 units
      // (surrogate-safe) so a poison-pill text cannot fail the whole poll.
      text: sanitizeInboundEventText(this.registry.redactString(message.text ?? '')),
      hasAttachments: message.hasAttachments,
      createdAtMs: message.createTimeMs ?? this.now(),
    };
  }

  private async enrichInboundChange(
    client: OpenLarkClient,
    nsKey: string,
    change: OpenLarkMessageChange,
    self: ImUserBridgeSelf,
    deadline: number,
    telemetry: InboundItemTelemetry,
  ): Promise<ImUserBridgeInboundEvent | null> {
    // Capture explicit external evidence from the ORIGINAL inline change before
    // any message-detail merge: mergeInboundMessages spreads the detail's
    // conversation last, so a detail's sparse-synthesized `isExternal:false`
    // could otherwise overwrite an inline `isExternal:true`.
    const originalInlineExternalEvidence = change.message.conversation?.isExternal === true;
    let message = change.message;
    const needsDetail = !message.hasFullContent ||
      (message.text?.includes('@') && message.mentions.length === 0);
    if (needsDetail && Date.now() < deadline) {
      try {
        const detail = await client.getMessageForInbound(message.messageId, {
          timeoutMs: Math.max(1, Math.min(2_000, deadline - Date.now())),
        });
        if (detail) {
          message = mergeInboundMessages(message, detail);
        } else {
          telemetry.degraded = true;
          telemetry.detailDegraded = true;
          this.safeWarn(`Inbound message ${message.messageId} detail enrichment returned no parseable message`);
        }
      } catch (err) {
        telemetry.degraded = true;
        telemetry.detailDegraded = true;
        this.safeWarn(`Inbound message ${message.messageId} detail enrichment degraded`, err);
      }
    } else if (needsDetail) {
      telemetry.degraded = true;
      telemetry.budgetExhausted = true;
    }
    if (message.isSystem || message.isRemoved) return null;
    const feedId = message.feedId ?? message.conversation?.feedId;
    if (!feedId) {
      telemetry.dropped = true;
      telemetry.missingFeedId = true;
      this.safeWarn(`Inbound message ${message.messageId} skipped: missing provider chat ID`);
      return null;
    }
    // A thin items=0 envelope without a usable detail must never become a blank user message.
    if (!message.text && !message.hasAttachments && message.mentions.length === 0) {
      telemetry.dropped = true;
      telemetry.emptyEnvelope = true;
      return null;
    }
    change = { ...change, message };
    // Monotonic external evidence: the ORIGINAL inline flag (captured before
    // merge) plus any explicit true that survived the detail merge. A sparse
    // synthesized false from the detail must never downgrade either.
    const inlineExternalEvidence =
      originalInlineExternalEvidence || message.conversation?.isExternal === true;
    // The 60s cache contributes routing fields only, never the authorization.
    const cachedRouting = this.getCachedConversationRouting(nsKey, feedId);
    let conversation: OpenLarkConversationInfo = {
      ...cachedRouting,
      ...message.conversation,
      feedId,
    };
    // Only a freshly fetched, shape-complete conversation detail may resolve
    // the sparse external flags to "internal". Failure/timeout/budget/partial
    // all leave this false so buildInboundEvent stays fail-closed.
    let externalScopeConfirmed = false;
    let freshExternalEvidence = false;
    if (Date.now() < deadline) {
      try {
        const detail = await this.fetchInboundConversationFresh(
          client,
          nsKey,
          feedId,
          Math.max(1, Math.min(3_000, deadline - Date.now())),
        );
        freshExternalEvidence = detail.isExternal === true;
        conversation = {
          ...conversation,
          ...detail,
        };
        externalScopeConfirmed = detail.detailComplete === true;
      } catch (err) {
        telemetry.degraded = true;
        telemetry.conversationDegraded = true;
        this.safeWarn(`Inbound conversation ${feedId} metadata enrichment degraded`, err);
      }
    } else {
      telemetry.degraded = true;
      telemetry.budgetExhausted = true;
    }
    if (inlineExternalEvidence || freshExternalEvidence) {
      // Monotonic OR across every source; never let a synthesized false win.
      conversation = { ...conversation, isExternal: true };
    }
    if (conversation.openChatId) {
      try {
        const existing = await this.idCache.getChatMapping(nsKey, conversation.openChatId);
        if (existing?.feedId !== feedId) {
          await this.idCache.setChatMapping(nsKey, conversation.openChatId, {
            feedId,
            ...(conversation.chatType ? { chatType: conversation.chatType } : {}),
            ...(conversation.isP2p !== undefined ? { isP2p: conversation.isP2p } : {}),
          });
        }
      } catch (err) {
        telemetry.degraded = true;
        telemetry.cacheDegraded = true;
        this.safeWarn(`Inbound conversation ${feedId} mapping cache degraded`, err);
      }
    }
    return this.buildInboundEvent(change, self, conversation, externalScopeConfirmed);
  }

  /** Implements POST /botmux/im-user-bridge/inbound/poll using strictly read-only GETs. */
  async pollInbound(req: ImUserBridgeInboundPollRequest): Promise<ImUserBridgeInboundPollResponse> {
    if (req.platform !== 'lark') {
      throw new BridgeProtocolError(400, 'unsupported_platform', 'platform must be "lark".');
    }
    if (req.sessionId !== undefined && typeof req.sessionId !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_session', 'sessionId must be a string.');
    }
    if (req.sessionId && (req.sessionId.length > 512 || /[\x00-\x1f\x7f]/.test(req.sessionId))) {
      throw new BridgeProtocolError(400, 'invalid_session', 'sessionId is too long or contains control characters.');
    }
    if (req.cursor !== undefined && typeof req.cursor !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_cursor', 'cursor must be a string.');
    }
    if (req.since !== undefined && typeof req.since !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_since', 'since must be "now" or an opaque cursor string.');
    }
    const cursorAlias = req.cursor?.trim() || undefined;
    const sinceCursor = req.since?.trim() || undefined;
    for (const [code, value] of [['invalid_since', sinceCursor], ['invalid_cursor', cursorAlias]] as const) {
      if (value && (value.length > 4_096 || /[\x00-\x1f\x7f]/.test(value))) {
        throw new BridgeProtocolError(400, code, 'Poll cursor is too long or contains control characters.');
      }
    }
    const since = sinceCursor ?? cursorAlias ?? 'now';
    if (req.waitSec !== undefined && (typeof req.waitSec !== 'number' || !Number.isFinite(req.waitSec))) {
      throw new BridgeProtocolError(400, 'invalid_wait', 'waitSec must be a finite number.');
    }
    if (req.limit !== undefined && (typeof req.limit !== 'number' || !Number.isFinite(req.limit))) {
      throw new BridgeProtocolError(400, 'invalid_limit', 'limit must be a finite number.');
    }
    const waitSec = clampInboundWaitSec(req.waitSec);
    const limit = clampInboundLimit(req.limit);
    const client = this.requireClient();
    const nsKey = this.getNamespaceKey();
    const self = toSelfInfo(await this.getInboundSelf(client));
    if (!self.id.trim()) {
      throw new BridgeProtocolError(503, 'self_unavailable', 'Open Lark did not provide a non-empty self.id.');
    }
    const pollStartedAt = Date.now();
    // Outer wall-clock cap matching Core's `wait + 10s` gateway timeout. Each
    // window gets its OWN enrichment budget after its own `/changes` returns;
    // this outer cap only bounds the cumulative time across shrink re-reads.
    const outerDeadline = pollStartedAt + waitSec * 1_000 + INBOUND_POLL_TOTAL_GRACE_MS;

    // Byte-budget aware paging. A page of max-length CJK texts can cross Core's
    // 1 MiB response cap once the `messages` + `events` aliases are both
    // serialized. On overflow we re-read the SAME `since` with a halved limit;
    // the returned cursor belongs to that smaller page, so no unreturned
    // message is skipped and the cursor is never pushed past them.
    let activeLimit = limit;
    let window = await this.pollInboundWindow({
      client,
      nsKey,
      self,
      since,
      waitSec,
      limit: activeLimit,
      outerDeadline,
    });
    let built = this.buildInboundPollResponse(window.polled, self, window.events);
    let bodyBytes = measureJsonBytes(built.response);
    let shrinkAttempts = 0;
    while (
      bodyBytes > INBOUND_RESPONSE_BUDGET_BYTES &&
      window.events.length > 1 &&
      activeLimit > 1 &&
      shrinkAttempts < 8 &&
      Date.now() + INBOUND_SHRINK_MIN_REMAINING_MS < outerDeadline
    ) {
      activeLimit = shrinkPollLimit(activeLimit);
      shrinkAttempts += 1;
      window = await this.pollInboundWindow({
        client,
        nsKey,
        self,
        since,
        waitSec: 0,
        limit: activeLimit,
        outerDeadline,
      });
      built = this.buildInboundPollResponse(window.polled, self, window.events);
      bodyBytes = measureJsonBytes(built.response);
    }
    // Last-resort fit for a single batch carrying extreme metadata/text.
    if (bodyBytes > INBOUND_RESPONSE_BUDGET_BYTES) {
      const fitted = fitEventsToByteBudget(
        built.safeEvents,
        INBOUND_RESPONSE_BUDGET_BYTES,
        candidateEvents =>
          measureJsonBytes({ ...built.response, events: candidateEvents, messages: candidateEvents }),
      );
      built = this.buildInboundPollResponse(window.polled, self, fitted);
      bodyBytes = measureJsonBytes(built.response);
      if (bodyBytes > INBOUND_RESPONSE_MAX_BYTES) {
        this.safeWarn(`Inbound poll response still exceeds ${INBOUND_RESPONSE_MAX_BYTES} bytes after budget fit`);
      }
    }

    const mapped = window.mapped;
    const count = (selector: (telemetry: InboundItemTelemetry) => boolean) =>
      mapped.filter(item => selector(item.telemetry)).length;
    const events = window.events;
    const dropped = window.polled.telemetry.parseNull + count(item => item.dropped);
    const degraded = count(item => item.degraded);
    if (dropped > 0 || degraded > 0 || shrinkAttempts > 0) {
      this.safeWarn(JSON.stringify({
        event: 'inbound_poll',
        level: 'warn',
        received: window.polled.telemetry.received,
        returned: events.length,
        dropped,
        degraded,
        parseNull: window.polled.telemetry.parseNull,
        missingFeedId: count(item => item.missingFeedId),
        emptyEnvelope: count(item => item.emptyEnvelope),
        filteredSystem: window.polled.telemetry.filteredSystem,
        filteredRemoved: window.polled.telemetry.filteredRemoved,
        detailDegraded: count(item => item.detailDegraded),
        conversationDegraded: count(item => item.conversationDegraded),
        cacheDegraded: count(item => item.cacheDegraded),
        budgetExhausted: count(item => item.budgetExhausted),
        errors: count(item => item.error),
        byteShrinkAttempts: shrinkAttempts,
        responseBytes: bodyBytes,
        enrichBudgetMs: this.inboundEnrichBudgetMs,
        pollElapsedMs: Date.now() - pollStartedAt,
      }));
    }
    return built.response;
  }

  /**
   * Pull one changes page and enrich every change into inbound events. The
   * enrichment budget is created ONLY after the long-poll `/changes` returns,
   * so a wait of up to `waitSec` does not consume the enrichment budget; each
   * window (first pull and every shrink re-read) gets an independent budget,
   * clamped by the shared outer wall-clock cap.
   */
  private async pollInboundWindow(args: {
    client: OpenLarkClient;
    nsKey: string;
    self: ImUserBridgeSelf;
    since: string;
    waitSec: number;
    limit: number;
    outerDeadline: number;
  }): Promise<{
    polled: Awaited<ReturnType<OpenLarkClient['pollMessageChanges']>>;
    mapped: Array<{ event: ImUserBridgeInboundEvent | null; telemetry: InboundItemTelemetry }>;
    events: ImUserBridgeInboundEvent[];
  }> {
    const { client, nsKey, self, since, waitSec, limit, outerDeadline } = args;
    const polled = await this.mapUpstreamErrors(() =>
      client.pollMessageChanges({ since, waitSec, limit, items: 0 }),
    );
    const windowDeadline = Date.now() + this.inboundEnrichBudgetMs;
    const deadline = Math.min(windowDeadline, outerDeadline);
    const mapped = await mapWithConcurrency(
      polled.changes,
      INBOUND_ENRICH_CONCURRENCY,
      async change => {
        const telemetry = createInboundItemTelemetry();
        try {
          const event = await this.enrichInboundChange(
            client,
            nsKey,
            change,
            self,
            deadline,
            telemetry,
          );
          return { event, telemetry };
        } catch (err) {
          telemetry.dropped = true;
          telemetry.degraded = true;
          telemetry.error = true;
          this.safeWarn(`Inbound message ${change.message.messageId} enrichment degraded`, err);
          return { event: null, telemetry };
        }
      },
    );
    const events = mapped
      .map(item => item.event)
      .filter((event): event is ImUserBridgeInboundEvent => event !== null);
    return { polled, mapped, events };
  }

  /** Redact the envelope and enforce the per-event text contract on both aliases. */
  private buildInboundPollResponse(
    polled: Awaited<ReturnType<OpenLarkClient['pollMessageChanges']>>,
    self: ImUserBridgeSelf,
    events: ImUserBridgeInboundEvent[],
  ): { response: ImUserBridgeInboundPollResponse; safeEvents: ImUserBridgeInboundEvent[] } {
    const redacted = this.registry.redactUnknown({
      ok: true,
      cursor: polled.cursor,
      more: polled.more,
      self,
      events,
    }) as Omit<ImUserBridgeInboundPollResponse, 'messages'>;
    // Redaction can in principle replace text with a longer token; re-apply the
    // protocol text contract to the exact bytes that leave the plugin.
    const safeEvents = (redacted.events ?? []).map(event => ({
      ...event,
      text: sanitizeInboundEventText(event.text),
    }));
    const response = { ...redacted, events: safeEvents, messages: safeEvents } as ImUserBridgeInboundPollResponse;
    return { response, safeEvents };
  }

  /**
   * Resolves an `oc_...` openChatId (or numeric feedId passthrough) into numeric feedId + metadata.
   */
  async resolveConversation(chatId: string): Promise<OpenLarkConversationInfo> {
    const trimmed = chatId.trim();
    if (!trimmed) {
      throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId is required');
    }
    if (isOpenLarkProviderMessageId(trimmed)) {
      return { feedId: trimmed };
    }

    const nsKey = this.getNamespaceKey();
    const cached = await this.idCache.getChatMapping(nsKey, trimmed);
    if (cached) {
      return {
        feedId: cached.feedId,
        openChatId: trimmed,
        ...(cached.chatType ? { chatType: cached.chatType } : {}),
        ...(cached.isP2p !== undefined ? { isP2p: cached.isP2p } : {}),
      };
    }

    const client = this.requireClient();
    const info = await this.mapUpstreamErrors(() => client.resolveOpenChat(trimmed));
    await this.idCache.setChatMapping(nsKey, trimmed, {
      feedId: info.feedId,
      chatType: info.chatType,
      isP2p: info.isP2p,
    });
    return info;
  }

  /**
   * Read-only member autocomplete. Query search uses GET and never invokes read-position APIs.
   */
  async getMembers(req: ImUserBridgeMembersRequest): Promise<ImUserBridgeMembersResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') {
      throw new BridgeProtocolError(400, 'unsupported_platform', 'Only platform "lark" is supported.');
    }
    if (typeof req.chatId !== 'string' || !req.chatId.trim()) {
      throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId is required');
    }
    if (req.q !== undefined && typeof req.q !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_request', 'q must be a string');
    }
    if (
      req.limit !== undefined &&
      (typeof req.limit !== 'number' || !Number.isFinite(req.limit))
    ) {
      throw new BridgeProtocolError(400, 'invalid_request', 'limit must be a finite number');
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(req.limit ?? 50)));
    const q = req.q?.trim() ?? '';
    const chatInfo = await this.resolveConversation(req.chatId);
    const client = this.requireClient();
    const result = await this.mapUpstreamErrors(() =>
      client.listMembers(chatInfo.feedId, { limit, ...(q ? { q } : {}) }),
    );
    const isP2p =
      isDirectChatType(req.chatType) ||
      isDirectChatType(chatInfo.chatType) ||
      chatInfo.isP2p === true;
    return {
      ok: true,
      platform: 'lark',
      members: result.members.map(member => {
        const userType = (member.userType ?? '').toLowerCase();
        return {
          id: member.userId,
          name: member.name,
          ...(member.enName ? { enName: member.enName } : {}),
          ...(member.pinyin ? { pinyin: member.pinyin } : {}),
          kind: userType === 'agent' || userType === 'bot' ? 'bot' : 'user',
        };
      }),
      supportsMentionAll: !isP2p,
    };
  }

  private async loadEmojiCatalog(): Promise<CachedEmojiCatalogEntry> {
    const cached = this.emojiCatalogCache;
    if (cached && cached.expiresAt > this.now()) return cached;
    if (this.emojiCatalogInFlight) return this.emojiCatalogInFlight;

    const client = this.requireClient();
    const request = (async (): Promise<CachedEmojiCatalogEntry> => {
      const catalog = await this.mapUpstreamErrors(() => client.getEmojiCatalog());
      const resourceKeys = new Map<string, string>();
      const emojis = catalog.items.map((item: OpenLarkEmojiCatalogItem) => {
        if (item.iconKey && item.resourceKey) {
          resourceKeys.set(item.iconKey, item.resourceKey);
        }
        return {
          key: item.key,
          label: item.label,
          ...(item.iconKey ? { iconKey: item.iconKey } : {}),
          ...(item.skinKeys ? { skinKeys: [...item.skinKeys] } : {}),
        };
      });
      const entry: CachedEmojiCatalogEntry = {
        response: {
          ok: true,
          platform: 'lark',
          emojis,
          groups: catalog.groups.map(group => ({ id: group.id, keys: [...group.keys] })),
        },
        resourceKeys,
        expiresAt: this.now() + this.emojiCacheTtlMs,
      };
      // A settings reload may have switched account while this request was in flight.
      if (this.client === client) this.emojiCatalogCache = entry;
      return entry;
    })();
    this.emojiCatalogInFlight = request;
    try {
      return await request;
    } finally {
      if (this.emojiCatalogInFlight === request) this.emojiCatalogInFlight = null;
    }
  }

  async getEmojis(): Promise<ImUserBridgeEmojiCatalogResponse> {
    return (await this.loadEmojiCatalog()).response;
  }

  async getEmojiMedia(iconKey: string): Promise<{ bytes: Buffer; contentType: string }> {
    if (!EMOJI_MEDIA_KEY_RE.test(iconKey) || iconKey.includes('..')) {
      throw new BridgeProtocolError(400, 'invalid_media_key', 'Invalid emoji media key.');
    }
    const catalog = await this.loadEmojiCatalog();
    const resourceKey = catalog.resourceKeys.get(iconKey);
    if (!resourceKey) {
      throw new BridgeProtocolError(404, 'emoji_media_not_found', 'Emoji media key is not allowlisted.');
    }
    const client = this.requireClient();
    return this.mapUpstreamErrors(() => client.getEmojiMedia(resourceKey));
  }

  /**
   * Resolves an `om_...` openMessageId (or numeric messageId) into a numeric messageId:
   * 1. Direct numeric passthrough
   * 2. Persistent local cache lookup
   * 3. Optional read-only `GET /agent/v1/messages/open-message/:openMessageId` probe
   * 4. Anchor matching via strictly read-only `GET /agent/v1/conversations/:feedId/messages?tail=1&limit=100`
   *    (paginating backwards up to MAX_ANCHOR_SCAN_PAGES, never calling any mark-read endpoint)
   */
  async resolveMessageId(opts: {
    messageId?: string;
    feedId?: string;
    anchor?: MessageAnchor;
  }): Promise<string | null> {
    const rawId = opts.messageId?.trim() || opts.anchor?.openMessageId?.trim() || '';
    if (rawId && isOpenLarkProviderMessageId(rawId)) {
      return rawId;
    }

    const nsKey = this.getNamespaceKey();
    if (rawId) {
      const cached = await this.idCache.getMessageMapping(nsKey, rawId);
      if (cached && (!opts.feedId || !cached.feedId || cached.feedId === opts.feedId)) {
        return cached.messageId;
      }
    }

    const client = this.requireClient();

    // Optional read-only direct lookup route
    if (rawId) {
      const direct = await this.mapUpstreamErrors(() =>
        client.tryResolveOpenMessage(rawId, { feedId: opts.feedId }),
      );
      if (direct && (!opts.feedId || !direct.feedId || direct.feedId === opts.feedId)) {
        await this.idCache.setMessageMapping(nsKey, rawId, {
          messageId: direct.messageId,
          feedId: direct.feedId ?? opts.feedId,
        });
        return direct.messageId;
      }
    }

    // Anchor scan on strictly read-only message listing
    if (!opts.feedId || (!opts.anchor && !rawId)) {
      return null;
    }

    const matchAndCache = async (
      candidates: readonly OpenLarkMessageItem[],
    ): Promise<OpenLarkMessageItem | null> => {
      const inConversation = mergeMessageCandidates(candidates).filter(
        message => !message.feedId || message.feedId === opts.feedId,
      );
      const matched = findBestAnchorMatch(inConversation, {
        openMessageId: rawId || undefined,
        anchor: opts.anchor,
      });
      if (matched && rawId) {
        await this.idCache.setMessageMapping(nsKey, rawId, {
          messageId: matched.messageId,
          feedId: opts.feedId,
        });
      }
      return matched;
    };

    const seenPageSignatures = new Set<string>();
    let cursor: string | undefined;
    let before: string | undefined;
    let beforePosition: string | undefined;

    for (let page = 0; page < MAX_ANCHOR_SCAN_PAGES; page++) {
      const listed = await this.mapUpstreamErrors(() =>
        client.listMessages(opts.feedId!, {
          tail: page === 0,
          limit: 100,
          cursor,
          before,
          beforePosition,
        }),
      );

      if (listed.messages.length === 0) break;

      const sig = `${listed.messages[0]?.messageId ?? ''}:${listed.messages[listed.messages.length - 1]?.messageId ?? ''}:${listed.messages.length}`;
      if (seenPageSignatures.has(sig)) break;
      seenPageSignatures.add(sig);

      const matched = await matchAndCache(listed.messages);
      if (matched) return matched.messageId;

      if (!listed.hasMore || isPageOlderThanAnchor(listed.messages, opts.anchor)) {
        break;
      }

      if (listed.beforePosition) {
        beforePosition = listed.beforePosition;
        cursor = undefined;
        before = undefined;
      } else if (listed.nextCursor) {
        cursor = listed.nextCursor;
        before = undefined;
        beforePosition = undefined;
      } else if (listed.before) {
        before = listed.before;
        cursor = undefined;
        beforePosition = undefined;
      } else {
        // Bounded compatibility fallback when a server omits all cursor fields.
        const oldest = listed.messages.reduce((min, item) => {
          if (item.createTimeMs !== undefined && min.createTimeMs !== undefined) {
            return item.createTimeMs < min.createTimeMs ? item : min;
          }
          return BigInt(item.messageId) < BigInt(min.messageId) ? item : min;
        }, listed.messages[0]!);
        if (oldest.position !== undefined) {
          beforePosition = String(oldest.position);
          before = undefined;
        } else {
          before = oldest.messageId;
          beforePosition = undefined;
        }
        cursor = undefined;
      }
    }

    // Deep-history fallback uses read-only search routes only. POST /search/page is
    // a read operation; no read-position, unread, or mark-read route is ever called.
    const anchorTimeMs = normalizeAnchorTimeMs(opts.anchor);
    const anchorText = (opts.anchor?.textSnippet ?? opts.anchor?.text ?? '').trim();
    let searchCandidates: OpenLarkMessageItem[] = [];
    const trySearch = async (search: () => Promise<OpenLarkMessageItem[]>) => {
      try {
        return await this.mapUpstreamErrors(search);
      } catch (err) {
        if (
          err instanceof BridgeProtocolError &&
          [400, 404, 405, 422, 501].includes(err.status)
        ) {
          return [];
        }
        throw err;
      }
    };

    if (anchorTimeMs !== undefined) {
      const startTime = Math.max(0, Math.floor(anchorTimeMs / 1000) - ANCHOR_SEARCH_WINDOW_SECONDS);
      const endTime = Math.ceil(anchorTimeMs / 1000) + ANCHOR_SEARCH_WINDOW_SECONDS;
      const found = await trySearch(() =>
        client.searchMessagesPage(opts.feedId!, {
          query: '',
          startTime,
          endTime,
          allHistory: true,
          limit: 50,
          timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
        }),
      );
      searchCandidates = mergeMessageCandidates(searchCandidates, found);
      const matched = await matchAndCache(searchCandidates);
      if (matched) return matched.messageId;
    }

    if (anchorText) {
      const inChat = await trySearch(() =>
        client.searchInChat(opts.feedId!, anchorText, {
          limit: 30,
          timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
        }),
      );
      searchCandidates = mergeMessageCandidates(searchCandidates, inChat);
      let matched = await matchAndCache(searchCandidates);
      if (matched) return matched.messageId;

      const stored = await trySearch(() =>
        client.searchStored(opts.feedId!, anchorText, {
          limit: 50,
          timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
        }),
      );
      searchCandidates = mergeMessageCandidates(searchCandidates, stored);
      matched = await matchAndCache(searchCandidates);
      if (matched) return matched.messageId;
    }

    const needsHydration = searchCandidates
      .filter(message =>
        Boolean(
          (anchorText && !message.text) ||
            (anchorTimeMs !== undefined && message.createTimeMs === undefined) ||
            ((opts.anchor?.senderName || opts.anchor?.senderId || opts.anchor?.senderOpenId) &&
              !message.senderName && !message.senderId && !message.senderOpenId),
        ),
      )
      .sort((a, b) => {
        if (anchorTimeMs === undefined) return 0;
        return (
          Math.abs((a.createTimeMs ?? anchorTimeMs) - anchorTimeMs) -
          Math.abs((b.createTimeMs ?? anchorTimeMs) - anchorTimeMs)
        );
      })
      .slice(0, MAX_SEARCH_HYDRATIONS);
    if (needsHydration.length > 0) {
      const hydrated = await Promise.all(
        needsHydration.map(message =>
          client
            .getMessageForResolution(message.messageId, {
              timeoutMs: HYDRATION_REQUEST_TIMEOUT_MS,
            })
            .catch(() => null),
        ),
      );
      const matched = await matchAndCache(
        mergeMessageCandidates(
          searchCandidates,
          hydrated.filter((m): m is OpenLarkMessageItem => m !== null),
        ),
      );
      if (matched) return matched.messageId;
    }

    return null;
  }

  private async getConversationMembersCached(
    feedId: string,
    opts?: { bypassCache?: boolean },
  ): Promise<OpenLarkMemberItem[]> {
    const cacheKey = `${this.getNamespaceKey()}:${feedId}`;
    const nowMs = this.now();
    if (!opts?.bypassCache) {
      const existing = this.membersCache.get(cacheKey);
      if (existing && existing.expiresAt > nowMs) {
        return existing.members;
      }
    }

    const client = this.requireClient();
    const collected: OpenLarkMemberItem[] = [];
    const seenIds = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MEMBER_SCAN_PAGES; page++) {
      const res = await this.mapUpstreamErrors(() =>
        client.listMembers(feedId, { limit: 50, cursor }),
      );
      for (const m of res.members) {
        if (!seenIds.has(m.userId)) {
          seenIds.add(m.userId);
          collected.push(m);
        }
      }
      if (!res.hasMore || !res.nextCursor || res.members.length === 0) break;
      cursor = res.nextCursor;
    }

    // Enforce bounded cache size
    if (this.membersCache.size >= MAX_MEMBER_CACHE_CHATS) {
      const oldestKey = this.membersCache.keys().next().value;
      if (oldestKey) this.membersCache.delete(oldestKey);
    }
    this.membersCache.set(cacheKey, {
      members: collected,
      expiresAt: nowMs + MEMBER_CACHE_TTL_MS,
    });
    return collected;
  }

  private async buildMentionsAndText(opts: {
    feedId: string;
    chatInfo: OpenLarkConversationInfo;
    chatType?: string;
    mentionBot?: MentionBotConfig;
    text: string;
  }): Promise<{ text: string; mentions: OpenLarkMention[] }> {
    const mentionBot = opts.mentionBot;
    if (!mentionBot || mentionBot.enabled !== true) {
      return { text: opts.text, mentions: [] };
    }

    // Skip @Bot in 1-on-1 direct/P2P chats where Lark routes directly without @
    if (
      mentionBot.isDirectMessage === true ||
      isDirectChatType(opts.chatType) ||
      opts.chatInfo.isP2p === true ||
      isDirectChatType(opts.chatInfo.chatType)
    ) {
      return { text: opts.text, mentions: [] };
    }

    // Direct numeric botUserId supplied by caller
    if (mentionBot.botUserId && isOpenLarkProviderMessageId(mentionBot.botUserId.trim())) {
      return applyBotMentionPrefix(opts.text, {
        userId: mentionBot.botUserId.trim(),
        name: mentionBot.botName?.trim() || 'Bot',
      });
    }

    let members = await this.getConversationMembersCached(opts.feedId);
    let matched = pickTargetBotMember(members, mentionBot);

    // If cached member list missed, refresh once in case bot was recently added to the group
    if (!matched) {
      members = await this.getConversationMembersCached(opts.feedId, { bypassCache: true });
      matched = pickTargetBotMember(members, mentionBot);
    }

    if (!matched) {
      return { text: opts.text, mentions: [] };
    }

    return applyBotMentionPrefix(opts.text, {
      userId: matched.userId,
      name: matched.name || mentionBot.botName?.trim() || 'Bot',
    });
  }

  private pruneIdempotencyCache(): void {
    const nowMs = this.now();
    for (const [key, entry] of this.completedRequests.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.completedRequests.delete(key);
      }
    }
    while (this.completedRequests.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.completedRequests.keys().next().value;
      if (!oldest) break;
      this.completedRequests.delete(oldest);
    }
  }

  private deriveClientId(seed: string, operation: string): string {
    return deriveStableClientId(seed, operation);
  }

  private async sendRichMessage(opts: {
    client: OpenLarkClient;
    feedId: string;
    scope: 'chat' | 'thread';
    rootMessageId: string | null;
    replyToMessageId?: string;
    text: string;
    mentions: OpenLarkMention[];
    editorType: ImUserBridgeEditorType;
    title?: string;
    emojis: ImUserBridgeEmoji[];
    images?: OpenLarkImageReference[];
    clientId: string;
  }): Promise<SendMessageResult> {
    const payload = {
      text: opts.text,
      mentions: opts.mentions,
      editorType: opts.editorType,
      clientId: opts.clientId,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.emojis.length ? { emojis: opts.emojis } : {}),
      ...(opts.images?.length ? { images: opts.images } : {}),
    };
    if (opts.scope === 'thread') {
      return opts.client.sendMessageReply(opts.replyToMessageId ?? opts.rootMessageId!, {
        ...payload,
        replyMode: 'thread',
      });
    }
    if (opts.replyToMessageId) {
      return opts.client.sendMessageReply(opts.replyToMessageId, {
        ...payload,
        replyMode: 'direct',
      });
    }
    return opts.client.sendChatMessage(opts.feedId, payload);
  }

  private async sendResolvedContent(opts: {
    client: OpenLarkClient;
    feedId: string;
    scope: 'chat' | 'thread';
    rootMessageId: string | null;
    replyToMessageId?: string;
    text: string;
    mentions: OpenLarkMention[];
    editorType?: ImUserBridgeEditorType;
    title?: string;
    emojis: ImUserBridgeEmoji[];
    attachments: ValidatedImUserBridgeAttachment[];
    clientIdSeed: string;
  }): Promise<{ primary: SendMessageResult; all: SendMessageResult[] }> {
    const files = opts.attachments.filter(attachment => attachment.kind === 'file');
    const images = opts.attachments.filter(attachment => attachment.kind === 'image');
    const results: SendMessageResult[] = [];

    for (let index = 0; index < files.length; index++) {
      const file = files[index]!;
      results.push(
        await opts.client.sendConversationFile(opts.feedId, {
          clientId: this.deriveClientId(opts.clientIdSeed, `file-${index + 1}`),
          name: file.name,
          mimeType: file.mimeType,
          bytes: file.bytes,
          ...(opts.replyToMessageId || opts.scope === 'thread'
            ? { replyTo: opts.replyToMessageId ?? opts.rootMessageId! }
            : {}),
          ...(opts.scope === 'thread' ? { threadRootId: opts.rootMessageId! } : {}),
        }),
      );
    }

    const inlineImages = images.filter(image =>
      Boolean(
        image.inlineId &&
        opts.text.includes(`${INLINE_IMAGE_MARKER}${image.inlineId}${INLINE_IMAGE_MARKER}`),
      ),
    );
    const hasInlineImages = inlineImages.length > 0;
    const title = opts.title && (
      opts.editorType === 'rich' ||
      opts.editorType === 'markdown' ||
      opts.editorType === 'post' ||
      hasInlineImages
    ) ? opts.title : undefined;
    const editorType: ImUserBridgeEditorType = hasInlineImages
      ? opts.editorType === 'markdown'
        ? 'markdown'
        : title
          ? 'post'
          : opts.editorType === 'post' ? 'post' : 'rich'
      : opts.editorType ?? 'rich';
    const hasTextOrMention = Boolean(opts.text.trim() || opts.mentions.length > 0 || title);
    const useDirectSingleImage = images.length === 1 && !hasTextOrMention && !hasInlineImages;
    if (useDirectSingleImage) {
      const image = images[0]!;
      results.push(
        await opts.client.sendConversationImage(opts.feedId, {
          data: image.dataBase64,
          mimeType: image.mimeType,
          name: image.name,
          clientId: this.deriveClientId(opts.clientIdSeed, 'image-direct'),
          ...(opts.replyToMessageId || opts.scope === 'thread'
            ? { replyTo: opts.replyToMessageId ?? opts.rootMessageId! }
            : {}),
          ...(opts.replyToMessageId || opts.scope === 'thread'
            ? { replyMode: opts.scope === 'thread' ? 'thread' as const : 'direct' as const }
            : {}),
        }),
      );
    } else if (images.length > 0 || hasTextOrMention) {
      const imageReferences: OpenLarkImageReference[] = [];
      const placeholders: string[] = [];
      const usedImageIds = new Set(images.map(image => image.inlineId).filter((id): id is string => Boolean(id)));
      for (let index = 0; index < images.length; index++) {
        const image = images[index]!;
        const inlineMarker = image.inlineId
          ? `${INLINE_IMAGE_MARKER}${image.inlineId}${INLINE_IMAGE_MARKER}`
          : '';
        const isInline = Boolean(inlineMarker && opts.text.includes(inlineMarker));
        let id: string;
        if (isInline) {
          id = image.inlineId!;
        } else {
          let collision = 0;
          do {
            id = this.deriveClientId(
              opts.clientIdSeed,
              `image-reference-${index + 1}${collision ? `-${collision}` : ''}`,
            );
            collision += 1;
          } while (usedImageIds.has(id));
          usedImageIds.add(id);
        }
        const key = await opts.client.uploadImage({
          clientId: this.deriveClientId(opts.clientIdSeed, `image-upload-${index + 1}`),
          data: image.dataBase64,
          mimeType: image.mimeType,
          name: image.name,
        });
        imageReferences.push({
          id,
          key,
          name: image.name,
          ...(image.width !== undefined ? { width: image.width } : {}),
          ...(image.height !== undefined ? { height: image.height } : {}),
        });
        if (!isInline) placeholders.push(`${INLINE_IMAGE_MARKER}${id}${INLINE_IMAGE_MARKER}`);
      }
      const richText = [opts.text.trim() ? opts.text : '', placeholders.join('\n')]
        .filter(part => part.length > 0)
        .join('\n');
      results.push(
        await this.sendRichMessage({
          client: opts.client,
          feedId: opts.feedId,
          scope: opts.scope,
          rootMessageId: opts.rootMessageId,
          replyToMessageId: opts.replyToMessageId,
          text: richText,
          mentions: opts.mentions,
          editorType,
          ...(title ? { title } : {}),
          emojis: opts.emojis,
          images: imageReferences,
          clientId: this.deriveClientId(opts.clientIdSeed, 'rich-message'),
        }),
      );
    }

    const primary = results[0];
    if (!primary) {
      throw new BridgeProtocolError(400, 'invalid_request', 'No message content was supplied.');
    }
    return { primary, all: results };
  }

  /**
   * Implements `POST /botmux/im-user-bridge/send`:
   * - Validates payload & enforces clientRequestId idempotency (in-flight + completed)
   * - Resolves oc_... -> numeric feedId (cached)
   * - For scope === 'thread', resolves om_... -> numeric rootId via cache / optional route / anchor scan;
   *   returns 404 `thread_root_not_found` on failure and NEVER falls back to top-level chat!
   * - Resolves @Bot mention via cached members lookup and builds rich mentions + `@<botName> ` prefix
   * - Sends via `/agent/v1/messages/:rootId/replies` (thread) or `/agent/v1/conversations/:feedId/messages` (chat)
   */
  async send(req: ImUserBridgeSendRequest): Promise<ImUserBridgeSendResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') {
      throw new BridgeProtocolError(
        400,
        'unsupported_platform',
        `Unsupported platform "${req.platform}"; only "lark" is supported.`,
      );
    }
    if (typeof req.chatId !== 'string' || !req.chatId.trim()) {
      throw new BridgeProtocolError(400, 'invalid_request', 'chatId is required');
    }
    if (req.scope !== 'chat' && req.scope !== 'thread') {
      throw new BridgeProtocolError(400, 'invalid_request', 'scope must be "chat" or "thread"');
    }
    if (typeof req.text !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_request', 'text must be a string');
    }
    const editorType = validateEditorType(req.editorType);
    const title = validateTitle(req.title);
    const explicitMentions = validateAndFilterMentions(req.mentions, req.text);
    const emojis = validateAndFilterEmojis(req.emojis, req.text);
    const attachments = validateImUserBridgeAttachments(req.attachments, this.registry);
    if (attachments.length === 0 && !req.text.trim()) {
      throw new BridgeProtocolError(
        400,
        'invalid_request',
        'text must be non-empty when attachments are empty',
      );
    }
    if (req.scope === 'thread' && !req.rootMessageId?.trim() && !req.rootMessageAnchor) {
      throw new BridgeProtocolError(
        400,
        'invalid_request',
        'rootMessageId or rootMessageAnchor is required when scope is "thread"',
      );
    }

    const clientRequestId =
      typeof req.clientRequestId === 'string' && req.clientRequestId.trim()
        ? req.clientRequestId.trim().slice(0, 128)
        : undefined;

    if (clientRequestId) {
      this.pruneIdempotencyCache();
      const completed = this.completedRequests.get(clientRequestId);
      if (completed) {
        return { ...completed.response, deduplicated: true };
      }
      const inFlight = this.inFlightRequests.get(clientRequestId);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, deduplicated: true };
      }
    }

    const clientIdSeed = clientRequestId ?? randomUUID();

    const execute = async (): Promise<ImUserBridgeSendResponse> => {
      const client = this.requireClient();
      const chatInfo = await this.resolveConversation(req.chatId);

      let resolvedRootId: string | null = null;
      if (req.scope === 'thread') {
        resolvedRootId = await this.resolveMessageId({
          messageId: req.rootMessageId,
          feedId: chatInfo.feedId,
          anchor: req.rootMessageAnchor,
        });
        if (!resolvedRootId) {
          throw new BridgeProtocolError(
            404,
            'thread_root_not_found',
            `Could not resolve thread root message "${req.rootMessageId ?? ''}" in conversation ${chatInfo.feedId}; refusing to post to top-level chat.`,
          );
        }
      }

      let resolvedReplyToId: string | undefined;
      if (req.replyToMessageId?.trim() || req.replyToAnchor) {
        const foundReplyTo = await this.resolveMessageId({
          messageId: req.replyToMessageId,
          feedId: chatInfo.feedId,
          anchor: req.replyToAnchor,
        });
        if (!foundReplyTo) {
          throw new BridgeProtocolError(
            404,
            'reply_to_message_not_found',
            'Could not resolve the requested quote target; refusing to send without its quote.',
          );
        }
        resolvedReplyToId = foundReplyTo;
      }

      const { text: finalText, mentions } = explicitMentions !== undefined
        ? { text: req.text, mentions: explicitMentions }
        : await this.buildMentionsAndText({
            feedId: chatInfo.feedId,
            chatInfo,
            chatType: req.chatType,
            mentionBot: req.mentionBot,
            text: req.text,
          });

      const { primary: sendResult, all: allSendResults } = await this.mapUpstreamErrors(() =>
        this.sendResolvedContent({
          client,
          feedId: chatInfo.feedId,
          scope: req.scope,
          rootMessageId: resolvedRootId,
          replyToMessageId: resolvedReplyToId,
          text: finalText,
          mentions,
          editorType,
          title,
          emojis,
          attachments,
          clientIdSeed,
        }),
      );

      for (const result of allSendResults) {
        if (result.openMessageId && isOpenLarkProviderMessageId(result.messageId)) {
          await this.idCache.setMessageMapping(this.getNamespaceKey(), result.openMessageId, {
            messageId: result.messageId,
            feedId: chatInfo.feedId,
          });
        }
      }

      const senderName = sendResult.senderName ?? this.lastKnownUser?.name;
      const response: ImUserBridgeSendResponse = {
        ok: true,
        platform: 'lark',
        messageId: sendResult.messageId,
        providerMessageId: sendResult.messageId,
        ...(sendResult.openMessageId ? { openMessageId: sendResult.openMessageId } : {}),
        ...(senderName ? { senderName } : {}),
        sentAt: sendResult.sentAt,
        ...(allSendResults.length > 1
          ? { extraMessageIds: allSendResults.slice(1).map(result => result.messageId) }
          : {}),
      };

      if (clientRequestId) {
        this.completedRequests.set(clientRequestId, {
          response,
          expiresAt: this.now() + IDEMPOTENCY_TTL_MS,
        });
      }
      return response;
    };

    if (!clientRequestId) {
      return execute();
    }

    const promise = execute();
    this.inFlightRequests.set(clientRequestId, promise);
    try {
      return await promise;
    } finally {
      this.inFlightRequests.delete(clientRequestId);
    }
  }

  /**
   * Implements `POST /botmux/im-user-bridge/react`:
   * Resolves target numeric messageId (direct / cache / optional route / anchor)
   * and invokes Open Lark's reaction API.
   */
  async react(req: ImUserBridgeReactRequest): Promise<ImUserBridgeReactResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') {
      throw new BridgeProtocolError(
        400,
        'unsupported_platform',
        `Unsupported platform "${req.platform}"; only "lark" is supported.`,
      );
    }
    if (req.action !== undefined && req.action !== 'add' && req.action !== 'remove') {
      throw new BridgeProtocolError(400, 'invalid_request', 'action must be "add" or "remove"');
    }
    const rawEmojiValues = [req.emoji, req.emojiType, req.reactionType];
    if (rawEmojiValues.some(value => value !== undefined && typeof value !== 'string')) {
      throw new BridgeProtocolError(400, 'invalid_request', 'emoji fields must be strings');
    }
    const emojiValues = rawEmojiValues
      .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      .map(value => value.trim());
    const emoji = emojiValues[0] ?? '';
    if (!emoji) {
      throw new BridgeProtocolError(400, 'invalid_request', 'emoji is required');
    }
    if (emojiValues.some(value => value !== emoji)) {
      throw new BridgeProtocolError(400, 'invalid_request', 'Conflicting emoji fields are not allowed');
    }
    if (emoji.length > 64 || /[\x00-\x1f\x7f]/.test(emoji)) {
      throw new BridgeProtocolError(400, 'invalid_request', 'emoji must be at most 64 safe characters');
    }
    if (req.messageId !== undefined && typeof req.messageId !== 'string') {
      throw new BridgeProtocolError(400, 'invalid_request', 'messageId must be a string');
    }
    if (!req.messageId?.trim() && !req.messageAnchor) {
      throw new BridgeProtocolError(400, 'invalid_request', 'messageId is required');
    }

    const client = this.requireClient();
    let feedId: string | undefined;
    if (req.chatId?.trim()) {
      const conv = await this.resolveConversation(req.chatId);
      feedId = conv.feedId;
    }

    const numericMessageId = await this.resolveMessageId({
      messageId: req.messageId,
      feedId,
      anchor: req.messageAnchor,
    });
    if (!numericMessageId) {
      throw new BridgeProtocolError(
        404,
        'message_not_found',
        `Could not resolve target message "${req.messageId ?? ''}" for reaction.`,
      );
    }

    await this.mapUpstreamErrors(async () => {
      if (req.action === 'remove') {
        await client.removeReaction(numericMessageId, emoji);
      } else {
        await client.addReaction(numericMessageId, emoji);
      }
    });

    return {
      ok: true,
      platform: 'lark',
      messageId: numericMessageId,
      emoji,
    };
  }

  private async mapUpstreamErrors<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof BridgeProtocolError) throw err;
      if (err instanceof OpenLarkHttpError) {
        if (err.status === 503 && err.code.trim().toUpperCase() === 'CHANGES_UNAVAILABLE') {
          throw new BridgeProtocolError(
            503,
            'CHANGES_UNAVAILABLE',
            'Open Lark changes journal is unavailable; enable the changes journal before using inbound polling.',
          );
        }
        if (err.status === 401 || err.status === 403) {
          this.statusCache = null;
          throw new BridgeProtocolError(
            401,
            'auth_expired',
            formatSafeError(err, this.registry),
          );
        }
        if (err.status === 404) {
          throw new BridgeProtocolError(
            404,
            err.code || 'not_found',
            formatSafeError(err, this.registry),
          );
        }
        throw new BridgeProtocolError(
          err.status >= 400 && err.status < 600 ? err.status : 502,
          err.code || 'upstream_error',
          formatSafeError(err, this.registry),
        );
      }
      if (err instanceof OpenLarkNetworkError) {
        this.statusCache = null;
        throw new BridgeProtocolError(
          503,
          'unreachable',
          formatSafeError(err, this.registry),
        );
      }
      throw new BridgeProtocolError(500, 'internal_error', formatSafeError(err, this.registry));
    }
  }
}
