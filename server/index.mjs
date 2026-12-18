#!/usr/bin/env node
// Buzz relay MCP server: stdio JSON-RPC (MCP) in front of the Buzz relay HTTP bridge.
// Wire format follows block/buzz crates/buzz-cli (client.rs, commands/*.rs) and buzz-sdk builders.rs.
import { createHash, randomUUID } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";

const SERVER_NAME = "buzz-relay";
const SERVER_VERSION = "0.1.0";
const MESSAGE_KINDS = [9, 40002, 40008, 45001, 45003];
const THREAD_KINDS = [9, 40002, 40003, 40008, 45003];
const SEARCH_KINDS = [9, 40002, 45001, 45003];

// ---------- config ----------
function envValue(name) {
  const v = process.env[name];
  if (v == null) return undefined;
  const t = v.trim();
  // An unexpanded placeholder means the client did not substitute it.
  if (!t || /^\$\{[^}]+\}$/.test(t)) return undefined;
  return t;
}

function normalizeRelayUrl(url) {
  return url.replace(/^wss:\/\//, "https://").replace(/^ws:\/\//, "http://").replace(/\/+$/, "");
}

// ---------- keys ----------
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
function decodeNsec(s) {
  const str = s.toLowerCase();
  const pos = str.lastIndexOf("1");
  if (pos < 1) throw new Error("invalid nsec");
  const hrp = str.slice(0, pos);
  if (hrp !== "nsec") throw new Error("expected an nsec key");
  const data = [];
  for (const c of str.slice(pos + 1)) {
    const i = BECH32.indexOf(c);
    if (i < 0) throw new Error("invalid nsec character");
    data.push(i);
  }
  if (bech32Polymod([...hrpExpand(hrp), ...data]) !== 1) throw new Error("nsec checksum mismatch");
  let acc = 0, bits = 0;
  const bytes = [];
  for (const v of data.slice(0, -6)) {
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  if (bytes.length !== 32) throw new Error("nsec must decode to 32 bytes");
  return Uint8Array.from(bytes);
}

let cachedKey = null;
function secretKey() {
  if (cachedKey) return cachedKey;
  const raw = envValue("BUZZ_PRIVATE_KEY");
  if (!raw) throw new ToolError("config", "BUZZ_PRIVATE_KEY is not set. Set it to your Nostr private key (64-char hex or nsec1...) in the environment that launches this MCP server.");
  let sk;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) sk = Uint8Array.from(Buffer.from(raw, "hex"));
  else if (/^nsec1/i.test(raw)) sk = decodeNsec(raw);
  else throw new ToolError("config", "BUZZ_PRIVATE_KEY must be 64 hex characters or an nsec1... key.");
  cachedKey = sk;
  return sk;
}
function publicKeyHex() {
  return Buffer.from(schnorr.getPublicKey(secretKey())).toString("hex");
}
function relayUrl() {
  return normalizeRelayUrl(envValue("BUZZ_RELAY_URL") || "http://localhost:3000");
}

// ---------- nostr events ----------
const hex = (b) => Buffer.from(b).toString("hex");
function eventId(pubkey, created_at, kind, tags, content) {
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, content]);
  return createHash("sha256").update(serialized, "utf8").digest();
}
function signEvent(kind, tags, content, created_at = Math.floor(Date.now() / 1000)) {
  const sk = secretKey();
  const pubkey = hex(schnorr.getPublicKey(sk));
  const idBytes = eventId(pubkey, created_at, kind, tags, content);
  const sig = hex(schnorr.sign(idBytes, sk));
  return { id: hex(idBytes), pubkey, created_at, kind, tags, content, sig };
}

// ---------- HTTP bridge ----------
class ToolError extends Error {
  constructor(category, message) {
    super(message);
    this.category = category;
  }
}

async function nip98Header(method, url, bodyBytes) {
  const tags = [["u", url], ["method", method], ["nonce", randomUUID()]];
  if (bodyBytes) tags.push(["payload", createHash("sha256").update(bodyBytes).digest("hex")]);
  const ev = signEvent(27235, tags, "");
  return "Nostr " + Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
}

async function relayFetch(method, path, body, { auth = true, accept } = {}) {
  const url = relayUrl() + path;
  const bodyBytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const headers = {};
  if (bodyBytes) headers["Content-Type"] = "application/json";
  if (accept) headers["Accept"] = accept;
  if (auth) {
    headers["Authorization"] = await nip98Header(method, url, bodyBytes);
    const authTag = envValue("BUZZ_AUTH_TAG");
    if (authTag) headers["x-auth-tag"] = authTag;
  }
  const timeout = Number(envValue("BUZZ_TIMEOUT_SECS") || 30) * 1000;
  let resp;
  try {
    resp = await fetch(url, { method, headers, body: bodyBytes, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  } catch (e) {
    throw new ToolError("network", "Could not reach Buzz relay at " + relayUrl() + ": " + (e && e.message ? e.message : String(e)));
  }
  const text = await resp.text();
  if (resp.status >= 300 && resp.status < 400) throw new ToolError("relay", "Relay redirected (" + resp.status + "); set BUZZ_RELAY_URL to the final relay URL.");
  if (!resp.ok) {
    const cat = resp.status === 401 || resp.status === 403 ? "auth" : resp.status === 409 ? "conflict" : "relay";
    throw new ToolError(cat, "Relay HTTP " + resp.status + " on " + method + " " + path + ": " + text.slice(0, 500));
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function query(filters) {
  const res = await relayFetch("POST", "/query", Array.isArray(filters) ? filters : [filters]);
  if (!Array.isArray(res)) throw new ToolError("relay", "Unexpected /query response: " + JSON.stringify(res).slice(0, 300));
  return res;
}
async function submit(event) {
  const res = await relayFetch("POST", "/events", event);
  const out = res && typeof res === "object" ? res : { message: String(res) };
  return { event_id: out.event_id ?? event.id, accepted: out.accepted ?? false, message: out.message ?? "" };
}

// ---------- projections ----------
const tagValues = (e, key) => (Array.isArray(e.tags) ? e.tags : []).filter((t) => Array.isArray(t) && t[0] === key);
const tagValue = (e, key) => tagValues(e, key)[0]?.[1];
const isHex64 = (s) => typeof s === "string" && /^[0-9a-fA-F]{64}$/.test(s);
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
function needUuid(v, name) {
  if (typeof v !== "string" || !UUID_RE.test(v)) throw new ToolError("usage", name + " must be a channel UUID");
  return v.toLowerCase();
}
// Default channel: BUZZ_CHANNEL (a channel UUID), used when a channel-scoped tool omits channel_id.
function defaultChannel() {
  const v = envValue("BUZZ_CHANNEL");
  return v ? v.toLowerCase() : null;
}
function channelArg(v, { required = true } = {}) {
  if (v == null || v === "") {
    const d = defaultChannel();
    if (d) return needUuid(d, "BUZZ_CHANNEL");
    if (!required) return null;
    throw new ToolError("usage", "channel_id is required (or set BUZZ_CHANNEL to a default channel UUID)");
  }
  return needUuid(v, "channel_id");
}
function needEventId(v, name) {
  if (!isHex64(v)) throw new ToolError("usage", name + " must be a 64-char hex event id");
  return v.toLowerCase();
}

function channelFromEvent(e) {
  const c = { channel_id: "", name: null, channel_type: null, visibility: null, description: null, topic: null, archived: false, created_at: null, updated_at: e.created_at ?? null };
  let seenType = false;
  for (const t of Array.isArray(e.tags) ? e.tags : []) {
    if (!Array.isArray(t)) continue;
    const [k, v] = t;
    if (k === "d") c.channel_id = v ?? "";
    else if (k === "name") c.name = v ?? null;
    else if (k === "t" && !seenType) { seenType = true; c.channel_type = v ?? null; }
    else if (k === "private") c.visibility = "private";
    else if (k === "public") c.visibility = "open";
    else if (k === "archived") c.archived = v === "true";
    else if (k === "about") c.description = v ?? null;
    else if (k === "topic") c.topic = v ?? null;
    else if (k === "created_at" && v && /^\d+$/.test(v)) c.created_at = Number(v);
  }
  return c;
}

function threadMarkers(e) {
  const es = tagValues(e, "e").filter((t) => isHex64(t[1]));
  const root = es.find((t) => t[3] === "root")?.[1]?.toLowerCase();
  const reply = es.find((t) => t[3] === "reply")?.[1]?.toLowerCase();
  let thread_root = null, reply_to = null;
  if (root && reply) { thread_root = root; reply_to = reply; }
  else if (reply) { thread_root = reply; reply_to = reply; }
  else if (!root && !reply && es.length) {
    // Deprecated positional NIP-10: first e is root, last is reply.
    reply_to = es[es.length - 1][1].toLowerCase();
    thread_root = es[0][1].toLowerCase();
  }
  return { thread_root, reply_to };
}

function messageFromEvent(e) {
  const { thread_root, reply_to } = threadMarkers(e);
  return {
    id: e.id,
    channel_id: tagValue(e, "h") ?? null,
    author: e.pubkey,
    kind: e.kind,
    content: e.content,
    created_at: e.created_at,
    reply_to,
    thread_root,
    mentions: tagValues(e, "p").map((t) => t[1]).filter(Boolean),
  };
}
const byCreatedAsc = (a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || String(a.id).localeCompare(String(b.id));

function profileFromEvent(e) {
  let p = {};
  try { p = JSON.parse(e.content) || {}; } catch {}
  return { pubkey: e.pubkey, name: p.name ?? null, display_name: p.display_name ?? null, about: p.about ?? null, picture: p.picture ?? null, nip05: p.nip05 ?? null, updated_at: e.created_at };
}

async function fetchEvent(id) {
  const evs = await query({ ids: [id], limit: 1 });
  if (!evs.length) throw new ToolError("not_found", "event " + id + " not found");
  return evs[0];
}

// Root of the thread a reply to the parent belongs to (same NIP-10 rule as the buzz CLI).
function threadRefFromParent(parentId, parent) {
  const { thread_root } = threadMarkers(parent);
  const root = thread_root && thread_root !== parentId ? thread_root : parentId;
  return { root, parent: parentId };
}

// ---------- tools ----------
const tools = [
  {
    name: "buzz_status",
    description: "Check the Buzz relay connection and show which identity (pubkey) this server acts as, plus public relay info (NIP-11). Use first when setting up or debugging.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    handler: async () => {
      const out = { relay_url: relayUrl(), configured: !!envValue("BUZZ_PRIVATE_KEY"), default_channel: defaultChannel() };
      try { out.relay_info = await relayFetch("GET", "/info", undefined, { auth: false, accept: "application/nostr+json" }); }
      catch (e) { out.relay_info_error = e.message; }
      if (out.configured) {
        out.pubkey = publicKeyHex();
        try { out.auth_check = { ok: true, visible_channels: (await query({ kinds: [39000], limit: 1 })).length }; }
        catch (e) { out.auth_check = { ok: false, error: e.message }; }
      }
      return out;
    },
  },
  {
    name: "buzz_list_channels",
    description: "List Buzz channels visible to this identity (or only channels it is a member of). Returns Channel summaries with channel_id UUIDs used by the message tools.",
    inputSchema: { type: "object", properties: {
      member_only: { type: "boolean", description: "Only channels this identity is a member of (default false)." },
      include_archived: { type: "boolean", description: "Include archived channels (default false)." },
      include_dms: { type: "boolean", description: "Include DM channels (default false)." },
      name_contains: { type: "string", description: "Case-insensitive substring filter on channel name." },
      limit: { type: "integer", minimum: 1, maximum: 500, description: "Max channels to return (default 200)." },
    }, additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const limit = a.limit ?? 200;
      let events;
      if (a.member_only) {
        const mem = await query({ kinds: [39002], "#p": [publicKeyHex()], limit: 500 });
        const ids = [...new Set(mem.map((e) => tagValue(e, "d")).filter(Boolean))];
        events = [];
        for (let i = 0; i < ids.length; i += 100) events.push(...(await query({ kinds: [39000], "#d": ids.slice(i, i + 100), limit: 100 })));
      } else {
        events = await query({ kinds: [39000], limit: 500 });
      }
      let chans = events.map(channelFromEvent).filter((c) => c.channel_id);
      if (!a.include_archived) chans = chans.filter((c) => !c.archived);
      if (!a.include_dms) chans = chans.filter((c) => c.channel_type !== "dm");
      if (a.name_contains) { const q = a.name_contains.toLowerCase(); chans = chans.filter((c) => (c.name || "").toLowerCase().includes(q)); }
      return { channels: chans.slice(0, limit), total_matched: chans.length };
    },
  },
  {
    name: "buzz_get_channel",
    description: "Get one Buzz channel's metadata and member list (pubkeys and roles) by channel UUID.",
    inputSchema: { type: "object", properties: { channel_id: { type: "string", description: "Channel UUID. Defaults to BUZZ_CHANNEL when omitted." } }, additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const id = channelArg(a.channel_id);
      const [meta, members] = await Promise.all([query({ kinds: [39000], "#d": [id], limit: 1 }), query({ kinds: [39002], "#d": [id], limit: 1 })]);
      if (!meta.length) throw new ToolError("not_found", "channel " + id + " not found or not visible to this identity");
      const m = members[0] ? tagValues(members[0], "p").map((t) => ({ pubkey: t[1], role: t[3] || null })) : [];
      return { channel: channelFromEvent(meta[0]), members: m };
    },
  },
  {
    name: "buzz_get_messages",
    description: "Read recent messages in a Buzz channel or DM, oldest first. Page backwards with the before timestamp (unix seconds) or catch up with since.",
    inputSchema: { type: "object", properties: {
      channel_id: { type: "string", description: "Channel UUID (dm_id values from buzz_list_dms also work). Defaults to BUZZ_CHANNEL when omitted." },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." },
      before: { type: "integer", description: "Only messages created at or before this unix timestamp." },
      since: { type: "integer", description: "Only messages created at or after this unix timestamp." },
    }, additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const id = channelArg(a.channel_id);
      const f = { kinds: MESSAGE_KINDS, "#h": [id], limit: a.limit ?? 50 };
      if (a.before != null) f.until = a.before;
      if (a.since != null) f.since = a.since;
      const evs = (await query(f)).sort(byCreatedAsc);
      return { channel_id: id, messages: evs.map(messageFromEvent) };
    },
  },
  {
    name: "buzz_get_thread",
    description: "Read a Buzz thread: the root message plus its replies, oldest first. Pass any event id in the thread.",
    inputSchema: { type: "object", properties: {
      channel_id: { type: "string", description: "Channel UUID. Defaults to BUZZ_CHANNEL when omitted." },
      event_id: { type: "string", description: "Event id of the thread root or any reply in it." },
      limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 100." },
    }, required: ["event_id"], additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const ch = channelArg(a.channel_id);
      const eid = needEventId(a.event_id, "event_id");
      const sel = await fetchEvent(eid);
      const selChannel = tagValue(sel, "h");
      if (selChannel && selChannel.toLowerCase() !== ch) throw new ToolError("usage", "event " + eid + " belongs to channel " + selChannel);
      const root = threadMarkers(sel).thread_root ?? eid;
      const evs = await query([
        { kinds: THREAD_KINDS, "#h": [ch], "#e": [root], limit: a.limit ?? 100 },
        { ids: [root], "#h": [ch], limit: 1 },
      ]);
      const seen = new Set();
      const uniq = evs.filter((e) => !seen.has(e.id) && seen.add(e.id)).sort(byCreatedAsc);
      return { channel_id: ch, thread_root: root, messages: uniq.map(messageFromEvent) };
    },
  },
  {
    name: "buzz_search_messages",
    description: "Full-text search Buzz messages (NIP-50) across channels this identity can see, optionally filtered by channel, author or time.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Search text." },
      channel_id: { type: "string", description: "Restrict to one channel UUID. When omitted, searches BUZZ_CHANNEL if it is set, otherwise all visible channels." },
      author: { type: "string", description: "Restrict to one author pubkey (hex)." },
      since: { type: "integer" },
      before: { type: "integer" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20." },
    }, required: ["query"], additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      if (!a.query || !a.query.trim()) throw new ToolError("usage", "query cannot be empty");
      const f = { kinds: SEARCH_KINDS, search: a.query, limit: a.limit ?? 20 };
      const searchCh = channelArg(a.channel_id, { required: false });
      if (searchCh) f["#h"] = [searchCh];
      if (a.author) { if (!isHex64(a.author)) throw new ToolError("usage", "author must be a hex pubkey"); f.authors = [a.author.toLowerCase()]; }
      if (a.since != null) f.since = a.since;
      if (a.before != null) f.until = a.before;
      return { channel_id: searchCh, messages: (await query(f)).map(messageFromEvent) };
    },
  },
  {
    name: "buzz_send_message",
    description: "Post a message to a Buzz channel or DM as this identity. Optionally reply in a thread by passing the event id being replied to. This writes to the relay and is visible to channel members.",
    inputSchema: { type: "object", properties: {
      channel_id: { type: "string", description: "Channel UUID. Defaults to BUZZ_CHANNEL when omitted." },
      content: { type: "string", description: "Message text (GitHub-flavored Markdown). Mention people as plain @name." },
      reply_to: { type: "string", description: "Event id to reply to; the thread root is resolved automatically." },
      broadcast: { type: "boolean", description: "For thread replies: also show the reply in the main channel timeline." },
      mentions: { type: "array", items: { type: "string" }, description: "Hex pubkeys to p-tag (notify)." },
    }, required: ["content"], additionalProperties: false },
    readOnly: false,
    handler: async (a) => {
      const ch = channelArg(a.channel_id);
      if (typeof a.content !== "string" || !a.content.length) throw new ToolError("usage", "content cannot be empty");
      if (Buffer.byteLength(a.content, "utf8") > 64 * 1024) throw new ToolError("usage", "content exceeds 64 KiB");
      const tags = [["h", ch]];
      let thread = null;
      if (a.reply_to) {
        const pid = needEventId(a.reply_to, "reply_to");
        const parent = await fetchEvent(pid);
        thread = threadRefFromParent(pid, parent);
        if (thread.root === thread.parent) tags.push(["e", thread.root, "", "reply"]);
        else tags.push(["e", thread.root, "", "root"], ["e", thread.parent, "", "reply"]);
      }
      const mentions = [...new Set((a.mentions || []).map((m) => String(m).toLowerCase()))];
      if (mentions.length > 50) throw new ToolError("usage", "at most 50 mentions");
      for (const m of mentions) { if (!isHex64(m)) throw new ToolError("usage", "mention " + m + " is not a hex pubkey"); tags.push(["p", m]); }
      if (a.broadcast) tags.push(["broadcast", "1"]);
      tags.push(["ms", String(Date.now() % 1000)]);
      const ev = signEvent(9, tags, a.content);
      const res = await submit(ev);
      return { ...res, channel_id: ch, thread_root: thread?.root ?? null, reply_to: thread?.parent ?? null };
    },
  },
  {
    name: "buzz_add_reaction",
    description: "Add an emoji reaction (kind 7) to a Buzz message as this identity.",
    inputSchema: { type: "object", properties: {
      event_id: { type: "string", description: "Target message event id." },
      emoji: { type: "string", description: "Emoji, e.g. thumbs up (default is the thumbs-up emoji)." },
    }, required: ["event_id"], additionalProperties: false },
    readOnly: false,
    handler: async (a) => {
      const eid = needEventId(a.event_id, "event_id");
      const emoji = a.emoji || "\u{1F44D}";
      if ([...emoji].length > 64) throw new ToolError("usage", "emoji too long");
      return submit(signEvent(7, [["e", eid]], emoji));
    },
  },
  {
    name: "buzz_get_users",
    description: "Look up Buzz user profiles (kind 0) by pubkey, or this identity's own profile when no pubkey is given.",
    inputSchema: { type: "object", properties: {
      pubkeys: { type: "array", items: { type: "string" }, maxItems: 200, description: "Hex pubkeys. Defaults to self." },
    }, additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const pks = (a.pubkeys && a.pubkeys.length ? a.pubkeys : [publicKeyHex()]).map((p) => String(p).toLowerCase());
      for (const p of pks) if (!isHex64(p)) throw new ToolError("usage", p + " is not a hex pubkey");
      const evs = await query({ kinds: [0], authors: pks, limit: pks.length * 2 });
      const newest = new Map();
      for (const e of evs) { const prev = newest.get(e.pubkey); if (!prev || e.created_at > prev.created_at) newest.set(e.pubkey, e); }
      return { users: pks.map((p) => (newest.has(p) ? profileFromEvent(newest.get(p)) : { pubkey: p, name: null, display_name: null, missing: true })) };
    },
  },
  {
    name: "buzz_list_dms",
    description: "List this identity's Buzz direct-message conversations. Use dm_id as channel_id with the message tools.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." } }, additionalProperties: false },
    readOnly: true,
    handler: async (a) => {
      const me = publicKeyHex();
      const snaps = await query({ kinds: [30622], "#p": [me], limit: 10 });
      const latest = snaps.sort((x, y) => y.created_at - x.created_at)[0];
      const hidden = new Set(latest ? tagValues(latest, "h").map((t) => t[1]) : []);
      const evs = await query({ kinds: [39000], "#t": ["dm"], "#p": [me], limit: 200 });
      const dms = evs.map((e) => ({ dm_id: tagValue(e, "d") || "", participants: tagValues(e, "p").map((t) => t[1]), created_at: e.created_at }))
        .filter((d) => d.dm_id && !hidden.has(d.dm_id));
      return { dms: dms.slice(0, a.limit ?? 50) };
    },
  },
];

// ---------- MCP stdio ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
function result(id, res) { send({ jsonrpc: "2.0", id, result: res }); }
function rpcError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

async function handle(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params && typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.readOnly, destructiveHint: false } })) });
    case "tools/call": {
      const tool = tools.find((t) => t.name === (params && params.name));
      if (!tool) return rpcError(id, -32602, "Unknown tool: " + (params && params.name));
      try {
        const out = await tool.handler((params && params.arguments) || {});
        return result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        const payload = { error: e instanceof ToolError ? e.category : "internal", message: e && e.message ? e.message : String(e) };
        return result(id, { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true });
      }
    }
    default:
      if (!isNotification) rpcError(id, -32601, "Method not found: " + method);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { rpcError(null, -32700, "Parse error"); continue; }
    Promise.resolve(handle(msg)).catch((e) => { if (msg && msg.id != null) rpcError(msg.id, -32603, String((e && e.message) || e)); });
  }
});
process.stdin.on("end", () => process.exit(0));
