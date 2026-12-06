import { createHash, randomUUID } from 'node:crypto';
import type {
  BridgeUserInfo,
  ImUserBridgeReactRequest,
  ImUserBridgeReactResponse,
  ImUserBridgeSendRequest,
  ImUserBridgeSendResponse,
  ImUserBridgeStatusResponse,
  LoadedPluginSettings,
  MentionBotConfig,
  MessageAnchor,
  OpenLarkConversationInfo,
  OpenLarkMemberItem,
  OpenLarkMessageItem,
  OpenLarkMention,
} from '../types.ts';
import { IM_USER_BRIDGE_CAPABILITIES, IM_USER_BRIDGE_FEATURES } from '../types.ts';
import {
  OpenLarkClient,
  OpenLarkHttpError,
  OpenLarkNetworkError,
  type OpenLarkImageReference,
  type SendMessageResult,
} from '../openlark/client.ts';
import { findBestAnchorMatch, isPageOlderThanAnchor, normalizeAnchorTimeMs } from '../openlark/anchor.ts';
import { PersistentIdCache, makeCacheNamespaceKey } from '../state/cache.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';
import { BridgeProtocolError } from './errors.ts';
import {
  mergeMessageCandidates,
  validateImUserBridgeAttachments,
  type ValidatedImUserBridgeAttachment,
} from './attachments.ts';

export { BridgeProtocolError } from './errors.ts';

const NUMERIC_ID_RE = /^\d+$/;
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

interface CachedStatusEntry {
  value: ImUserBridgeStatusResponse;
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

export interface BridgeEngineOptions {
  settings: LoadedPluginSettings;
  idCache: PersistentIdCache;
  registry?: SecretRegistry;
  statusTimeoutMs?: number;
  statusCacheTtlMs?: number;
  now?: () => number;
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

export class ImUserBridgeEngine {
  private settings: LoadedPluginSettings;
  private client: OpenLarkClient | null = null;
  private readonly idCache: PersistentIdCache;
  private readonly registry: SecretRegistry;
  private readonly statusTimeoutMs: number;
  private readonly statusReadyTtlMs: number;
  private readonly now: () => number;

  private statusCache: CachedStatusEntry | null = null;
  private lastKnownUser: BridgeUserInfo | null = null;
  private readonly membersCache = new Map<string, CachedMembersEntry>();
  private readonly completedRequests = new Map<string, IdempotencyRecord>();
  private readonly inFlightRequests = new Map<string, Promise<ImUserBridgeSendResponse>>();

  constructor(opts: BridgeEngineOptions) {
    this.settings = opts.settings;
    this.idCache = opts.idCache;
    this.registry = opts.registry ?? defaultSecretRegistry;
    this.statusTimeoutMs = opts.statusTimeoutMs ?? 2_200;
    this.statusReadyTtlMs = opts.statusCacheTtlMs ?? STATUS_READY_CACHE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.rebuildClient();
  }

  private rebuildClient(): void {
    this.statusCache = null;
    this.lastKnownUser = null;
    this.membersCache.clear();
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

  /**
   * Resolves an `oc_...` openChatId (or numeric feedId passthrough) into numeric feedId + metadata.
   */
  async resolveConversation(chatId: string): Promise<OpenLarkConversationInfo> {
    const trimmed = chatId.trim();
    if (!trimmed) {
      throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId is required');
    }
    if (NUMERIC_ID_RE.test(trimmed)) {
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
    if (rawId && NUMERIC_ID_RE.test(rawId)) {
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
    if (mentionBot.botUserId && NUMERIC_ID_RE.test(mentionBot.botUserId.trim())) {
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
    const digest = createHash('sha256').update(seed).update('\0').update(operation).digest('hex');
    return `botmux-${digest.slice(0, 40)}`;
  }

  private async sendRichMessage(opts: {
    client: OpenLarkClient;
    feedId: string;
    scope: 'chat' | 'thread';
    rootMessageId: string | null;
    replyToMessageId?: string;
    text: string;
    mentions: OpenLarkMention[];
    images?: OpenLarkImageReference[];
    clientId: string;
  }): Promise<SendMessageResult> {
    const payload = {
      text: opts.text,
      mentions: opts.mentions,
      editorType: 'rich' as const,
      clientId: opts.clientId,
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

    const hasTextOrMention = Boolean(opts.text.trim() || opts.mentions.length > 0);
    const useDirectSingleImage = images.length === 1 && !hasTextOrMention;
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
      for (let index = 0; index < images.length; index++) {
        const image = images[index]!;
        const id = `image-${index + 1}`;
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
        placeholders.push(`￼${id}￼`);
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

      const { text: finalText, mentions } = await this.buildMentionsAndText({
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
          attachments,
          clientIdSeed,
        }),
      );

      for (const result of allSendResults) {
        if (result.openMessageId && NUMERIC_ID_RE.test(result.messageId)) {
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
