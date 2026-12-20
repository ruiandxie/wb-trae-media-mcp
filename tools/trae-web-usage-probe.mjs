// Try one of the Trae website's read-only usage queries with the IDE login token.
// usage: node tools/trae-web-usage-probe.mjs <path (leading slash optional)> '<json body>'
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const requested = process.argv[2] ?? "trae/api/v1/pay/query_user_usage_group_by_session";
const apiPath = requested.startsWith("/") ? requested : `/${requested}`;
const bodyText = process.argv[3] ?? "{}";
const creds = new TraeCredentials();
const session = await creds.readSession();
const res = await fetch(`${creds.product.ugApi}${apiPath}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Cloud-IDE-JWT ${session.token}`, "x-user-region": session.region || "CN" },
  body: bodyText,
});
const text = await res.text();
console.log(`POST ${apiPath} -> HTTP ${res.status} | ${res.headers.get("content-type")} | ${text.length} bytes`);
console.log(text.slice(0, 3000));
