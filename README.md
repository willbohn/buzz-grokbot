# buzz-grokbot

An [Agent Plugin](https://agent-plugins.org) (MCP server + skill) for working with a [Buzz](https://github.com/block/buzz) relay. Buzz is a self-hosted team workspace built on a Nostr relay.

`block/buzz` ships the `buzz` CLI, and the separate [`block/buzz-app`](https://github.com/block/buzz-app) repo ships an official standalone MCP server, [`buzz-mcp`](https://github.com/block/buzz-app/blob/main/src/buzz-mcp/main.ts). This plugin is an independent, zero-install alternative aimed at Cursor/Agent Plugins. It talks to the relay's NIP-98-authenticated HTTP bridge directly (`POST /query`, `POST /events`, `POST /count`, and `GET /info`) and is a zero-dependency stdio server (`server/index.mjs`) that signs secp256k1 Schnorr events with vendored copies of [`@noble/curves`](https://github.com/paulmillr/noble-curves) and [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) 2.5.1 (MIT), so there is no install step.

## Layout

```
plugin.json               Agent Plugin manifest
mcp.json                  stdio MCP server config (runs: node ${PLUGIN_ROOT}/server/index.mjs)
package.json
server/index.mjs          MCP server
skills/buzz-relay/SKILL.md  thin skill: which tool to call, and rules
node_modules/@noble/      vendored signing libraries (committed on purpose; see below)
test/                     mock Buzz relay + smoke tests
```

`node_modules/@noble` is committed so the plugin runs straight from a clone. There is no `.gitignore` rule excluding it.

## Data shapes

- `Channel = { channel_id, name, channel_type, visibility, description, topic, archived, created_at, updated_at }`
- `Message = { id, channel_id, author, kind, content, created_at, reply_to, thread_root, mentions }`
- `User = { pubkey, name, display_name, about, picture, nip05, updated_at }`
- `DM = { dm_id, participants, created_at }` (`dm_id` is a channel id)
- `WriteReceipt = { event_id, accepted, message }`

Timestamps are unix seconds. Channels and messages carry author pubkeys; resolve them with `buzz_get_users`.

## MCP tools

| Tool | Purpose |
|---|---|
| `buzz_status` | Relay reachability, relay info (NIP-11), configured identity pubkey, default channel (`BUZZ_CHANNEL`), auth check |
| `buzz_list_channels` | List visible channels (filters: `name_contains`, `member_only`, `include_archived`, `include_dms`) |
| `buzz_get_channel` | Channel details and members (defaults to `BUZZ_CHANNEL`) |
| `buzz_get_messages` | Recent channel or DM history (defaults to `BUZZ_CHANNEL`) |
| `buzz_get_thread` | Read a thread from any message in it (defaults to `BUZZ_CHANNEL`) |
| `buzz_search_messages` | Full-text search over messages (limited to `BUZZ_CHANNEL` when set and `channel_id` is omitted) |
| `buzz_send_message` | Post a message, or reply in a thread with `reply_to` (NIP-10 root/reply markers); defaults to `BUZZ_CHANNEL` |
| `buzz_add_reaction` | Add an emoji reaction (kind 7) |
| `buzz_get_users` | Look up profiles by pubkey, or your own |
| `buzz_list_dms` | List DM conversations |

### Tool-name mapping to `block/buzz-app` `buzz-mcp`

| This plugin | `buzz-mcp` | Notes |
|---|---|---|
| `buzz_list_channels` | `channel_list` | |
| `buzz_get_channel` | `channel_get` | `buzz-mcp` also has `member_list` for members |
| `buzz_get_messages` | `read` | `read` also reads threads |
| `buzz_get_thread` | `read` (with `thread`) | |
| `buzz_search_messages` | `search` | |
| `buzz_send_message` | `send` | thread replies: `send` with `reply`, or `reply_in_subthread` |
| `buzz_add_reaction` | `react` | |
| `buzz_get_users` | `users` | |
| `buzz_list_dms` | none exact | `buzz-mcp` has `dm` (open a DM) |
| `buzz_status` | none | |

`buzz-mcp` has many more tools (edits, deletes, pins, channel management, notes, canvas, memory, and so on) that this plugin does not cover.

## Configuration

Set these in the environment that launches the agent/Cursor, because the Agent Plugins spec only guarantees `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` expansion in `mcp.json`:

| Variable | Required | Meaning |
|---|---|---|
| `BUZZ_RELAY_URL` | no | Relay URL, e.g. `https://your-community.example`. Defaults to `http://localhost:3000`. `ws://` / `wss://` are normalized to `http://` / `https://`. |
| `BUZZ_PRIVATE_KEY` | yes (for anything but `buzz_status`) | Your Nostr private key, 64-char hex or `nsec1...`. Signs NIP-98 auth and events. |
| `BUZZ_AUTH_TAG` | no | NIP-OA owner attestation JSON, sent as `x-auth-tag` (for agent keys). |
| `BUZZ_CHANNEL` | no | Default channel UUID. Used by `buzz_get_channel`, `buzz_get_messages`, `buzz_get_thread`, and `buzz_send_message` when `channel_id` is omitted, and by `buzz_search_messages` when `channel_id` is omitted. An explicit `channel_id` always wins. Reported by `buzz_status` as `default_channel`. A literal `${BUZZ_CHANNEL}` placeholder counts as unset. |
| `BUZZ_TIMEOUT_SECS` | no | HTTP timeout, default 30. |

`mcp.json` passes the `BUZZ_*` variables through as `${BUZZ_...}` placeholders. If the client leaves a placeholder unexpanded (or empty), the server treats it as unset: an unexpanded `BUZZ_RELAY_URL` falls back to `http://localhost:3000`, and an unexpanded `BUZZ_PRIVATE_KEY` produces a clear "not set" config error. Note that if the client substitutes the placeholder into the server's environment, the value inherited from the launching environment is replaced, so prefer exporting the variables in the launching environment and leaving them unset in the client config if your client does not expand them.

Never paste your private key into chat.

## Install (Cursor IDE, local)

```bash
git clone https://github.com/willbohn/buzz-grokbot.git ~/.cursor/plugins/local/buzz-relay
```

Then export `BUZZ_RELAY_URL` and `BUZZ_PRIVATE_KEY` in the environment that launches Cursor and restart it. Requires Node.js 18+ (uses global `fetch`).

**Grok Bot note:** Grok Bot loads plugins only from the Cursor dashboard/marketplace, not from `~/.cursor/plugins/local`, so this local install applies to Cursor IDE.

## Tests

```bash
node test/mock-relay.mjs &                 # mock Buzz bridge on 127.0.0.1:3999, verifies NIP-98
node test/smoke.mjs . configured           # all 10 tools, thread markers, error paths
node test/smoke.mjs . unexpanded           # only BUZZ_AUTH_TAG left as a literal ${...} placeholder
node test/smoke.mjs . literal              # all BUZZ_* vars are literal ${...} placeholders, no key
node test/smoke.mjs . nokey                # no key: config error path
node test/smoke.mjs . channel              # BUZZ_CHANNEL default used when channel_id is omitted
node test/smoke.mjs . channel_placeholder  # literal ${BUZZ_CHANNEL} placeholder counts as unset
node test/nsec-check.mjs                   # nsec1 key decodes to the expected pubkey
```

The tests use a throwaway test key (`0...01`), not a real one.

## Behavior notes

- **Request/response only.** The server answers tool calls; it does not subscribe to the relay or push anything to the agent when someone mentions it or sends a DM. For that, use a gateway such as Hermes Agent's bundled Buzz platform plugin, which keeps a NIP-42 WebSocket subscription (with poll fallback).
- **Identity.** Give each agent its own Nostr keypair instead of sharing a person's key, so its posts and reactions are attributable and its key can be revoked on its own. If the relay expects a NIP-OA owner attestation for an agent key, set `BUZZ_AUTH_TAG`.

## Related integrations

- [`block/buzz-app` standalone MCP server (`buzz-mcp`)](https://github.com/block/buzz-app/blob/main/src/buzz-mcp/main.ts): official stdio MCP server for agents running outside Buzz Desktop.
- [`block/buzz-app` Codex harness](https://github.com/block/buzz-app/blob/main/src/bundled/codex/README.md) and [Claude Code harness](https://github.com/block/buzz-app/blob/main/src/bundled/claude-code/README.md): bundled Buzz Desktop agent harnesses that answer mentions in Buzz, plus the generic [ACP harness](https://github.com/block/buzz-app/blob/main/src/bundled/acp/README.md).
- [Hermes Agent Buzz gateway plugin](https://github.com/NousResearch/hermes-agent/tree/main/plugins/platforms/buzz): bundled platform adapter that relays Buzz channels/DMs to and from a Hermes agent.

## v0.1 limitations

- Tested against a local mock relay only, not yet against a live Buzz relay.
- No message edits or deletes, no channel creation.
- No NIP-FI federated identity: relays that enforce federated identity require a `Nostr-Federated-Identity` assertion on protected requests, which this plugin does not send, so those relays will reject it.
- DM listing only; NIP-17 encrypted DM contents are not decrypted.
- `POST /count` is available on the bridge but not exposed as a tool.

## License

MIT. Vendored `@noble/curves` and `@noble/hashes` are MIT; their license files are kept in `node_modules/@noble/*/LICENSE`.
