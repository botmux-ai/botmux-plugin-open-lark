export const PLUGIN_ID = 'open-lark';
export const PACKAGE_NAME = '@botmux-ai/plugin-open-lark';
export const DEFAULT_OPEN_LARK_BASE_URL = 'http://127.0.0.1:8081';
export const DEFAULT_SERVICE_PORT = 18950;

export const IM_USER_BRIDGE_SCHEMA_VERSION = 1;
export const IM_USER_BRIDGE_PLATFORMS = ['lark'] as const;
export const IM_USER_BRIDGE_CAPABILITIES = ['status', 'send', 'react', 'inbound'] as const;
export const IM_USER_BRIDGE_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
export const IM_USER_BRIDGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const IM_USER_BRIDGE_MAX_ATTACHMENTS = 5;
export const IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const IM_USER_BRIDGE_EXTENSION_ENDPOINTS = {
  members: '/botmux/im-user-bridge/members',
  emojis: '/botmux/im-user-bridge/emojis',
  media: '/botmux/im-user-bridge/media',
} as const;
export const IM_USER_BRIDGE_FEATURES = {
  image: true,
  file: true,
  quote: true,
  react: true,
  inboundPoll: true,
  mentions: true,
  emojis: true,
  richText: true,
  postTitle: true,
  inlineImages: true,
  maxImageBytes: IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  maxFileBytes: IM_USER_BRIDGE_MAX_FILE_BYTES,
  maxAttachments: IM_USER_BRIDGE_MAX_ATTACHMENTS,
  endpoints: IM_USER_BRIDGE_EXTENSION_ENDPOINTS,
} as const;
// The discovery manifest exposes the original v1 endpoints plus inbound polling.
export const IM_USER_BRIDGE_ENDPOINTS = {
  status: '/botmux/im-user-bridge/status',
  send: '/botmux/im-user-bridge/send',
  react: '/botmux/im-user-bridge/react',
  inboundPoll: '/botmux/im-user-bridge/inbound/poll',
} as const;

export const IM_USER_BRIDGE_TOKEN_ENV = 'BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN';
export const PREREQUISITE_NOT_READY_NOTICE =
  '本插件为轻量桥接客户端，仅限已部署并拥有 Open Lark 访问权限与 Token 的用户使用，不附带 Open Lark 服务端';

export type ImUserBridgePlatform = (typeof IM_USER_BRIDGE_PLATFORMS)[number];
export type ImUserBridgeCapability = (typeof IM_USER_BRIDGE_CAPABILITIES)[number];

export interface OpenLarkServiceConfig {
  port: number;
}

/**
 * Non-secret configuration persisted in `$BOTMUX_PLUGIN_HOME/config.json` (mode 0600).
 * The Agent Token is persisted separately in `$BOTMUX_PLUGIN_HOME/private/agent.token` (mode 0600).
 */
export interface PluginConfig {
  schemaVersion: 1;
  openLark: {
    baseUrl: string;
    accountIndex?: number;
  };
  service: OpenLarkServiceConfig;
}

export interface LoadedPluginSettings {
  config: PluginConfig;
  token: string | null;
}

export interface RedactedPluginConfig {
  schemaVersion: 1;
  openLark: {
    baseUrl: string;
    accountIndex?: number;
    hasToken: boolean;
    tokenHint: string | null;
  };
  service: OpenLarkServiceConfig;
}

export interface PluginConfigPatch {
  openLark?: {
    baseUrl?: string;
    token?: string;
    clearToken?: boolean;
    accountIndex?: number | string | null;
  };
  service?: {
    port?: number | string;
  };
}

export type BridgeUnreadyReason = 'not_configured' | 'unreachable' | 'auth_expired';

export interface BridgeUserInfo {
  id: string;
  name: string;
  userId?: string;
  openId?: string;
  unionId?: string;
  email?: string;
  avatarUrl?: string;
}

export interface ImUserBridgeStatusResponse {
  ok: true;
  platform: 'lark';
  ready: boolean;
  authenticated: boolean;
  reason: BridgeUnreadyReason | null;
  user: BridgeUserInfo | null;
  capabilities: ImUserBridgeCapability[];
  detail: string;
  features?: {
    image: true;
    file: true;
    quote: true;
    react: true;
    inboundPoll: true;
    mentions: true;
    emojis: true;
    richText: true;
    postTitle: true;
    inlineImages: true;
    maxImageBytes: number;
    maxFileBytes: number;
    maxAttachments: number;
    endpoints: {
      members: string;
      emojis: string;
      media: string;
    };
  };
}

export interface MessageAnchor {
  createTimeMs?: number | string;
  timestampMs?: number | string;
  createdAt?: string | number;
  senderName?: string;
  senderId?: string;
  senderOpenId?: string;
  textSnippet?: string;
  text?: string;
  openMessageId?: string;
}

export interface MentionBotConfig {
  enabled?: boolean;
  botName?: string;
  botOpenId?: string;
  botUserId?: string;
  appId?: string;
  botAppId?: string;
  isDirectMessage?: boolean;
}

export interface ImUserBridgeAttachment {
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  dataBase64: string;
  size?: number;
  width?: number;
  height?: number;
  inlineId?: string;
}

export type ImUserBridgeEditorType = 'simple' | 'rich' | 'markdown' | 'post';

export interface ImUserBridgeMention {
  id: string;
  name: string;
  isAll?: boolean;
}

export interface ImUserBridgeEmoji {
  key: string;
  label: string;
}

export interface ImUserBridgeSendRequest {
  platform?: string;
  sessionId?: string;
  chatId: string;
  chatType?: string;
  scope: 'chat' | 'thread';
  rootMessageId?: string;
  rootMessageAnchor?: MessageAnchor;
  replyToMessageId?: string;
  replyToAnchor?: MessageAnchor;
  text: string;
  editorType?: ImUserBridgeEditorType;
  title?: string;
  mentions?: ImUserBridgeMention[];
  emojis?: ImUserBridgeEmoji[];
  mentionBot?: MentionBotConfig;
  attachments?: ImUserBridgeAttachment[];
  clientRequestId?: string;
}

export interface ImUserBridgeSendResponse {
  ok: true;
  platform: 'lark';
  /** Legacy alias retained for imUserBridge v1 callers. */
  messageId: string;
  /** Open Lark's numeric provider message ID, used by Core for echo suppression. */
  providerMessageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt: number;
  extraMessageIds?: string[];
  deduplicated?: boolean;
}

export interface ImUserBridgeIdentity {
  userId?: string;
  openId?: string;
  unionId?: string;
  name?: string;
  email?: string;
}

export interface ImUserBridgeSelf extends ImUserBridgeIdentity {
  id: string;
}

export interface ImUserBridgeInboundPollRequest {
  platform: 'lark';
  sessionId?: string;
  /** Core PR #5798 watermark: "now" or a previously returned opaque cursor. */
  since?: string;
  /** Backward-compatible alias for early inbound clients. */
  cursor?: string;
  waitSec?: number;
  limit?: number;
}

export interface ImUserBridgeInboundSender extends ImUserBridgeIdentity {
  senderType: 'user' | 'bot' | 'system';
  isSelf: boolean;
}

export interface ImUserBridgeInboundMention extends ImUserBridgeIdentity {
  key?: string;
  isSelf?: boolean;
}

export interface ImUserBridgeInboundEvent {
  eventId: string;
  platform: 'lark';
  providerMessageId: string;
  openMessageId?: string;
  chatId: string;
  providerChatId: string;
  openChatId?: string;
  chatType: 'group' | 'p2p';
  chatMode: 'group' | 'topic' | 'direct';
  chatName?: string;
  isExternal: boolean;
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  sender: ImUserBridgeInboundSender;
  mentions: ImUserBridgeInboundMention[];
  text: string;
  hasAttachments: boolean;
  createdAtMs: number;
}

export interface ImUserBridgeInboundPollResponse {
  ok: true;
  cursor: string;
  more: boolean;
  self: ImUserBridgeSelf;
  /** Canonical Core PR #5798 field. */
  messages: ImUserBridgeInboundEvent[];
  /** Transitional alias retained for early inbound clients. */
  events: ImUserBridgeInboundEvent[];
}

export interface ImUserBridgeReactRequest {
  platform?: string;
  sessionId?: string;
  chatId?: string;
  messageId: string;
  messageAnchor?: MessageAnchor;
  emoji?: string;
  emojiType?: string;
  reactionType?: string;
  action?: 'add' | 'remove';
}

export interface ImUserBridgeReactResponse {
  ok: true;
  platform: 'lark';
  messageId: string;
  emoji: string;
}

export interface ImUserBridgeMembersRequest {
  platform?: string;
  sessionId?: string;
  chatId: string;
  chatType?: string;
  q?: string;
  limit?: number;
}

export interface ImUserBridgeMember {
  id: string;
  name: string;
  enName?: string;
  pinyin?: string;
  kind: 'bot' | 'user';
}

export interface ImUserBridgeMembersResponse {
  ok: true;
  platform: 'lark';
  members: ImUserBridgeMember[];
  supportsMentionAll: boolean;
}

export interface ImUserBridgeEmojiCatalogItem {
  key: string;
  label: string;
  iconKey?: string;
  skinKeys?: string[];
}

export interface ImUserBridgeEmojiCatalogResponse {
  ok: true;
  platform: 'lark';
  emojis: ImUserBridgeEmojiCatalogItem[];
  groups: Array<{ id: string; keys: string[] }>;
}

export interface ImUserBridgeErrorResponse {
  ok: false;
  code: string;
  message: string;
}

export interface OpenLarkMention {
  userId: string;
  name: string;
}

export interface OpenLarkMessageItem {
  messageId: string;
  feedId?: string;
  openMessageId?: string;
  createTimeMs?: number;
  senderName?: string;
  senderId?: string;
  senderOpenId?: string;
  text?: string;
  position?: number;
}

export interface OpenLarkMemberItem {
  userId: string;
  openId?: string;
  name: string;
  enName?: string;
  pinyin?: string;
  userType?: string;
  isBot?: boolean;
}

export interface OpenLarkEmojiCatalogItem {
  key: string;
  label: string;
  iconKey?: string;
  resourceKey?: string;
  skinKeys?: string[];
}

export interface OpenLarkEmojiCatalog {
  items: OpenLarkEmojiCatalogItem[];
  groups: Array<{ id: string; keys: string[] }>;
}

export interface OpenLarkConversationInfo {
  feedId: string;
  openChatId?: string;
  chatType?: string;
  chatMode?: string;
  isP2p?: boolean;
  /** Raw `isGroup` flag from the Open Lark conversation detail DTO. */
  isGroup?: boolean;
  /**
   * External scope resolved from every supported flag (`isExternal`,
   * `isExternalGroup`, snake_case aliases) and the external group tag.
   * Sparse omission on a complete detail record resolves to `false`; a partial
   * feed-only record leaves it `undefined` so callers can fail closed.
   */
  isExternal?: boolean;
  /**
   * True when the source record is a complete GET conversation detail carrying
   * full metadata (`isGroup` / `chatMode` / `groupTags`). Used to distinguish a
   * confirmed internal conversation from a degraded/partial enrichment.
   */
  detailComplete?: boolean;
  memberCount?: number;
  name?: string;
}

export interface OpenLarkInboundMention {
  key?: string;
  userId?: string;
  openId?: string;
  unionId?: string;
  name?: string;
  isSelf?: boolean;
}

export interface OpenLarkInboundMessage {
  messageId: string;
  feedId?: string;
  openMessageId?: string;
  createTimeMs?: number;
  senderUserId?: string;
  senderOpenId?: string;
  senderUnionId?: string;
  senderName?: string;
  senderType?: 'user' | 'bot' | 'system';
  isMine?: boolean;
  isSystem: boolean;
  isRemoved: boolean;
  text?: string;
  mentions: OpenLarkInboundMention[];
  hasAttachments: boolean;
  /** True when the upstream item includes message parts rather than only a preview. */
  hasFullContent: boolean;
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  conversation?: Partial<OpenLarkConversationInfo>;
}

export interface OpenLarkMessageChange {
  changeId?: string;
  message: OpenLarkInboundMessage;
}

export interface PrerequisiteCheckResult {
  ready: boolean;
  reason?: BridgeUnreadyReason | 'invalid_config';
  message?: string;
  baseUrl?: string;
  user?: BridgeUserInfo | null;
}

export interface RuntimeServiceState {
  schemaVersion: 1;
  service: {
    boundPort?: number;
    pid?: number;
    startedAt?: string;
    lastHeartbeatAt?: string;
  };
}
