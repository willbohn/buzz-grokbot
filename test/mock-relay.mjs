// Local mock of the Buzz relay HTTP bridge. Verifies NIP-98 the way buzz-auth/src/nip98.rs does
// (kind 27235, single u + method tags, +/-60 s, payload sha256, id + schnorr signature) and
// serves /info, /query and /events from an in-memory event store.
import http from "node:http";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import fs from "node:fs";

const PORT = Number(process.env.MOCK_PORT || 3999);
const LOG = process.env.MOCK_LOG || "/tmp/buzz-mock-log.jsonl";
const hex = (b) => Buffer.from(b).toString("hex");
const idOf = (e) => createHash("sha256").update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]), "utf8").digest();
function verifyEvent(e) {
  try { const id = idOf(e); return hex(id) === e.id && schnorr.verify(Buffer.from(e.sig, "hex"), id, Buffer.from(e.pubkey, "hex")); } catch { return false; }
}
const normUrl = (u) => { try { const x = new URL(u); x.pathname = x.pathname.replace(/\/+$/, ""); return x.toString(); } catch { return u.toLowerCase(); } };

const CH = "11111111-2222-4333-8444-555555555555";
const store = [];
const seenAuth = new Set();
function add(e) { store.push(e); }
function fixtureKey(b0, b1) { const sk = new Uint8Array(32); for (let i = 0; i < 32; i++) sk[i] = (i * 7 + 11) & 0xff; sk[0] = b0; sk[1] = b1; return sk; }
function signed(sk, kind, tags, content, created_at) {
  const pubkey = hex(schnorr.getPublicKey(sk));
  const e = { pubkey, created_at, kind, tags, content };
  const id = idOf(e);
  return { id: hex(id), ...e, sig: hex(schnorr.sign(id, sk)) };
}
const alice = fixtureKey(5, 1);
const bob = fixtureKey(6, 9);
const T0 = 1797500000;
add(signed(alice, 39000, [["d", CH], ["name", "general"], ["t", "stream"], ["public"], ["about", "General chat"], ["topic", "hello"]], "", T0));
add(signed(alice, 39000, [["d", "22222222-2222-4333-8444-555555555555"], ["name", "random"], ["t", "stream"], ["private"]], "", T0));
add(signed(alice, 39000, [["d", "33333333-2222-4333-8444-555555555555"], ["name", "old"], ["t", "stream"], ["public"], ["archived", "true"]], "", T0));
const m1 = signed(alice, 9, [["h", CH]], "hello **buzz**", T0 + 10);
const m2 = signed(bob, 9, [["h", CH], ["e", m1.id, "", "reply"]], "hi alice", T0 + 20);
const m3 = signed(alice, 9, [["h", CH], ["e", m1.id, "", "root"], ["e", m2.id, "", "reply"]], "nested reply about architecture", T0 + 30);
const m4 = signed(bob, 9, [["h", CH]], "second top-level message", T0 + 40);
[m1, m2, m3, m4].forEach(add);
add(signed(alice, 0, [], JSON.stringify({ name: "alice", display_name: "Alice A", about: "tester" }), T0));
add(signed(bob, 0, [], JSON.stringify({ name: "bob" }), T0));
add(signed(alice, 39002, [["d", CH], ["p", m1.pubkey, "", "owner"], ["p", m2.pubkey, "", "member"]], "", T0));
fs.writeFileSync("/tmp/buzz-mock-fixtures.json", JSON.stringify({ m1: m1.id, m2: m2.id, m3: m3.id, m4: m4.id, alice: m1.pubkey, bob: m2.pubkey }));

function matchFilter(e, f) {
  if (f.ids && !f.ids.includes(e.id)) return false;
  if (f.kinds && !f.kinds.includes(e.kind)) return false;
  if (f.authors && !f.authors.includes(e.pubkey)) return false;
  if (f.since != null && e.created_at < f.since) return false;
  if (f.until != null && e.created_at > f.until) return false;
  for (const [k, vals] of Object.entries(f)) {
    if (k.startsWith("#")) { const tag = k.slice(1); if (!e.tags.some((t) => t[0] === tag && vals.includes(t[1]))) return false; }
  }
  if (f.search) { const q = String(f.search).toLowerCase(); if (!String(e.content).toLowerCase().includes(q)) return false; }
  return true;
}
function runQuery(filters) {
  const out = new Map();
  for (const f of filters) {
    let hits = store.filter((e) => matchFilter(e, f)).sort((a, b) => b.created_at - a.created_at);
    if (f.limit != null) hits = hits.slice(0, f.limit);
    for (const e of hits) out.set(e.id, e);
  }
  return [...out.values()];
}

function checkNip98(req, body, path) {
  const h = req.headers["authorization"];
  if (!h || !h.startsWith("Nostr ")) return "missing Nostr auth";
  let ev;
  try { ev = JSON.parse(Buffer.from(h.slice(6), "base64").toString("utf8")); } catch { return "invalid NIP-98 event JSON"; }
  if (ev.kind !== 27235) return "wrong kind";
  if (!verifyEvent(ev)) return "bad id or signature";
  const us = ev.tags.filter((t) => t[0] === "u");
  const expected = "http://" + req.headers.host + path;
  if (us.length !== 1 || normUrl(us[0][1]) !== normUrl(expected)) return "u tag mismatch: " + (us[0] && us[0][1]) + " vs " + expected;
  const ms = ev.tags.filter((t) => t[0] === "method");
  if (ms.length !== 1 || ms[0][1].toUpperCase() !== req.method) return "method mismatch";
  if (Math.abs(Math.floor(Date.now() / 1000) - ev.created_at) > 60) return "timestamp out of range";
  const ps = ev.tags.filter((t) => t[0] === "payload");
  if (body.length && ps.length !== 1) return "missing payload tag";
  if (ps.length === 1 && ps[0][1] !== createHash("sha256").update(body).digest("hex")) return "payload mismatch";
  if (seenAuth.has(ev.id)) return "replayed auth event";
  seenAuth.add(ev.id);
  return { pubkey: ev.pubkey, nonce: ev.tags.find((t) => t[0] === "nonce")?.[1] ?? null };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const path = req.url;
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "GET" && path === "/info") return reply(200, { name: "Mock Buzz", supported_nips: [1, 11, 29, 42, 50, 98] });
    const auth = checkNip98(req, body, path);
    if (typeof auth === "string") { fs.appendFileSync(LOG, JSON.stringify({ path, auth_error: auth }) + "\n"); return reply(401, { error: "NIP-98: " + auth }); }
    let json; try { json = body.length ? JSON.parse(body.toString("utf8")) : undefined; } catch { return reply(400, { error: "bad json" }); }
    fs.appendFileSync(LOG, JSON.stringify({ path, method: req.method, auth, body: json }) + "\n");
    if (req.method === "POST" && path === "/query") {
      if (!Array.isArray(json)) return reply(400, { error: "filters must be an array" });
      return reply(200, runQuery(json));
    }
    if (req.method === "POST" && path === "/events") {
      if (!verifyEvent(json)) return reply(400, { error: "invalid event signature" });
      if (json.pubkey !== auth.pubkey) return reply(403, { error: "event pubkey does not match auth pubkey" });
      add(json);
      return reply(200, { event_id: json.id, accepted: true, message: "" });
    }
    reply(404, { error: "not found" });
  });
});
server.listen(PORT, "127.0.0.1", () => console.log("mock relay on " + PORT));
