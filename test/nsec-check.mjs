import path from "node:path";
import { fileURLToPath } from "node:url";
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "index.mjs");
import { schnorr } from "@noble/curves/secp256k1.js";
const C = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const pm = (vals) => { let chk = 1; for (const v of vals) { const b = chk >> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i]; } return chk >>> 0; };
const hx = (h) => { const o = []; for (const c of h) o.push(c.charCodeAt(0) >> 5); o.push(0); for (const c of h) o.push(c.charCodeAt(0) & 31); return o; };
function nsec(sk) { const d = []; let acc = 0, bits = 0; for (const b of sk) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; d.push((acc >> bits) & 31); } } if (bits) d.push((acc << (5 - bits)) & 31);
  const vals = [...hx("nsec"), ...d, 0, 0, 0, 0, 0, 0]; const mod = pm(vals) ^ 1; const cs = []; for (let i = 0; i < 6; i++) cs.push((mod >> (5 * (5 - i))) & 31); return "nsec1" + [...d, ...cs].map((x) => C[x]).join(""); }
const sk = Uint8Array.from(Buffer.from("0".repeat(63) + "1", "hex"));
const n = nsec(sk);
console.log(n);
const { spawn } = await import("node:child_process");
const child = spawn("node", [SERVER], { env: { PATH: process.env.PATH, BUZZ_PRIVATE_KEY: n, BUZZ_RELAY_URL: "http://127.0.0.1:3999" } });
let out = ""; child.stdout.on("data", (d) => out += d);
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "buzz_status", arguments: {} } }) + "\n");
setTimeout(() => { const r = JSON.parse(out.trim().split("\n")[0]); const d = JSON.parse(r.result.content[0].text); console.log("nsec pubkey", d.pubkey, "expected", Buffer.from(schnorr.getPublicKey(sk)).toString("hex"), d.pubkey === Buffer.from(schnorr.getPublicKey(sk)).toString("hex") ? "MATCH" : "MISMATCH"); child.kill(); }, 1500);
