// Compare Trae's "image is generating" placeholder responses and the real image response.
// usage: node tools/trae-placeholder-probe.mjs <saved-placeholder.jpg> <out-dir>
import fs from "node:fs";
import path from "node:path";
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";
import { traeImageSign } from "../src/providers/trae/client.mjs";

const [, , savedPath, outDir] = process.argv;
const prompt = "一只橘猫坐在窗台上晒太阳，水彩插画风格，柔和光线";
const size = "1024x1024";
const creds = new TraeCredentials();
const session = await creds.readSession();
const product = creds.product;
const base = { Authorization: `Cloud-IDE-JWT ${session.token}`, "x-ide-token": session.token, "x-user-region": "CN", "x-app-id": product.appId, "x-ide-version": product.appVersion, "x-ide-sign": traeImageSign(prompt, size) };

async function get(label, extra) {
  const q = new URLSearchParams({ prompt, image_size: size, ...extra });
  const res = await fetch(`${creds.origin}/api/ide/v1/text_to_image?${q}`, { headers: base, cache: "no-store" });
  const buf = Buffer.from(await res.arrayBuffer());
  const file = path.join(outDir, `${label}.jpg`);
  fs.writeFileSync(file, buf);
  const headers = {};
  for (const [k, v] of res.headers) if (!/^(content-security|x-content|access-control|date|server|connection|strict-transport|x-xss)/i.test(k)) headers[k] = v;
  console.log(`${label}: HTTP ${res.status} | ${buf.length} bytes | ${JSON.stringify(headers)}`);
  return buf;
}

function segments(buf) {
  const out = [];
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    out.push({ at: i, marker: marker.toString(16).padStart(2, "0"), len });
    if (marker === 0xda) {
      const eoi = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      out.push({ at: i + 2 + len, marker: "scan-bytes", len: eoi - (i + 2 + len) });
      out.push({ at: eoi, marker: "eoi", len: 2, trailing: buf.length - eoi - 2 });
      return out;
    }
    i += 2 + len;
  }
  out.push({ at: i, marker: "??", len: 0 });
  return out;
}

function diff(a, b) {
  const n = Math.min(a.length, b.length);
  const at = [];
  for (let i = 0; i < n && at.length < 40; i++) if (a[i] !== b[i]) at.push(i);
  return { first: at.slice(0, 12), sampled: at.length, identicalPrefix: at[0] ?? n };
}

const plain = await get("plain", {});
const busted = await get("busted", { _t: String(Date.now()) });
const saved = fs.readFileSync(savedPath);
console.log("segments(plain):", JSON.stringify(segments(plain)));
console.log("segments(busted):", JSON.stringify(segments(busted)));
console.log("diff(saved, plain):", JSON.stringify(diff(saved, plain)));
console.log("sizes:", saved.length, plain.length, busted.length);
