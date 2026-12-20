// Read Trae CN's entitlement usage (what the IDE's usage panel / credits hover card read). Read-only, no credits.
// usage: node tools/trae-usage-probe.mjs [v2|v1] [out-file]
import fs from "node:fs";
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const [, , version = "v2", outFile] = process.argv;
const creds = new TraeCredentials();
const session = await creds.readSession();
const ugApi = creds.product.ugApi;
if (!ugApi) throw new Error("no ugApi in product config");
const started = Date.now();
const res = await fetch(`${ugApi}/trae/api/${version}/pay/ide_user_ent_usage`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Cloud-IDE-JWT ${session.token}`, "x-user-region": session.region || "CN" },
  body: JSON.stringify({ require_usage: true, req_source: 1 }),
});
const text = await res.text();
console.log(`HTTP ${res.status} in ${Date.now() - started} ms | ${res.headers.get("content-type")} | ${text.length} bytes`);
let json = null;
try {
  json = JSON.parse(text);
} catch {
  json = null;
}
if (json) {
  const pretty = JSON.stringify(json, null, 2);
  if (outFile) {
    fs.writeFileSync(outFile, pretty + "\n");
    console.log(`written to ${outFile}`);
  }
  console.log(pretty.slice(0, 6000));
} else {
  console.log(text.slice(0, 600));
}
