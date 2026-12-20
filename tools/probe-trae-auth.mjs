// Read Trae CN's persisted login info from VS Code's state.vscdb, decrypt it with the
// upstream VS Code "byteCrypto" scheme (AES-128-CBC, key material embedded in the blob),
// and print the SHAPE only — never token values.
// usage: node probe-trae-auth.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HEADER = [116, 99, 5, 16, 0, 0]; // 't','c',5,16,0,0  -> version "AES"
const SEED_LEN = 32; // random seed carried inside the blob
const AES_KEY_LEN = 16; // AES-128
const IV_LEN = 16;
const HASH_LEN = 64;
const HDR_LEN = 6;
const V1 = [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37];
const W1 = [31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125];
const STATIC = V1.map((b, i) => b ^ W1[i]);

async function sha512(buf) {
  return new Uint8Array(await crypto.subtle.digest("SHA-512", buf));
}

export async function byteCryptoDecrypt(bytes) {
  for (let i = 0; i < HDR_LEN; i++) if (bytes[i] !== HEADER[i]) throw new Error("unsupported byteCrypto header");
  const seed = bytes.slice(HDR_LEN, HDR_LEN + SEED_LEN);
  const n = new Uint8Array(HASH_LEN + STATIC.length);
  n.set(await sha512(seed), 0);
  n.set(STATIC, HASH_LEN);
  n.set(await sha512(n), 0);
  const aesKey = n.slice(0, AES_KEY_LEN);
  const iv = n.slice(AES_KEY_LEN, AES_KEY_LEN + IV_LEN);
  const key = await crypto.subtle.importKey("raw", aesKey, "AES-CBC", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, bytes.slice(HDR_LEN + SEED_LEN)));
  const hash = await sha512(plain.slice(HASH_LEN));
  for (let i = 0; i < HASH_LEN; i++) if (hash[i] !== plain[i]) throw new Error("byteCrypto integrity check failed");
  return new TextDecoder().decode(plain.slice(HASH_LEN));
}

export async function readTraeUserInfo() {
  const storagePath = path.join(os.homedir(), "AppData", "Roaming", "Trae CN", "User", "globalStorage", "storage.json");
  if (!fs.existsSync(storagePath)) throw new Error(`Trae application storage not found: ${storagePath}`);
  const storage = JSON.parse(fs.readFileSync(storagePath, "utf8"));
  const value = storage["iCubeAuthInfo://icube.cloudide"];
  if (!value) throw new Error("Trae login info not found in storage.json (not logged in?)");
  return JSON.parse(await byteCryptoDecrypt(Uint8Array.from(Buffer.from(value, "base64"))));
}

function describe(o, d = 0) {
  for (const k of Object.keys(o)) {
    const v = o[k];
    const t = v === null ? "null" : Array.isArray(v) ? `array[${v.length}]` : typeof v;
    const len = typeof v === "string" ? ` (len ${v.length})` : "";
    console.log("  ".repeat(d + 1) + k + ": " + t + len);
    if (v && typeof v === "object" && !Array.isArray(v) && d < 2) describe(v, d + 1);
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const ui = await readTraeUserInfo();
  describe(ui);
  if (ui.expiredAt) console.log("expiredAt:", new Date(ui.expiredAt).toISOString(), "| now:", new Date().toISOString());
}
