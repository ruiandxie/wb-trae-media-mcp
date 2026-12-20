// Trae: mint the short-lived agent token exactly like the IDE does, then call one agent API.
// usage: node trae-authtoken-probe.mjs <path> '<jsonBody>'
//   path example: api/ide/v1/tool_text_to_image        (agent host)
// Never prints tokens; prints status + truncated body.
import fs from "node:fs";
import { TraeCredentials, findTraeInstallDir } from "../src/providers/trae/credentials.mjs";

const [, , apiPath, bodyText = "{}"] = process.argv;
const creds = new TraeCredentials();
const session = await creds.readSession();
const product = JSON.parse(fs.readFileSync(`${findTraeInstallDir()}/resources/app/product.json`, "utf8"));
const accountHost = product.bootConfig?.account?.trae?.normal ?? "https://api.trae.cn";

const minted = await fetch(`${accountHost}/cloudide/api/v3/trae/GenerateTempToken`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-cloudide-token": session.token },
  body: JSON.stringify({ IDEVersion: product.appVersion }),
});
const mintText = await minted.text();
let mintJson = null;
try {
  mintJson = JSON.parse(mintText);
} catch {
  mintJson = null;
}
const tempToken = mintJson?.Result?.Token;
console.log(`GenerateTempToken -> HTTP ${minted.status} | keys ${Object.keys(mintJson ?? {}).join(",")} | token ${tempToken ? `ok (len ${tempToken.length})` : "MISSING"} | expires ${mintJson?.Result?.ExpiredAt ?? "?"}`);
if (!tempToken) {
  console.log(mintText.slice(0, 400));
  process.exit(1);
}
// Print only non-secret claims of the minted token.
try {
  const payload = JSON.parse(Buffer.from(tempToken.split(".")[1], "base64url").toString("utf8"));
  console.log("temp token claims:", Object.keys(payload).join(", "), "| exp:", payload.exp ? new Date(payload.exp * (payload.exp > 1e12 ? 1 : 1000)).toISOString() : "?");
} catch {
  console.log("temp token: opaque (not a JWT)");
}

const headers = {
  Authorization: `Cloud-IDE-JWT ${session.token}`,
  "X-User-Auth-Token": tempToken,
  "x-user-region": session.region || "CN",
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "User-Agent": "Trae-CN",
  "X-IDE-Version": product.appVersion,
};
const started = Date.now();
const res = await fetch(`${creds.origin}/${apiPath.replace(/^\/+/, "")}`, { method: "POST", headers, body: bodyText });
const text = await res.text();
console.log(`API -> HTTP ${res.status} | ${res.headers.get("content-type")} | ${Date.now() - started}ms | ${text.length} bytes`);
console.log(text.slice(0, 1500));
