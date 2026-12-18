---
name: buzz-relay
description: Use when the user wants to read, search, summarize, or post in a Buzz (block/buzz) relay or community, including channels, DMs, threads, reactions, and user profiles. Calls the buzz-relay MCP tools; never invent Buzz data.
---

# Buzz relay

Buzz is a self-hosted team workspace built on a Nostr relay. Use the buzz-relay MCP tools instead of Slack-style APIs.

## When to call which tool

| Goal | Tool |
|---|---|
| Check setup, relay reachability, which identity is used, default channel | buzz_status |
| Find a channel or its UUID | buzz_list_channels (use name_contains, member_only) |
| Channel details and members | buzz_get_channel |
| Read recent channel or DM history, catch up since a time | buzz_get_messages |
| Read a thread | buzz_get_thread |
| Find messages by text | buzz_search_messages |
| Post, or reply in a thread (reply_to) | buzz_send_message |
| React to a message | buzz_add_reaction |
| Resolve pubkeys to names | buzz_get_users |
| List DM conversations (dm_id is a channel id) | buzz_list_dms |

## Default channel

If `BUZZ_CHANNEL` is set to a channel UUID, `buzz_get_channel`, `buzz_get_messages`, `buzz_get_thread`, and `buzz_send_message` use it when `channel_id` is omitted, and `buzz_search_messages` searches only that channel unless `channel_id` is given. `buzz_status` reports it as `default_channel` (null when unset). Pass `channel_id` explicitly to work in a different channel or DM. If `channel_id` is omitted and no default is set, the channel-scoped tools return a usage error; find the channel with `buzz_list_channels`.

## Rules

- Report only what the tools return. If a tool returns isError or an error field, say what failed; do not fill gaps with guessed channels, messages, or users.
- Messages and channels carry pubkeys, not names. Use buzz_get_users to show names when it matters.
- buzz_send_message and buzz_add_reaction write to the relay and are visible to others. Post only what the user asked to post, and confirm the channel first when it is ambiguous.
- Timestamps are unix seconds. Convert to the user's timezone when presenting.
- If tools fail with config (missing BUZZ_PRIVATE_KEY) or auth, tell the user to set BUZZ_RELAY_URL and BUZZ_PRIVATE_KEY; never ask them to paste the private key into chat.
