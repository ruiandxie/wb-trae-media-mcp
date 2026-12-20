// Empirical probe: which origin / header combination makes WorkBuddy's Miora
// read-only `capabilities` route respond. Prints status codes + short bodies only.
// Must run as:  ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe wb-probe-origins.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const lp = (s) => {
  const b = Buffer.from(s, "utf8");
  const n = Buffer.alloc(4);
  n.writeUInt32BE(b.length);
  return Buffer.concat([n, b]);
};
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v);
  return b;
};
const aad = (keyId, suite, framingTag, framingCode) =>
  Buffer.concat([Buffer.from("WB-AAD\0", "ascii"), Buffer.from([1]), lp(framingTag), lp("sym-v1"), u32(suite), lp(keyId), Buffer.from([framingCode]), Buffer.from([0]), Buffer.from([0])]);
const openField = (key, wrapper) => {
  const env = JSON.parse(Buffer.from(wrapper.envelope, "base64").toString("utf8"));
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.nonce, "base64"), { authTagLength: 16 });
  d.setAAD(aad(env.keyId, env.suite, "WBEV1", 2));
  d.setAuthTag(Buffer.from(env.authTag, "base64"));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, "base64")), d.final()]).toString("utf8");
};

const build = JSON.parse(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet());
const key = crypto.createHash("sha256").update(build.atRestSecretKey, "utf8").digest();
const session = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".workbuddy", "auth", "workbuddy-desktop.info"), "utf8"));
const token = openField(key, session.auth.accessToken);

const origins = [
  "https://www.workbuddy.cn",
  "https://copilot.tencent.com",
  "https://wb.tencentbuddy.com",
  "https://www.codebuddy.cn",
];
const headerSets = {
  bare: {},
  "wb-like": { "X-Private-Data": "true", "X-Product": "workbuddy", "X-Client-Product": "workbuddy", "X-Client-Platform": "win32", "X-Client-Version": "5.13.2" },
};
const route = process.argv[2] || "/miora/v1/capabilities";
for (const o of origins) {
  for (const [name, h] of Object.entries(headerSets)) {
    try {
      const res = await fetch(o + route, { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...h } });
      const text = await res.text();
      console.log(o.padEnd(30), name.padEnd(8), "HTTP", res.status, "|", res.headers.get("content-type"), "|", text.slice(0, 160).replace(/\s+/g, " "));
    } catch (e) {
      console.log(o.padEnd(30), name.padEnd(8), "ERR", String(e.message).slice(0, 120), e.cause ? String(e.cause.message || e.cause).slice(0, 80) : "");
    }
  }
}
