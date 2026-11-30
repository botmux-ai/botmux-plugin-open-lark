---
name: open-lark
description: Interact with a user's self-hosted Open Lark /agent/v1 service through the Botmux Open Lark bridge MCP server.
---

# Open Lark Bridge

Use the `open-lark` MCP server to inspect connection status, resolve Lark chat/message identifiers, list recent messages or members in a conversation, send messages/thread replies, and add emoji reactions on behalf of the configured Open Lark user.

## Prerequisites

- This plugin is a thin HTTP JSON bridge client and does **not** bundle an Open Lark server.
- The user must run their own Open Lark `/agent/v1` instance and configure Base URL and Agent Token in the Botmux Open Lark plugin settings page.

## Available Tools

- `open_lark_status` — Verify `/agent/v1/capabilities` and `/agent/v1/me` connectivity and inspect the active user identity.
- `open_lark_resolve_chat` — Resolve an `oc_...` open chat ID into a numeric `feedId`.
- `open_lark_list_messages` — Read recent messages in a conversation (strictly read-only; never marks conversations as read).
- `open_lark_list_members` — List members of a conversation to find bot or user numeric IDs.
- `open_lark_send_message` — Send a top-level chat message or a thread reply (supports optional `mentionBot` and `clientRequestId` idempotency).
- `open_lark_add_reaction` — Add an emoji reaction to a specific message.

## Safety Rules

1. Always verify `open_lark_status` first if connectivity or authentication state is uncertain.
2. When replying inside a thread (`scope: "thread"`), always pass the exact `rootMessageId` (and `rootMessageAnchor` when resolving an `om_...` ID). Never fall back to posting a thread reply at top level.
3. Never attempt to call mark-read endpoints or reveal/echo the Open Lark Agent Token.
4. Always confirm the destination chat/thread and message content before sending messages on the user's behalf.
