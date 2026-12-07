---
name: open-lark
description: Interact with a user's self-hosted Open Lark /agent/v1 service through the Botmux Open Lark bridge MCP server.
---

# Open Lark Bridge

Use the `open-lark` MCP server to read messages and threads, search indexed content, work with documents, calendars, mail drafts, and todos, and send approved messages or attachments on behalf of the configured Open Lark user.

## Prerequisites

- This plugin is a thin HTTP JSON bridge client and does **not** bundle an Open Lark server.
- The user must run their own Open Lark `/agent/v1` instance and configure its Base URL and Agent Token in the Botmux Open Lark plugin settings.
- Run `open_lark_status` first when connectivity, account selection, or authentication state is uncertain.

## Available Tools

### Connection, Conversations, and Messages

- `open_lark_status` — Verify `/agent/v1/capabilities` and `/agent/v1/me`, inspect readiness, and read the optional bridge feature advertisement.
- `open_lark_resolve_chat` — Resolve an `oc_...` open chat ID into a numeric `feedId`.
- `open_lark_list_conversations` — List visible conversations without changing unread state.
- `open_lark_list_messages` — Read recent messages with legacy cursor or `beforePosition` pagination; never marks messages read.
- `open_lark_list_members` — List conversation members and bot/user numeric IDs.
- `open_lark_get_message` — Read one message detail after safe numeric/`om_...` resolution.
- `open_lark_get_thread` — Read the thread message flow containing a message with `beforePosition` + `limit` pagination; never changes thread read position.
- `open_lark_get_message_context` — Read bounded context around a message.
- `open_lark_send_message` — Send a top-level message, thread reply, or single-message quote. Supports `mentionBot`, `clientRequestId`, `replyToMessageId` / `replyToAnchor`, and image/file attachments.
- `open_lark_add_reaction` — Add an emoji reaction after user approval.
- `open_lark_remove_reaction` — Remove an emoji reaction; requires `confirm: true` after user approval.

### Search

- `open_lark_search` — General search, or in-chat search when `chatId` is supplied.
- `open_lark_search_messages` — Message search through read-only `POST /agent/v1/search/page`, with optional conversation, time window, all-history, limit, and cursor filters. An empty query is valid with a time window.
- `open_lark_search_people` — Search people.
- `open_lark_search_documents` — Search documents.

### Documents, Wiki, Sheets, and Bitable

- `open_lark_read_document` — Read supported document/wiki/sheet/bitable content by its document `url`.
- `open_lark_list_recent_documents` — List recently accessible documents.
- `open_lark_list_document_comments` — List comments for a document `url`.
- `open_lark_add_document_comment` — Add `{ url, content }` as a document comment; requires `confirm: true` after user approval.

### Calendar

- `open_lark_list_calendars` — List visible calendars.
- `open_lark_get_calendar_week` — Read an explicit ISO `start` / `end` range of at most 62 days.
- `open_lark_search_calendar` — Search with `query` (sent as `q`, 1–200 chars) and optional ISO `start` / `end`.
- `open_lark_get_calendar_event` — Read one event by ID.
- `open_lark_get_free_busy` — Read free/busy for 1–20 numeric `userIds` over an ISO `start` / `end` range of at most 14 days.
- `open_lark_create_calendar_event` — Create with required `calendarId`, `title`, ISO `startAt` / `endAt`, and optional `attendeeUserIds` / `attendeeEmails`; requires `confirm: true` after user approval.

### Mail

- `open_lark_list_mail_threads` — List mail threads without marking them read.
- `open_lark_search_mail` — Search mail.
- `open_lark_get_mail_thread` — Read one mail thread.
- `open_lark_get_mail_message` — Read one mail message.
- `open_lark_create_mail_draft` — Create a draft only with `to` / `cc` / `bcc` as `{ address, name? }` objects. Direct `html` is preserved; otherwise `text` is HTML-escaped and its line breaks are mapped into `html`. Requires `confirm: true`. This tool **cannot send or deliver mail**.

### Todos

- `open_lark_list_todos` — List todos with the optional bounded `count` query.
- `open_lark_search_todos` — Search todos.
- `open_lark_get_todo` — Read one todo detail by GUID.
- `open_lark_create_todo` — Create with required `summary` and optional `description`, ISO `dueAt`, and numeric `assigneeIds`; requires `confirm: true` after user approval.
- `open_lark_complete_todo` — Complete with `{ completed, scope }` (`scope`: `all`, `self`, or `assignee`); `scope: "assignee"` also requires numeric `assigneeId`. Requires `confirm: true` after user approval.

## Attachments

`open_lark_send_message` accepts at most five attachments per call. Each attachment has `kind: "image" | "file"`, a safe filename, a valid MIME type, and exactly one content source:

- `dataBase64`: canonical standard base64 without a `data:` prefix; or
- `path`: an absolute local path to a regular file approved by the user. Symlinks, hardlinks, special files, wrong-owner files, relative paths, and oversized files are rejected.

Limits are 7 MiB decoded bytes per image, 20 MiB per file, and 25 MiB combined decoded bytes. `text` may be empty only when at least one attachment is present. Single pure images use the image route; captioned/mentioned/multiple images are uploaded and sent together in one rich message. Files are sent as raw bytes, with any approved text sent separately and reported through `extraMessageIds`.

## Safety Rules

1. **Confirm writes.** Always confirm the destination, recipients, content, attachments, event details, comment, or todo transition with the user before sending or modifying anything. For tools with a `confirm` field, set it to `true` only after that explicit approval.
2. **Never fall back to top level.** For `scope: "thread"`, provide `rootMessageId` and, for an `om_...` ID, a high-confidence `rootMessageAnchor`. If resolution fails, the plugin returns `thread_root_not_found`; do not retry as a top-level message.
3. **Preserve quotes.** Use `replyToMessageId` / `replyToAnchor` only for the intended single message. Unresolved quote targets fail closed instead of silently sending an unquoted message.
4. **Read-only retrieval only.** Never call read-position, read-all, unread, acknowledgement, or other mark-read endpoints. `POST /agent/v1/search/page` is used only as a read-only search operation.
5. **Mail drafts are not sent.** `open_lark_create_mail_draft` only creates a draft. Do not claim that mail was delivered, and do not substitute another route to send it.
6. **Protect local files and secrets.** Read only user-approved local attachment paths. Never reveal the Agent Token, authorization headers, base64 attachment bodies, or other credentials. Tool outputs are redacted and oversized responses are truncated; request narrower results when truncation occurs.
7. **Handle ambiguity honestly.** Search candidates must pass high-confidence anchor matching. If a result is ambiguous or not found, report the failure instead of guessing an ID or destination.
