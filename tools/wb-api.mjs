// Read-only probe of WorkBuddy's Miora media API using the locally stored account token.
// Must run as:  ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe wb-api.mjs [path]
// Usage: wb-api.mjs GET /capabilities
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

export function loadWorkbuddyToken() {
  const build = JSON.parse(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet());
  const key = crypto.createHash("sha256").update(build.atRestSecretKey, "utf8").digest();
  const session = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".workbuddy", "auth", "workbuddy-desktop.info"), "utf8"));
  return { accessToken: openField(key, session.auth.accessToken), expiresAt: session.auth.expiresAt, account: session.account.uin };
}

if (process.argv[2]) {
  const [, , method = "GET", apiPath = "/capabilities"] = process.argv;
  const { accessToken } = loadWorkbuddyToken();
  const base = "https://www.workbuddy.cn/miora/v1";
  const res = await fetch(base + apiPath, { method, headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } });
  const text = await res.text();
  console.log("HTTP", res.status, res.headers.get("content-type"));
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 1));
  } catch {
    console.log(text.slice(0, 2000));
  }
}
