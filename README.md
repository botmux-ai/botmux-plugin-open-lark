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
  - Send top-level chat messages, thread replies, and single-message quote replies as your own Lark identity. Images and files are supported, including attachment-only messages and captioned/mentioned multi-image rich messages.<br>支持主会话消息、话题回复、单条消息引用回复，以及纯附件、图片配文和 @Bot 多图富文本消息。
  - Add or remove emoji reactions (`POST /botmux/im-user-bridge/react`).<br>支持添加和取消表情回应。
  - Live bridge/account readiness (`GET /botmux/im-user-bridge/status`) with an optional `features` advertisement. The v1 manifest and `capabilities: ["status", "send", "react"]` remain unchanged for older Botmux releases.<br>状态接口通过可选 `features` 声明扩展能力；v1 manifest 与能力白名单保持不变，旧版 Botmux 可直接忽略新字段。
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
VERSION="0.1.1"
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
VERSION="0.1.1"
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
  "capabilities": ["status", "send", "react"],
  "endpoints": {
    "status": "/botmux/im-user-bridge/status",
    "send": "/botmux/im-user-bridge/send",
    "react": "/botmux/im-user-bridge/react"
  }
}
```

### Backward-Compatible Status & Send Extensions / 向后兼容扩展

Older Botmux releases can ignore this optional status field; it does not alter the manifest schema or capability whitelist.

旧版 Botmux 可自动忽略以下可选状态字段；manifest schema 和能力白名单不变。

```json
{
  "features": {
    "image": true,
    "file": true,
    "quote": true,
    "react": true,
    "maxImageBytes": 7340032,
    "maxFileBytes": 20971520,
    "maxAttachments": 5
  }
}
```

`POST /botmux/im-user-bridge/send` accepts an optional `attachments` array. Each item contains `kind` (`image` or `file`), a safe `name`, a valid `mimeType`, canonical standard `dataBase64` without a `data:` prefix, and optional `size`, `width`, and `height`. Text may be `""` only when at least one attachment exists. Limits are **7 MiB per image**, **20 MiB per file**, **five attachments**, and **25 MiB combined decoded bytes**. The send route accepts at most 38 MiB of JSON; other bridge routes retain their tight body limits.

发送接口新增可选 `attachments` 数组，并严格校验类型、安全文件名、MIME、标准 base64 和解码字节数。单图 7 MiB、单文件 20 MiB、最多 5 个附件、总解码大小 25 MiB；仅发送路由放宽到 38 MiB JSON，其他路由仍保持紧边界。错误响应不会回显 base64 正文或 Token。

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

```bash
npm install --registry=https://registry.npmjs.org/
npm test
```

`npm test` runs:
1. `npm run typecheck` (`tsc --noEmit`)
2. `npm run build` (esbuild self-contained ESM bundles + atomic `dist/` swap)
3. `npm run validate` (manifest, `dist/` layout, standalone copy, market entry, zero runtime deps)
4. `npm run test:unit` (anchor matching, strict attachment/base64 limits, `timingSafeEqual` auth, `0600` storage, cache LRU, dashboard helpers)
5. `npm run test:integration` (Mock Open Lark end-to-end coverage for attachments, binary files, chat/thread quote routing, reaction add/remove, real position pagination, deep read-only search and fail-closed behavior, all 35 MCP tools, redaction/truncation, packaging, and legacy v1 manifest compatibility)

---

## License

[MIT](./LICENSE)
