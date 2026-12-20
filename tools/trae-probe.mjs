// Direct Trae endpoint prober for request-body experiments (bypasses the MCP tools).
// usage: node trae-probe.mjs <METHOD> <path> '<jsonBody>'     (path without leading slash is fine)
// Prints status + truncated body only. Never prints the token.
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const [, , method, apiPath, bodyText = ""] = process.argv;
const creds = new TraeCredentials();
const session = await creds.readSession();
const headers = {
  Authorization: `Cloud-IDE-JWT ${session.token}`,
  "x-ide-token": session.token,
  "x-user-region": session.region || "CN",
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "User-Agent": "Trae-CN",
};
const started = Date.now();
const res = await fetch(`${creds.origin}/${apiPath.replace(/^\/+/, "")}`, { method, headers, body: method === "GET" ? undefined : bodyText });
const text = await res.text();
console.log(`HTTP ${res.status} | ${res.headers.get("content-type")} | ${Date.now() - started}ms | ${text.length} bytes`);
console.log(text.slice(0, 1500));
