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
  - Send top-level chat messages or thread replies directly as your own Lark identity from the Botmux Dashboard session history modal (automatically triggering Bot native replies when `@Bot` is enabled).
  - Add emoji reactions (`POST /botmux/im-user-bridge/react`).
  - Live bridge & account readiness check (`GET /botmux/im-user-bridge/status`) with short-lived caching.
- **Persistent Bounded ID Mapping Cache**:
  - Atomically persists `oc_... → numeric feedId` and `om_... → numeric messageId` mappings with bounded LRU eviction (`0600` permissions).
  - Thread-root resolution resolves `om_...` via cache, optional read-only lookup route, or precision anchor matching over read-only `GET /agent/v1/conversations/:feedId/messages?tail=1&limit=100` (**never calls mark-read endpoints**, and fails closed with `404 thread_root_not_found` rather than misposting to top-level chat).
  - Automatic `@Bot` resolution via cached `GET /agent/v1/conversations/:feedId/members?limit=50`, generating valid `rich` mentions and `@<botName> ` prefix (skipped automatically in 1-on-1 direct chats).
  - `clientRequestId` in-flight + short-term idempotency cache to prevent duplicate sends on network retries.
- **Prerequisites Gate (`botmux.prerequisites: true`)**:
  - Verifies configured `baseUrl` (default `http://127.0.0.1:8081`), Agent Token, and live reachability of `GET /agent/v1/capabilities` before enabling.
- **Dashboard Configuration Page & Integrated Prerequisite Dialog**:
  - Configure Base URL, Agent Token (write-only password field, never echoed back), optional Account Index (`X-Open-Lark-Account`), and test connectivity in real time.
- **Lightweight Agent MCP Server & Skill**:
  - Zero-dependency stdio MCP server (`dist/mcp/server.js`) and Skill (`dist/skills/open-lark/SKILL.md`) exposing clean `/agent/v1/...` HTTP JSON tools for coding agents.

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
VERSION="0.1.0"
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
VERSION="0.1.0"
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

### Security Model

- **Loopback Only**: Service HTTP listener strictly binds to `127.0.0.1` and rejects non-loopback peers, invalid `Host` headers, and browser `Origin` headers.
- **Fail-Closed Host Auth**: Every `/botmux/im-user-bridge/*` request requires `Authorization: Bearer <BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN>` verified using constant-time `crypto.timingSafeEqual`. Missing/unconfigured/mismatched tokens always fail closed with `401` / `403`.
- **Token Isolation & `0600` Storage**:
  - Open Lark Agent Token is stored exclusively in `$BOTMUX_PLUGIN_HOME/private/agent.token` (`0600` inside `0700` `private/` directory) via atomic `O_CREAT | O_EXCL | O_NOFOLLOW` writes.
  - Non-secret settings (`baseUrl`, `accountIndex`, `service.port`) live in `config.json` without the token.
  - All API responses, error messages, and MCP outputs are scrubbed by `SecretRegistry` so secrets are never echoed or logged.
  - Redirects from Open Lark endpoints are refused fail-closed so the Agent Token can never be forwarded to an untrusted host.
- **Strictly Read-Only Message Lookup**: Anchor-based `om_... → messageId` resolution only calls `GET /agent/v1/conversations/:feedId/messages` and never invokes any mark-read or read-receipt API.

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
4. `npm run test:unit` (anchor matching, `timingSafeEqual` auth, `0600` storage, cache LRU, dashboard helpers)
5. `npm run test:integration` (full end-to-end tests against a built-in Mock Open Lark HTTP Server covering `imUserBridge` status/send/react, prerequisites, settings, CLI, MCP stdio, and tarball packaging under Node & Bun)

---

## License

[MIT](./LICENSE)
