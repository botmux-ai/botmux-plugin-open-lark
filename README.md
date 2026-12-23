# @botmux-ai/plugin-open-lark

Official lightweight **IM User Bridge** and **MCP** plugin for [Botmux](https://github.com/botmux-ai), connecting Botmux to a user's **self-hosted** Open Lark `/agent/v1` service over plain HTTP JSON.

> **Important Prerequisite / 使用前提**
>
> This plugin is a **thin HTTP JSON bridge client** and does **NOT** bundle, embed, or install an Open Lark server. It is exclusively for users who already run and have valid access credentials (Base URL + Agent Token) for their own Open Lark `/agent/v1` service.
>
> 本插件为**轻量桥接客户端**，仅限已自行部署并拥有 Open Lark 访问权限与 Token 的用户使用，**不附带 Open Lark 服务端**。

---

## Features / 核心功能

- **Botmux `imUserBridge` v1 Official Implementation** (`dist/im-user-bridge/index.json`):
  - Send top-level chat messages, thread replies, and single-message quote replies as your own Lark identity. Images and files are supported, including attachment-only messages, captioned/mentioned multi-image rich messages, and inline `￼<inlineId>￼` image placement.<br>支持主会话消息、话题回复、单条消息引用回复，以及纯附件、图片配文、@Bot 多图富文本和 `￼<inlineId>￼` 图文混排。
  - Backward-compatible v0.3 composer support adds member autocomplete, the native emoji catalog, explicit mentions, `simple` / `rich` / `markdown` / `post` editor types, and optional titles.<br>向后兼容的 v0.3 输入框能力包括成员联想、原生表情目录、显式提及、四种编辑器类型和可选标题。
  - Add or remove emoji reactions (`POST /botmux/im-user-bridge/react`).<br>支持添加和取消表情回应。
  - Live bridge/account readiness (`GET/POST /botmux/im-user-bridge/status`) with `features` and all available account IDs. The additive `inbound` capability and `inboundPoll` feature let current Botmux releases discover generic inbound polling; older releases can ignore both.<br>状态接口通过 `features` 和完整账号 ID 声明扩展能力；新增 `inbound` / `inboundPoll` 均为向后兼容的增量声明。
  - Generic read-only inbound listening (`POST /botmux/im-user-bridge/inbound/poll`) for every group and human-to-human DM visible to the logged-in Lark user, without adding a Lark Bot to the chat.<br>通用只读入站监听覆盖当前飞书个人账号可见的任意群聊与真人私聊，无需把飞书 Bot 拉入群。
- **Persistent Bounded ID Mapping Cache & Deep Read-Only Resolution**:
  - Atomically persists `oc_... → numeric feedId` and `om_... → numeric messageId` mappings with bounded LRU eviction (`0600` permissions).
  - Supports both legacy cursor pagination and Open Lark `hasOlder` / `nextOlderCursor → beforePosition`. After five bounded recent pages, high-confidence anchors can use read-only time-window or text search plus at most six detail lookups.<br>同时兼容真实 Open Lark 位置分页和旧 cursor 约定；近页未命中后通过严格只读的时间窗/文本检索定位沉底老消息，最多补齐 6 条候选详情。
  - Thread-root and quote resolution remain fail-closed: unresolved or ambiguous targets return `404` and never fall back to an unquoted top-level chat message.<br>话题根消息和引用目标解析始终保持 fail-closed，绝不猜错目标或回退为主群顶层消息。
- **Reliable Sending & Automatic Mentions**:
  - Automatic `@Bot` resolution via cached members lookup, valid rich mentions, and direct-chat mention skipping.<br>自动解析 @Bot、生成富文本提及，并在单聊中跳过 @ 前缀。
  - `clientRequestId` in-flight/completed idempotency also covers attachments; stable derived `clientId` values are forwarded to Open Lark.<br>附件发送同样支持幂等，并向 Open Lark 传递稳定派生的 `clientId`。
- **Prerequisites Gate (`botmux.prerequisites: true`)**:
  - Verifies configured `baseUrl` (default `http://127.0.0.1:8081`), Agent Token, and live reachability of `GET /agent/v1/capabilities` before enabling.
- **Dashboard Configuration Page & Integrated Prerequisite Dialog**:
  - Configure Base URL, Agent Token (write-only password field, never echoed back), optional Account Index (`X-Open-Lark-Account`), and test connectivity in real time.
- **Expanded Zero-Dependency MCP Server & Skill**:
  - 35 stdio tools cover connection, conversations/messages, search, documents/wiki/sheets/bitable, calendars, mail drafts, and todos.<br>提供 35 个 stdio 工具，覆盖会话消息、搜索、文档/Wiki/表格/多维表格、日历、邮件草稿和待办。
  - Outputs are redacted and capped at 64 KiB; new write tools require explicit confirmation, and mail support creates drafts only.<br>MCP 输出统一脱敏并限制为 64 KiB；新增写工具要求显式确认，邮件工具只创建草稿、不直接外发。

---

## Installation / 安装方式

### 1. From Botmux Plugin Market (Recommended)

Open Botmux Dashboard → **Plugins** → **Plugin Market**, find **Open Lark**, and click **Install**.

### 2. From npm

```bash
botmux plugin install @botmux-ai/plugin-open-lark
```

### 3. From GitHub Release Tarball (with SRI SHA-512 Verification)

English:

```bash
VERSION="0.3.0"
REPO="botmux-ai/botmux-plugin-open-lark"
BASE="https://github.com/${REPO}/releases/download/v${VERSION}"
TGZ="botmux-ai-plugin-open-lark-${VERSION}.tgz"

curl -fsSL "${BASE}/${TGZ}" -o "./${TGZ}"
curl -fsSL "${BASE}/${TGZ}.sha512" -o "./${TGZ}.sha512"

EXPECTED="$(tr -d '\r\n' < "./${TGZ}.sha512")"
ACTUAL="sha512-$(openssl dgst -sha512 -binary "./${TGZ}" | openssl base64 -A)"

test -n "${EXPECTED}" \
  && test "${ACTUAL}" = "${EXPECTED}" \
  && botmux plugin install "./botmux-ai-plugin-open-lark-${VERSION}.tgz"
```

中文（通过 GitHub Release 离线/镜像安装并校验 SRI 完整性）：

```bash
VERSION="0.3.0"
REPO="botmux-ai/botmux-plugin-open-lark"
BASE="https://github.com/${REPO}/releases/download/v${VERSION}"
TGZ="botmux-ai-plugin-open-lark-${VERSION}.tgz"

curl -fsSL "${BASE}/${TGZ}" -o "./${TGZ}"
curl -fsSL "${BASE}/${TGZ}.sha512" -o "./${TGZ}.sha512"

EXPECTED="$(tr -d '\r\n' < "./${TGZ}.sha512")"
ACTUAL="sha512-$(openssl dgst -sha512 -binary "./${TGZ}" | openssl base64 -A)"

test -n "${EXPECTED}" \
  && test "${ACTUAL}" = "${EXPECTED}" \
  && botmux plugin install "./botmux-ai-plugin-open-lark-${VERSION}.tgz"
```

---

## Configuration / 配置说明

1. Ensure your own Open Lark `/agent/v1` service is running (default `http://127.0.0.1:8081`).
2. Open **Botmux Dashboard → Plugins → Open Lark** (or configure directly in the prerequisite dialog before enabling):
   - **Open Lark Base URL**: HTTP/HTTPS URL of your Open Lark service (default `http://127.0.0.1:8081`).
   - **Agent Token**: Your Open Lark `/agent/v1` Bearer token (stored strictly in `~/.botmux/plugins/open-lark/private/agent.token` with mode `0600`; **never** echoed back in API responses or UI).
   - **Account Index** *(optional)*: Non-negative integer sent as `X-Open-Lark-Account` header for multi-account setups.
3. Click **Save Configuration** and **Test Connection** to verify your logged-in identity and capabilities.

Or configure via CLI (passing the token through an environment variable so it does not appear in shell arguments):

```bash
OPEN_LARK_AGENT_TOKEN="<your-token>" botmux open-lark:configure --base-url http://127.0.0.1:8081 --token-from-env
botmux open-lark:test
```

---

## `imUserBridge` v1 Protocol Contract

Manifest emitted at `dist/im-user-bridge/index.json`:

```json
{
  "schemaVersion": 1,
  "platforms": ["lark"],
  "capabilities": ["status", "send", "react", "inbound"],
  "endpoints": {
    "status": "/botmux/im-user-bridge/status",
    "send": "/botmux/im-user-bridge/send",
    "react": "/botmux/im-user-bridge/react",
    "inboundPoll": "/botmux/im-user-bridge/inbound/poll"
  }
}
```

### Backward-Compatible Status & Send Extensions / 向后兼容扩展

Older Botmux releases can ignore this optional status field; it does not alter the manifest schema or capability whitelist.

旧版 Botmux 可自动忽略以下可选状态字段；manifest schema 和能力白名单不变。

`GET /botmux/im-user-bridge/status` accepts the optional `platform=lark` query parameter. `POST /botmux/im-user-bridge/status` accepts the JSON body `{ "platform": "lark" }` (an empty JSON object is also valid). Both methods return the same capabilities, features, and available account identity; `?fresh=1` bypasses the short status cache.

`GET /status` 支持可选 `platform=lark` 查询参数；`POST /status` 支持 JSON body `{ "platform": "lark" }` 或空对象。两种方法返回相同的能力与账号信息，`?fresh=1` 可绕过短时状态缓存。

```json
{
  "features": {
    "image": true,
    "file": true,
    "quote": true,
    "react": true,
    "inboundPoll": true,
    "mentions": true,
    "emojis": true,
    "richText": true,
    "postTitle": true,
    "inlineImages": true,
    "maxImageBytes": 7340032,
    "maxFileBytes": 20971520,
    "maxAttachments": 5,
    "endpoints": {
      "members": "/botmux/im-user-bridge/members",
      "emojis": "/botmux/im-user-bridge/emojis",
      "media": "/botmux/im-user-bridge/media"
    }
  }
}
```

`POST /botmux/im-user-bridge/send` accepts an optional `attachments` array. Each item contains `kind` (`image` or `file`), a safe `name`, a valid `mimeType`, canonical standard `dataBase64` without a `data:` prefix, and optional `size`, `width`, and `height`. Text may be `""` only when at least one attachment exists. Limits are **7 MiB per image**, **20 MiB per file**, **five attachments**, and **25 MiB combined decoded bytes**. The send route accepts at most 38 MiB of JSON; other bridge routes retain their tight body limits.

发送接口新增可选 `attachments` 数组，并严格校验类型、安全文件名、MIME、标准 base64 和解码字节数。单图 7 MiB、单文件 20 MiB、最多 5 个附件、总解码大小 25 MiB；仅发送路由放宽到 38 MiB JSON，其他路由仍保持紧边界。错误响应不会回显 base64 正文或 Token。

### Generic Read-Only Inbound Polling / 通用只读入站监听

**Availability / 发布顺序：** Inbound requires a Botmux Core release containing deepcoldy/botmux PR #5798 and an Open Lark server with the changes journal enabled. The plugin's future v0.4.0 release will follow that Core release; the manifest already advertises `inbound` / `endpoints.inboundPoll` for the aligned protocol. If the journal is disabled, polling fails clearly with `503 CHANGES_UNAVAILABLE`.

入站能力要求 Botmux Core 已包含并发版 deepcoldy/botmux#5798，同时 Open Lark 必须启用 changes journal。插件 v0.4.0 将在该 Core 版本发布后再发版；当前清单已按对齐协议声明 `inbound` / `endpoints.inboundPoll`。journal 未启用时返回明确的 `503 CHANGES_UNAVAILABLE`。

`POST /botmux/im-user-bridge/inbound/poll` accepts `{ platform: "lark", sessionId?, since?, cursor?, waitSec?, limit? }`. Core PR #5798 uses `since: "now" | <cursor>`; `cursor` remains a backward-compatible alias. With neither field, the plugin uses `since=now` and returns only the current watermark without replaying old messages. `waitSec` defaults to 20 and is clamped to 0–25; `limit` defaults to 30 and is clamped to 1–50. Upstream requests always use Open Lark's real `since=<cursor>&wait=<seconds>&limit=<n>&items=0` schema, with ten seconds of HTTP timeout margin beyond the long-poll wait.

请求支持主仓 PR #5798 的 `since: "now" | <cursor>` 与可选 `sessionId`，并保留 `cursor` 兼容别名。未提供游标时按 `since=now` 冷启动，只返回水位、不回放历史。上游严格使用真实 Open Lark `since/wait/limit/items=0` 参数，瘦信封再通过只读消息详情补全；HTTP 超时额外预留 10 秒。

Successful responses contain the next `cursor`, `more`, a `self` object with non-empty `id`, and canonical `messages`. `events` remains a transitional alias with identical sanitized data. Every message exposes stable provider/open message IDs, provider/open chat IDs, `group` / `p2p` chat type, `group` / `topic` / `direct` mode, external-scope classification, thread roots, sender identity with strict `isSelf`, structured mentions with `isSelf`, cleaned text (including a leading `@name`), attachment presence, and millisecond creation time. External scope follows Open Lark's sparse detail contract: a freshly fetched, shape-complete `GET /conversations/:feedId` record (boolean `isGroup` **and** non-empty `chatMode`; groups additionally require a `groupTags` array) with no `isExternal` / `is_external` / `external` / `isExternalGroup` / `is_external_group` flag and no canonical external tag is explicitly `isExternal: false`; any explicit external marker from any source is monotonic `true` (a sparse-synthesized `false` can never downgrade an inline `isExternal: true`). Both `groupTags` and `group_tags` are checked independently (an empty camelCase array cannot shadow a populated snake_case alias), tags match exactly after trim + lowercase against `外部` / `external` (so custom tags like `非外部` stay internal), and compact agent-view `flags:["isExternal"]` is also read. Metadata failure, timeout, budget exhaustion, or any shape-incomplete/partial record stays fail-closed `true`; routing metadata may be cached but the external authorization is re-confirmed with a fresh detail fetch on every poll. Outbound `text` is fully redacted **before** truncation (so a registered secret straddling the boundary cannot leak a prefix), then normalized at the protocol boundary (forbidden C0/DEL controls removed except TAB/LF/CR) and capped at 8,000 UTF-16 code units without splitting surrogate pairs. The final JSON is also kept under Core's 1 MiB response byte budget counting both `messages` and `events` aliases: an over-budget page is re-read with the same `since` and a halved limit, returning the smaller page's cursor so no message is skipped and the cursor is never pushed past unreturned messages. Compact `author/time/text/where/signals`, outer numeric change IDs, `msg:<id>` detail IDs, and `parts[].refId/isAtMe` are supported. A short-TTL conversation cache stores both feed/open-chat directions. The enrichment budget starts only after each `/changes` long poll returns (so a wait of up to `waitSec` never consumes it) and is reset per page, including every byte-budget shrink re-read; a shared outer wall-clock cap (`wait + 10s`, matching Core's gateway timeout) plus the max-shrink count bounds cumulative time. Detail and metadata enrichment share that bounded budget; parse/drop/degrade counters are emitted as structured redacted logs, and individual failures never prevent the batch cursor from advancing.

响应以 `messages` 为主字段并保留 `events` 过渡别名，`self.id` 始终非空。外部范围按 Open Lark 稀疏详情契约解析：每次轮询都新鲜获取、且形状完整的 `GET /conversations/:feedId`（必须同时有布尔 `isGroup` 与非空 `chatMode`，群聊还要求 `groupTags` 为数组）在无 `isExternal`/`is_external`/`external`/`isExternalGroup`/`is_external_group` 标志且无标准外部标签时明确为 `isExternal: false`；任一来源的显式外部证据单调保持 `true`，稀疏合成的 `false` 不能覆盖内联 `isExternal: true`。`groupTags` 与 `group_tags` 两个别名独立检查（空 camelCase 数组不会遮蔽非空 snake_case），标签经 trim+小写后与 `外部`/`external` 精确匹配（故 `非外部` 等自定义标签仍为内部），并读取 compact agent-view 的 `flags:["isExternal"]`。元数据失败、超时、预算耗尽或任何形状不完整/残缺记录一律 fail-closed 为 `true`；路由元数据可缓存，但外部授权每轮轮询都重新新鲜确认。发出的 `text` 先对完整正文脱敏再截断（避免跨边界注册 secret 泄露前缀），随后在协议边界清洗（移除除 TAB/LF/CR 外的 C0/DEL 控制字符）并按 8,000 UTF-16 码元截断且不切断代理对。最终 JSON 还按计入 `messages`/`events` 双别名的总字节控制在 Core 1 MiB 响应上限内：超限则用同一 `since` 减半 limit 重拉，并返回较小页的 cursor，绝不跳过消息或偷推游标。解析兼容真实 compact `author/time/text/where/signals`、外层数字 ID、`msg:<id>` 详情 ID 和 `parts[].refId/isAtMe`。富化预算在每次 `/changes` 长轮询返回后才起算（长轮询等待不占用预算），并按页重置——字节降批的每次重读也各自获得独立预算；另有与 Core 网关超时一致的外层总时长上限（`wait + 10s`）和最大降批次数兜底。parse null、缺 feedId、空瘦信封与降级次数以结构化脱敏日志输出，单条失败不会拖垮整批游标。

Inbound upstream access is **GET-only**: `/agent/v1/changes?kinds=message`, conversation metadata, and optional message details. System, recalled, and deleted messages are omitted. The route never calls read-position, unread, read-all, acknowledgement, pin, or any other state-changing API. Responses and warnings pass through `SecretRegistry` redaction.

入站上游严格只读，仅调用 changes、会话元信息和可选消息详情的 GET；系统、撤回和删除消息不会回放，绝不调用已读位置、未读、全部已读、ack 或 pins 等写状态接口，响应与告警统一脱敏。

`send` accepts either numeric `feedId` / provider message IDs or `oc_...` / `om_...` IDs for chat, quote, and thread targeting. Numeric IDs pass through directly without doomed `om_...` resolution. Successful sends retain legacy `messageId` and also return the same value as `providerMessageId`, plus `openMessageId` when available, for Core echo suppression.

发送接口的会话、引用和话题目标均兼容数字 provider ID 与 `oc_...` / `om_...`；数字 ID 直接透传。成功响应保留 `messageId`，并返回 `providerMessageId` 及可得时的 `openMessageId`，供 Core 持久化防自我回声。

### v0.3 Composer Routes / 输入框扩展路由

All three routes use the same host Bearer authentication, loopback-only listener, `Host` validation, and `Origin` rejection as the original bridge routes. They are deliberately advertised under `status.features.endpoints`, **not** added to the v1 manifest.

三个扩展路由与原桥接接口共享恒时鉴权及 loopback / Host / Origin 安全边界，只通过 `status.features.endpoints` 发现，不改变 v1 manifest。

- `POST /botmux/im-user-bridge/members` accepts `{ chatId, q?, limit?, platform?, sessionId?, chatType? }` with a **16 KiB** body limit. `limit` defaults to 50 and is clamped to 1–100. A non-empty trimmed `q` uses read-only `GET /agent/v1/conversations/:feedId/members/search`; otherwise it uses `/members`. Responses contain only `id`, display `name`, optional `enName` / `pinyin`, `kind`, and `supportsMentionAll`; avatar URLs, descriptions, and other metadata are never forwarded. Unknown chats fail closed with 404.<br>成员联想严格只读，不调用标已读接口；响应不回传头像 URL、描述等元数据，未知会话直接 404。
- `GET /botmux/im-user-bridge/emojis` returns Open Lark's `{ items, groups }` catalog as `{ emojis, groups }`, with a ten-minute in-memory cache. All catalog entries are retained. `iconKey` is present only when the final `imageUrl` segment is a safe image filename; internal resource mappings and upstream URLs are not exposed.<br>原生表情目录缓存 10 分钟，保留全部条目和分组，仅对符合安全文件名规则的图标返回 `iconKey`。
- `GET /botmux/im-user-bridge/media?key=<iconKey>` is an **emoji-icon-only** byte proxy. Keys must match the `emoji_...` image filename rule and exist in the cached catalog allowlist. Arbitrary media keys, path traversal, redirects, non-image responses, and bodies over 512 KiB fail closed. Successful responses include `Cache-Control: private, max-age=86400` and `X-Content-Type-Options: nosniff`.<br>媒体路由仅代理白名单内的表情图标，不是通用媒体代理；非法 key、重定向、非图片响应和超限内容均被拒绝。

`POST /botmux/im-user-bridge/send` additionally accepts:

- `editorType`: `simple`, `rich`, `markdown`, or `post`; other values return 400. Omitting it preserves the previous rich-message behavior.
- `title`: trimmed to at most 256 characters and forwarded only for `rich` / `markdown` / `post`, or when inline images are present.
- `mentions`: at most 50 `{ id, name, isAll? }` entries. Every entry needs non-empty `id` and `name`; entries without an exact `@<name>` in the source text are dropped to avoid `MENTION_NOT_IN_TEXT`. `isAll: true` becomes `{ userId: "all", name: "所有人" }`. Supplying `mentions`, even `[]`, disables automatic `mentionBot` prefixing; omitting it preserves the legacy path.
- `emojis`: at most 100 `{ key, label }` entries, retaining only non-empty values whose `[label]` occurs in the source text.
- `attachments[].inlineId`: a 36-character UUID, valid only on images. When text contains the matching `￼<inlineId>￼` object-replacement placeholder, the plugin uploads through `/agent/v1/image-uploads`, sends `images: [{ id, key, name, width?, height? }]`, and preserves the placeholder position instead of appending it. Inline messages promote missing/`simple` editors to `rich`, use `post` when a title is present, and pass `markdown` through unchanged. Non-inline rich-message image references use deterministic UUIDv5 IDs and matching `￼<uuid>￼` placeholders. Existing non-inline image/file routing, `extraMessageIds`, and deterministic RFC-4122 UUIDv5 `clientId` idempotency remain intact.

发送扩展会过滤正文中不存在的提及和表情，避免上游 400；显式空 `mentions` 同样不会重复前置 @Bot。图文混排使用原文中的对象替换占位符，文件及无占位符图片仍沿用原附件流程。

Single-message quotes use `POST /agent/v1/messages/:messageId/replies` with `replyMode: "direct"` for chat scope. Thread quotes target the explicitly resolved reply message with `replyMode: "thread"`; otherwise the resolved thread root is used. Files preserve the primary `messageId` and report any additional file/text messages through `extraMessageIds`.

单条引用回复使用 `/messages/:messageId/replies`：主会话为 `direct`，话题为 `thread`。文件及补发文字产生多条消息时，响应保留主 `messageId`，并通过 `extraMessageIds` 返回其余消息 ID。

### Security Model

- **Loopback Only**: Service HTTP listener strictly binds to `127.0.0.1` and rejects non-loopback peers, invalid `Host` headers, and browser `Origin` headers.
- **Fail-Closed Host Auth**: Every `/botmux/im-user-bridge/*` request requires `Authorization: Bearer <BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN>` verified using constant-time `crypto.timingSafeEqual`. Missing/unconfigured/mismatched tokens always fail closed with `401` / `403`.
- **Token Isolation & `0600` Storage**:
  - Open Lark Agent Token is stored exclusively in `$BOTMUX_PLUGIN_HOME/private/agent.token` (`0600` inside `0700` `private/` directory) via atomic `O_CREAT | O_EXCL | O_NOFOLLOW` writes.
  - Non-secret settings (`baseUrl`, `accountIndex`, `service.port`) live in `config.json` without the token.
  - All API responses, error messages, and MCP outputs are scrubbed by `SecretRegistry` so secrets are never echoed or logged.
  - Redirects from Open Lark endpoints are refused fail-closed so the Agent Token can never be forwarded to an untrusted host.
- **Strictly Read-Only Message Lookup**: Resolution uses message lists, `GET /agent/v1/messages/:id`, and read-only search (`POST /agent/v1/search/page`, `GET /search/in-chat`, or `GET /search/stored`). It never invokes read-position, read-all, unread, acknowledgement, or other mark-read APIs. Candidates still require high-confidence timestamp/text/sender matching, and ambiguity fails closed.<br>消息定位只使用只读列表、详情和检索接口；`POST /search/page` 仅用于查询。绝不调用标已读接口，候选必须通过高置信度匹配，歧义直接失败。
- **Bounded Emoji Media Proxy**: Catalog-derived allowlisting, strict key validation, redirect refusal, a 512 KiB response ceiling, and an image-only MIME allowlist prevent `/media` from becoming an arbitrary content proxy. Member and emoji responses are field-filtered and scrubbed by `SecretRegistry`.<br>表情字节代理采用目录白名单、严格 key 校验、禁止重定向、512 KiB 上限和图片 MIME 白名单；成员与表情响应均按字段过滤并脱敏。

## MCP Tools & Write Safety / MCP 工具与写操作安全

The stdio MCP server retains the original six tool names and arguments and adds 29 tools for:

- Conversation lists, message details, thread flows, surrounding context, and reaction removal.
- General, in-chat, message-page, people, and document search.
- Document/wiki/sheet/bitable reading, recent documents, and comments.
- Calendar lists, week/search/event/free-busy reads, and confirmed event creation.
- Mail thread/message reads, search, and **draft-only** creation.
- Todo list/search/detail plus confirmed create/complete operations.

完整工具说明见 [`skills/open-lark/SKILL.md`](./skills/open-lark/SKILL.md)。原 6 个工具保持兼容，新增 29 个工具覆盖上述领域。新增写操作要求 `confirm: true`，且只有在用户明确批准后才能设置；邮件工具只创建草稿，不提供外发能力。MCP `serverInfo.version` 在构建时与 `package.json` 同步，所有响应统一脱敏、超时并限制大小。

The send tool also accepts `replyToMessageId` / `replyToAnchor` and attachments from canonical base64 or user-approved absolute local paths. Local reads reject symlinks, hardlinks, special files, wrong-owner files, and oversized content.

发送工具支持引用回复，以及来自标准 base64 或用户批准的本地绝对路径附件；本地读取会拒绝符号链接、硬链接、特殊文件、属主不符和超限内容。

---

## CLI Commands

| Command | Description |
| --- | --- |
| `botmux open-lark:status [--json]` | Display redacted settings, service status, bridge connectivity, and ID cache stats. |
| `botmux open-lark:test [--json]` | Run a live check against `/agent/v1/capabilities` and `/agent/v1/me`. |
| `botmux open-lark:configure [...]` | Update `--base-url`, `--account`, `--port`, `--token-from-env`, or `--clear-token`. |
| `botmux open-lark:clear-cache [--json]` | Clear persisted `oc_` / `om_` ID mapping cache. |

---

## Development & Testing

Requires [Bun](https://bun.sh) 1.5.0 (the repo pins `packageManager`); Node 22+ and npm are also needed for the tarball packaging test (`npm pack`/`npm install`) and the Node runtime/MCP probes.

```bash
bun install --frozen-lockfile
bun run test
```

`bun run test` runs:
1. `bun run typecheck` (`bun check`)
2. `bun run build` (Bun native `Bun.build` self-contained ESM bundles + atomic `dist/` swap)
3. `bun run validate` (manifest, exact built `status.features`, `dist/` layout, standalone copy, market entry, zero runtime deps)
4. `bun run test:unit` (anchor matching, strict attachment/base64/inline-ID limits, emoji/member wire fixtures, mention/emoji text filtering, `timingSafeEqual` auth, `0600` storage, cache LRU, dashboard helpers)
5. `bun run test:integration` (strict Mock Open Lark end-to-end coverage for 684-entry emoji catalogs, member list/search, fail-closed media proxying, inline rich/Markdown/Post sending, attachments, binary files, chat/thread quote routing, reaction add/remove, real position pagination, deep read-only search, all 35 MCP tools, redaction/truncation, packaging, and legacy v1 manifest compatibility). The packaging suite also runs the standalone `dist/` and the MCP stdio `initialize`/`tools/list` handshake under both Bun and Node.

The MCP descriptor in `dist/mcp/index.json` keeps `command: ["node", "./mcp/server.js"]`; the bundled `dist/mcp/server.js` is verified to start and complete the stdio handshake under both `node` and `bun`.

---

## License

[MIT](./LICENSE)
