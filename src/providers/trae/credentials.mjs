// Trae CN (ByteDance) local credential access.
//
// How the IDE stores its login (reverse engineered from resources/app/out/main.js, 2.3.x):
//   %APPDATA%\Trae CN\User\globalStorage\storage.json
//     key   "iCubeAuthInfo://<authProviderId>"   (authProviderId = icube.cloudide)
//     value base64( byteCrypto( JSON userInfo ) )
//   byteCrypto is the upstream VS Code scheme (vs/base/common/byteCrypto): 6-byte header
//   "tc\x05\x10\x00\x00", a 32-byte random seed carried inside the blob, then AES-128-CBC over
//   SHA-512(plaintext) || plaintext; key/iv derive from the seed plus constants in the code.
// The token is used as `Authorization: Cloud-IDE-JWT <token>`. Refreshing an expired token needs
// the IDE's device-attested ExchangeToken flow, which this project deliberately does not clone:
// open Trae and it refreshes by itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_KEY = "iCubeAuthInfo://icube.cloudide";
const DEFAULT_ORIGIN = "https://trae-api-cn.mchost.guru";

const SEED_LEN = 32;
const AES_KEY_LEN = 16;
const IV_LEN = 16;
const HASH_LEN = 64;
const HDR_LEN = 6;
const HEADER = [116, 99, 5, 16, 0, 0];
const V1 = [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37];
const W1 = [31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125];
const STATIC = V1.map((b, i) => b ^ W1[i]);

export class TraeCredentialError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = "TraeCredentialError";
    this.code = code;
    this.hint = hint;
  }
}

export async function byteCryptoDecrypt(bytes) {
  for (let i = 0; i < HDR_LEN; i++) if (bytes[i] !== HEADER[i]) throw new TraeCredentialError("TRAE_STORAGE_FORMAT", "stored login blob uses an unsupported byteCrypto version");
  const sha512 = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-512", b));
  const seed = bytes.slice(HDR_LEN, HDR_LEN + SEED_LEN);
  const n = new Uint8Array(HASH_LEN + STATIC.length);
  n.set(await sha512(seed), 0);
  n.set(STATIC, HASH_LEN);
  n.set(await sha512(n), 0);
  const key = await crypto.subtle.importKey("raw", n.slice(0, AES_KEY_LEN), "AES-CBC", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: n.slice(AES_KEY_LEN, AES_KEY_LEN + IV_LEN) }, key, bytes.slice(HDR_LEN + SEED_LEN)));
  const hash = await sha512(plain.slice(HASH_LEN));
  for (let i = 0; i < HASH_LEN; i++) if (hash[i] !== plain[i]) throw new TraeCredentialError("TRAE_STORAGE_FORMAT", "stored login blob failed its integrity check");
  return new TextDecoder().decode(plain.slice(HASH_LEN));
}

export function traeStoragePath(env = process.env) {
  return env.TRAE_STORAGE_JSON?.trim() || path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Trae CN", "User", "globalStorage", "storage.json");
}

/** Find the IDE install (resources/app/product.json) to read the agent origin from. */
export function findTraeInstallDir(env = process.env) {
  const candidates = [
    env.TRAE_APP_DIR?.trim(),
    "D:\\Trae\\Trae CN",
    "D:\\Trae",
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Trae CN"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Trae"),
    "C:\\Program Files\\Trae CN",
    "C:\\Program Files\\Trae",
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(path.join(dir, "resources", "app", "product.json"))) ?? null;
}

export function readProductConfig(installDir) {
  const fallback = { origin: null, ugApi: null, authProviderId: "icube.cloudide", appId: null, appVersion: null, versionCode: null };
  if (!installDir) return fallback;
  try {
    const product = JSON.parse(fs.readFileSync(path.join(installDir, "resources", "app", "product.json"), "utf8"));
    const origin = product?.bootConfig?.agent?.trae?.normal ?? null;
    const ug = product?.bootConfig?.ug?.trae?.normal ?? null;
    return {
      origin: typeof origin === "string" && /^https?:\/\//.test(origin) ? origin.replace(/\/+$/, "") : null,
      // Account / billing APIs live on the "ug" host (same region rule as the agent origin).
      ugApi: typeof ug === "string" && /^https?:\/\//.test(ug) ? ug.replace(/\/+$/, "") : null,
      // The agent appId is what the backend resolves the "app config" by; without it every
      // tool_* endpoint answers "failed to get app config: record not found".
      appId: typeof product?.bootConfig?.agent?.appId === "string" ? product.bootConfig.agent.appId : null,
      appVersion: typeof product?.appVersion === "string" ? product.appVersion : null,
      versionCode: typeof product?.traeVersionCode === "string" ? product.traeVersionCode : null,
      authProviderId: product?.iCubeApp?.nativeAppConfig?.authProviderId ?? "icube.cloudide",
    };
  } catch {
    return fallback;
  }
}

export class TraeCredentials {
  constructor({ env = process.env, storagePath = traeStoragePath() } = {}) {
    this.env = env;
    this.storagePath = storagePath;
    this.installDir = findTraeInstallDir(env);
    this.product = readProductConfig(this.installDir);
  }

  get origin() {
    return this.env.TRAE_AGENT_ORIGIN?.trim() || this.product.origin || DEFAULT_ORIGIN;
  }

  get storageKey() {
    return `iCubeAuthInfo://${this.product.authProviderId}`;
  }

  /** Login state without touching secrets; used by the status tool. */
  describe() {
    let loggedIn = false;
    try {
      loggedIn = Boolean(JSON.parse(fs.readFileSync(this.storagePath, "utf8"))[this.storageKey]);
    } catch {
      loggedIn = false;
    }
    return { installed: Boolean(this.installDir), installDir: this.installDir, storagePath: this.storagePath, loggedIn, origin: this.origin, appId: this.product.appId, appVersion: this.product.appVersion };
  }

  async readSession() {
    if (!fs.existsSync(this.storagePath)) {
      throw new TraeCredentialError("TRAE_NOT_LOGGED_IN", `Trae application storage not found: ${this.storagePath}`, "Sign in to Trae CN first.");
    }
    const value = JSON.parse(fs.readFileSync(this.storagePath, "utf8"))[this.storageKey];
    if (!value) throw new TraeCredentialError("TRAE_NOT_LOGGED_IN", "No Trae CN login found in application storage.", "Sign in to Trae CN first.");
    const info = JSON.parse(await byteCryptoDecrypt(Uint8Array.from(Buffer.from(value, "base64"))));
    if (!info?.token) throw new TraeCredentialError("TRAE_NOT_LOGGED_IN", "Trae login record has no token.", "Sign in to Trae CN again.");
    return { token: info.token, refreshToken: info.refreshToken, expiresAt: info.expiredAt, refreshExpiresAt: info.refreshExpiredAt, region: info.userRegion?.region ?? "CN", userId: info.userId };
  }
}
