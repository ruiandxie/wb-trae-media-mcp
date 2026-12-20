// One request to Trae's agent-tool image endpoint, reporting shape only (never the token).
// usage: node tools/trae-post-probe.mjs "<prompt>" [width x height] [out.jpg]
import crypto from "node:crypto";
import fs from "node:fs";
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const [, , prompt = "a red apple on a wooden table, studio photo", size = "1024x1024", out] = process.argv;
const creds = new TraeCredentials();
const session = await creds.readSession();
const { appId, appVersion, versionCode } = creds.product;
const headers = {
  Authorization: `Cloud-IDE-JWT ${session.token}`,
  "x-ide-token": session.token,
  "x-user-region": session.region || "CN",
  "User-Agent": "Trae-CN",
  "Content-Type": "application/json",
  Accept: "application/json, image/*",
  ...(appId ? { "x-app-id": appId } : {}),
  ...(appVersion ? { "x-app-version": appVersion, "x-ide-version": appVersion } : {}),
  ...(versionCode ? { "x-ide-version-code": versionCode } : {}),
};
const started = Date.now();
const res = await fetch(`${creds.origin}/api/ide/v1/tool_text_to_image`, { method: "POST", headers, body: JSON.stringify({ prompt, image_size: size }) });
const type = res.headers.get("content-type") || "";
const buf = Buffer.from(await res.arrayBuffer());
console.log(`HTTP ${res.status} in ${((Date.now() - started) / 1000).toFixed(1)}s | ${type} | ${buf.length} bytes`);
const shown = {};
for (const [k, v] of res.headers) if (!/^(content-security|x-content|access-control|date|server|connection|strict-transport|x-xss|via|x-kfc)/i.test(k)) shown[k] = v.slice(0, 160);
console.log("headers:", JSON.stringify(shown));
if (type.startsWith("image/")) {
  console.log(`sha256 ${crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16)}`);
  if (out) {
    fs.writeFileSync(out, buf);
    console.log(`saved ${out}`);
  }
} else {
  const text = buf.toString("utf8");
  console.log("body:", text.slice(0, 1200));
}
