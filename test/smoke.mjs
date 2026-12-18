// Drives the plugin's MCP server over stdio, launching it the way mcp.json describes.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] || path.join(here, ".."));
const mode = process.argv[3] || "configured";
const mcp = JSON.parse(fs.readFileSync(root + "/mcp.json", "utf8")).mcpServers["buzz-relay"];
const expand = (s) => s.replace(/[$][{]PLUGIN_ROOT[}]/g, root);
const args = (mcp.args || []).map(expand);
const fx = JSON.parse(fs.readFileSync("/tmp/buzz-mock-fixtures.json", "utf8"));
const SK = "0".repeat(63) + "1";
let env = { PATH: process.env.PATH };
if (mode === "configured") env = { ...env, ...mcp.env, BUZZ_RELAY_URL: "http://127.0.0.1:3999", BUZZ_PRIVATE_KEY: SK, BUZZ_AUTH_TAG: "" };
if (mode === "unexpanded") env = { ...env, ...mcp.env, BUZZ_RELAY_URL: "http://127.0.0.1:3999", BUZZ_PRIVATE_KEY: SK };
// literal: the client passed mcp.json env through without expanding any placeholder.
if (mode === "literal") env = { ...env, ...mcp.env };
if (mode === "nokey") env = { ...env, BUZZ_RELAY_URL: "http://127.0.0.1:3999" };
// channel: BUZZ_CHANNEL set to the fixture channel; channel-scoped tools are called without channel_id.
if (mode === "channel") env = { ...env, BUZZ_RELAY_URL: "http://127.0.0.1:3999", BUZZ_PRIVATE_KEY: SK, BUZZ_CHANNEL: "11111111-2222-4333-8444-555555555555" };
// channel_placeholder: BUZZ_CHANNEL left as a literal ${BUZZ_CHANNEL}; must behave as unset.
if (mode === "channel_placeholder") env = { ...env, BUZZ_RELAY_URL: "http://127.0.0.1:3999", BUZZ_PRIVATE_KEY: SK, BUZZ_CHANNEL: "${BUZZ_CHANNEL}" };
const child = spawn(mcp.command, args, { cwd: expand(mcp.cwd || root), env, stdio: ["pipe", "pipe", "inherit"] });
let buf = ""; const pending = new Map();
child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; const m = JSON.parse(line); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } });
let nextId = 1;
const rpc = (method, params) => new Promise((res) => { const id = nextId++; pending.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, a = {}) => { const r = await rpc("tools/call", { name, arguments: a }); if (r.error) return { rpc_error: r.error }; return { isError: !!r.result.isError, data: JSON.parse(r.result.content[0].text) }; };
const out = { mode };
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
out.initialize = init.result;
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const list = await rpc("tools/list", {});
out.tools = list.result.tools.map((t) => t.name);
const CH = "11111111-2222-4333-8444-555555555555";
if (mode === "literal") out.list_channels_literal = await call("buzz_list_channels");
if (mode === "nokey") {
  out.status = await call("buzz_status");
  out.list_channels_nokey = await call("buzz_list_channels");
} else if (mode === "channel") {
  const OTHER = "22222222-2222-4333-8444-555555555555";
  out.status = await call("buzz_status");
  out.channel_default = await call("buzz_get_channel");
  out.messages_default = await call("buzz_get_messages");
  out.thread_default = await call("buzz_get_thread", { event_id: fx.m3 });
  out.search_default = await call("buzz_search_messages", { query: "architecture" });
  out.search_explicit_other = await call("buzz_search_messages", { query: "architecture", channel_id: OTHER });
  out.send_default = await call("buzz_send_message", { content: "posted to BUZZ_CHANNEL default" });
  out.reply_default = await call("buzz_send_message", { content: "default-channel reply", reply_to: fx.m1 });
  out.messages_explicit_other = await call("buzz_get_messages", { channel_id: OTHER });
} else if (mode === "channel_placeholder") {
  out.status = await call("buzz_status");
  out.messages_no_channel = await call("buzz_get_messages");
  out.search_no_channel = await call("buzz_search_messages", { query: "architecture" });
} else if (mode === "unexpanded" || mode === "literal") {
  out.status = await call("buzz_status");
  out.channels = await call("buzz_list_channels");
} else {
  out.status = await call("buzz_status");
  out.channels = await call("buzz_list_channels");
  out.channel = await call("buzz_get_channel", { channel_id: CH });
  out.messages = await call("buzz_get_messages", { channel_id: CH });
  out.thread_from_nested = await call("buzz_get_thread", { channel_id: CH, event_id: fx.m3 });
  out.search = await call("buzz_search_messages", { query: "architecture" });
  out.users = await call("buzz_get_users", { pubkeys: [fx.alice, fx.bob] });
  out.me = await call("buzz_get_users");
  out.dms = await call("buzz_list_dms");
  out.send = await call("buzz_send_message", { channel_id: CH, content: "posted from MCP smoke test" });
  out.reply_nested = await call("buzz_send_message", { channel_id: CH, content: "reply to nested", reply_to: fx.m3 });
  out.reply_direct = await call("buzz_send_message", { channel_id: CH, content: "reply to top-level", reply_to: fx.m4 });
  out.react = await call("buzz_add_reaction", { event_id: fx.m1 });
  out.after_send = await call("buzz_get_messages", { channel_id: CH });
  out.bad_channel = await call("buzz_send_message", { channel_id: "nope", content: "x" });
  out.messages_no_channel_no_default = await call("buzz_get_messages");
  out.unknown_tool = await rpc("tools/call", { name: "nope", arguments: {} });
}
console.log(JSON.stringify(out, null, 2));
child.stdin.end();
