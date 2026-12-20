// Minimal Trae CN API prober. Loads the locally stored login token in memory (never printed)
// and issues one HTTP request. Intended for read-only / validation probes.
// usage: node trae-api.mjs <origin> <METHOD> <path> [jsonBody] [extraHeader=value ...]
import { readTraeUserInfo } from "./probe-trae-auth.mjs";

const [, , origin, method, apiPath, bodyText = "", ...extraHeaders] = process.argv;
if (!origin || !method || !apiPath) {
  console.error("usage: node trae-api.mjs <origin> <METHOD> <path> [jsonBody] [header=value ...]");
  process.exit(2);
}
const ui = await readTraeUserInfo();
const headers = {
  Authorization: `Cloud-IDE-JWT ${ui.token}`,
  "x-ide-token": ui.token,
  "x-user-region": ui.userRegion?.region || "CN",
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "User-Agent": "Trae-CN",
  ...Object.fromEntries(extraHeaders.map((h) => [h.slice(0, h.indexOf("=")), h.slice(h.indexOf("=") + 1)])),
};
const started = Date.now();
const res = await fetch(origin.replace(/\/+$/, "") + apiPath, {
  method,
  headers,
  body: method === "GET" || !bodyText ? undefined : bodyText,
});
const text = await res.text();
console.log(`HTTP ${res.status} ${res.statusText} | ${res.headers.get("content-type")} | ${Date.now() - started}ms | ${text.length} bytes`);
console.log(text.slice(0, 1200));
