// Cross-check the byteCrypto port (probe-trae-auth.mjs) against Trae's own implementation,
// extracted verbatim from out/main.js. Prints booleans / lengths only, never plaintext or tokens.
// usage: node check-trae-crypto.mjs <TraeCN>/resources/app/out/main.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { byteCryptoDecrypt } from "./probe-trae-auth.mjs";

const [, , mainJs] = process.argv;
const t = fs.readFileSync(mainJs, "utf8");

const fnStart = t.indexOf("async function NT(t){const e=await crypto.subtle.digest");
const marker = '"out-build/vs/base/common/byteCrypto.js"(){"use strict";';
const modStart = t.indexOf(marker) + marker.length;
// "throw r}}})" = catch-block brace + arrow brace + module brace; indexOf("}}),RB") lands on the arrow brace,
// so the module body ends right there (exclusive).
const modEnd = t.indexOf("}}),RB,FT,xB,y1e=b({", modStart);
if (fnStart < 0 || modStart < marker.length || modEnd < 0) throw new Error("byteCrypto region not found");
const fns = t.slice(fnStart, t.indexOf("var SB,LT,bB,xp,p2,CB", fnStart));
const body = t.slice(modStart, modEnd);
const vendor = new Function(
  "var SB,LT,bB,xp,p2,CB,Kv,EB,kB,TB,IB,AB,DB,l1e,d1e,u1e,h1e,p1e,f1e,wo,m1e,g1e,v1e,w1e,jm,f2;" +
    fns +
    body +
    "; return { f2, jm, c1e, hrt };"
)();

const hex = (u) => Buffer.from(u).toString("hex");

// 1) vendor round trip on a non-secret sample
const sample = "hello round-trip 测试";
const sealed = await vendor.jm(sample);
console.log("vendor seal -> vendor open matches:", (await vendor.f2(sealed)) === sample);

// 2) real stored value: can the vendor code open it at all?
const storage = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), "AppData", "Roaming", "Trae CN", "User", "globalStorage", "storage.json"), "utf8")
);
const v = storage["iCubeAuthInfo://icube.cloudide"];
const bytes = Uint8Array.from(Buffer.from(v, "base64"));
console.log("stored blob bytes:", bytes.length, "header:", Array.from(bytes.slice(0, 6)).join(","));
const { version, key } = vendor.hrt(bytes, 32);
console.log("vendor-detected version:", version, "key bytes:", key.length);
try {
  const a = await vendor.f2(v);
  console.log("vendor open of stored value: plaintext length", a.length, "JSON-parseable:", (() => { try { JSON.parse(a); return true; } catch { return false; } })());
} catch (e) {
  console.log("vendor open of stored value FAILED:", String(e && e.message));
}

// 3) my port on the same inputs
for (const [label, b] of [["vendor sample", Uint8Array.from(Buffer.from(sealed, "base64"))], ["stored value", bytes]]) {
  try {
    const r = await byteCryptoDecrypt(b);
    console.log(`my open of ${label}: OK, plaintext length ${r.length}`);
  } catch (e) {
    console.log(`my open of ${label} FAILED:`, String(e && e.message));
  }
}
