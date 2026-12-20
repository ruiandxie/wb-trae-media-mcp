// Validation probe: recover the WorkBuddy at-rest symmetric key through the vendor's
// own native binding, then decrypt the local auth file IN MEMORY and print metadata only.
// Must run as:  ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe probe-wb-decrypt.cjs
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
// sym-v1 AAD, whole-value framing (file/field), no sequence, final undefined
const aad = (keyId, suite, framingTag, framingCode) =>
  Buffer.concat([
    Buffer.from("WB-AAD\0", "ascii"),
    Buffer.from([1]),
    lp(framingTag),
    lp("sym-v1"),
    u32(suite),
    lp(keyId),
    Buffer.from([framingCode]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);

const open = (key, env, framingTag, framingCode) => {
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.nonce, "base64"), { authTagLength: 16 });
  d.setAAD(aad(env.keyId, env.suite, framingTag, framingCode));
  d.setAuthTag(Buffer.from(env.authTag, "base64"));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, "base64")), d.final()]);
};

const build = JSON.parse(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet());
const protector = crypto.createHash("sha256").update(build.atRestSecretKey, "utf8").digest();
const protectorId = crypto.createHash("sha256").update(protector).digest("hex").slice(0, 16);
console.log("protector keyId      :", protectorId);

const home = os.homedir();
const kbPath = path.join(home, ".workbuddy", "keyblob");
if (fs.existsSync(kbPath)) {
  const kb = JSON.parse(fs.readFileSync(kbPath, "utf8"));
  console.log("keyblob protectorId  :", kb.slots[0].protectorKeyId, "(match:", kb.slots[0].protectorKeyId === protectorId, ")");
  try {
    const master = open(protector, JSON.parse(Buffer.from(kb.slots[0].wrapped, "base64").toString("utf8")), "WBEF1", 1);
    const masterId = crypto.createHash("sha256").update(master).digest("hex").slice(0, 16);
    console.log("keyblob master keyId :", masterId, "(match:", masterId === kb.keyId, ")");
    master.fill(0);
  } catch (e) {
    console.log("keyblob unwrap FAILED:", e.message);
  }
}

const authPath = path.join(home, ".workbuddy", "auth", "workbuddy-desktop.info");
const session = JSON.parse(fs.readFileSync(authPath, "utf8"));
const dec = (w) => open(protector, JSON.parse(Buffer.from(w.envelope, "base64").toString("utf8")), "WBEV1", 2).toString("utf8");

const a = session.auth;
const at = dec(a.accessToken);
const rt = dec(a.refreshToken);
console.log("accessToken          : decrypted, len", at.length, "segments", at.split(".").length);
console.log("refreshToken         : decrypted, len", rt.length);
console.log("tokenType            :", a.tokenType, "| domain:", a.domain);
console.log("expiresAt            :", new Date(a.expiresAt).toISOString(), "| now:", new Date().toISOString());
console.log("refreshExpiresAt     :", new Date(a.refreshExpiresAt).toISOString());
console.log("account nickname     : decrypted, len", dec(session.account.nickname).length, "| uin len", session.account.uin.length);
