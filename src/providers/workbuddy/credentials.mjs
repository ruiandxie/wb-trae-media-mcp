// WorkBuddy (Tencent) local credential access.
//
// How the desktop app protects its login (reverse engineered from app 5.13.2, see docs/):
//   ~/.workbuddy/auth/workbuddy-desktop.info  = JSON whose secret fields are wrapped as
//   { $wbEncrypted: 1, envelope: "<base64>" }; the envelope is a JSON object
//   { suite:1, keyId, nonce, authTag, ciphertext } sealed with AES-256-GCM.
//   The sealing key is sha256(atRestSecretKey), where atRestSecretKey is a build-time secret
//   that only the custom Electron binary knows (native binding `workbuddyStorage.loggerGet`).
// The key is fetched by running that binary in ELECTRON_RUN_AS_NODE mode, which leaves the
// running WorkBuddy instance untouched. Everything stays in process memory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT = path.join(HERE, "build-key-probe.cjs");
const EXE_NAME = "WorkBuddy-app.exe";

export class WorkBuddyCredentialError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = "WorkBuddyCredentialError";
    this.code = code;
    this.hint = hint;
  }
}

export function workbuddyConfigDir(env = process.env) {
  return env.WORKBUDDY_CONFIG_DIR?.trim() || path.join(os.homedir(), ".workbuddy");
}

function exeCandidates(env) {
  const out = [];
  if (env.WORKBUDDY_APP_EXE?.trim()) out.push(env.WORKBUDDY_APP_EXE.trim());
  const roots = [
    env.WORKBUDDY_INSTALL_DIR?.trim(),
    "D:\\workbuddy",
    "C:\\workbuddy",
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "WorkBuddy"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "WorkBuddy"),
    "C:\\Program Files\\WorkBuddy",
    "C:\\Program Files (x86)\\WorkBuddy",
  ].filter(Boolean);
  for (const root of roots) {
    const versionsDir = path.join(root, "versions");
    if (fs.existsSync(versionsDir)) {
      for (const name of fs.readdirSync(versionsDir)) {
        if (name.startsWith(".")) continue;
        out.push(path.join(versionsDir, name, EXE_NAME));
      }
    }
    out.push(path.join(root, EXE_NAME));
  }
  return out;
}

/** Locate the versioned Electron binary of the installed WorkBuddy desktop app. */
export function findWorkBuddyExe(env = process.env) {
  if (env.WORKBUDDY_APP_EXE?.trim()) {
    const explicit = env.WORKBUDDY_APP_EXE.trim();
    if (!fs.existsSync(explicit)) throw new WorkBuddyCredentialError("WB_EXE_NOT_FOUND", `WORKBUDDY_APP_EXE points to a missing file: ${explicit}`);
    return explicit;
  }
  const found = exeCandidates(env)
    .filter((p) => fs.existsSync(p))
    .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return found[0]?.p ?? null;
}

/** Run the vendor binary in Node mode to read the build key (in memory only). */
export function loadBuildKey(exe) {
  const result = spawnSync(exe, [PROBE_SCRIPT], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error) throw new WorkBuddyCredentialError("WB_PROBE_FAILED", `could not start ${exe}: ${result.error.message}`);
  if (result.status !== 0) throw new WorkBuddyCredentialError("WB_PROBE_FAILED", `build key probe exited with code ${result.status}: ${(result.stderr || "").slice(0, 300)}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new WorkBuddyCredentialError("WB_PROBE_FAILED", "build key probe returned unreadable output");
  }
}

// ---- field envelope (sym-v1, whole-value framing) ----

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

function openField(key, wrapper) {
  const env = JSON.parse(Buffer.from(wrapper.envelope, "base64").toString("utf8"));
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.nonce, "base64"), { authTagLength: 16 });
  d.setAAD(aad(env.keyId, env.suite, "WBEV1", 2));
  d.setAuthTag(Buffer.from(env.authTag, "base64"));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, "base64")), d.final()]).toString("utf8");
}

const isWrapped = (v) => v && typeof v === "object" && v.$wbEncrypted === 1 && typeof v.envelope === "string";

/** Decrypt every protected field of a session object in place (copies nothing to disk). */
export function decryptSession(raw, key) {
  const session = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
  if (!session?.auth) throw new WorkBuddyCredentialError("WB_AUTH_FILE_INVALID", "auth file has no `auth` section");
  const plain = (v) => (isWrapped(v) ? openField(key, v) : v);
  return {
    accessToken: plain(session.auth.accessToken),
    refreshToken: plain(session.auth.refreshToken),
    tokenType: session.auth.tokenType,
    domain: session.auth.domain,
    expiresAt: session.auth.expiresAt,
    refreshExpiresAt: session.auth.refreshExpiresAt,
    account: { uin: session.account?.uin, nickname: plain(session.account?.nickname) },
  };
}

export class WorkBuddyCredentials {
  #key = null;
  #exe = null;

  constructor({ env = process.env, configDir = workbuddyConfigDir() } = {}) {
    this.env = env;
    this.configDir = configDir;
  }

  get authDir() {
    return path.join(this.configDir, "auth");
  }

  /** Newest `<id>.info` in the auth directory (normally workbuddy-desktop.info). */
  findAuthFile() {
    const dir = this.authDir;
    if (!fs.existsSync(dir)) return null;
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".info") && !f.startsWith("."))
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0]?.f ?? null;
  }

  /** Structural login state without touching secrets; used by the status tool. */
  describe() {
    const exe = this.#exe ?? findWorkBuddyExe(this.env);
    const file = this.findAuthFile();
    return {
      installed: Boolean(exe),
      exe: exe ?? null,
      configDir: this.configDir,
      loggedIn: Boolean(file),
      authFile: file ? path.join(this.authDir, file) : null,
    };
  }

  async #ensureKey() {
    if (this.#key) return this.#key;
    this.#exe = findWorkBuddyExe(this.env);
    if (!this.#exe) {
      throw new WorkBuddyCredentialError(
        "WB_NOT_INSTALLED",
        "WorkBuddy desktop was not found. Install it, or set WORKBUDDY_APP_EXE to WorkBuddy-app.exe."
      );
    }
    const build = loadBuildKey(this.#exe);
    if (typeof build?.atRestSecretKey !== "string") throw new WorkBuddyCredentialError("WB_PROBE_FAILED", "build key payload is missing atRestSecretKey");
    this.#key = crypto.createHash("sha256").update(build.atRestSecretKey, "utf8").digest();
    return this.#key;
  }

  /** Current login session, re-read from disk on every call so app-side refreshes are picked up. */
  async readSession() {
    const key = await this.#ensureKey();
    const file = this.findAuthFile();
    if (!file) {
      throw new WorkBuddyCredentialError("WB_NOT_LOGGED_IN", `No WorkBuddy login found in ${this.authDir}. Sign in to the WorkBuddy desktop app first.`);
    }
    return decryptSession(fs.readFileSync(path.join(this.authDir, file)), key);
  }

  dispose() {
    this.#key?.fill(0);
    this.#key = null;
  }
}
