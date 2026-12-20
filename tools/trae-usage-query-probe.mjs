// Probe the parameter shapes of Trae's per-session usage query (read-only) to find one that returns records.
// usage: node tools/trae-usage-query-probe.mjs
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const creds = new TraeCredentials();
const session = await creds.readSession();
const nowSec = Math.floor(Date.now() / 1000);
const headers = { "Content-Type": "application/json", Authorization: `Cloud-IDE-JWT ${session.token}`, "x-user-region": session.region || "CN" };
const call = async (path, body) => {
  const res = await fetch(`${creds.product.ugApi}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
};

const path = "/trae/api/v1/pay/query_user_usage_group_by_session";
for (const unit of ["s", "ms"]) {
  const k = unit === "s" ? 1 : 1000;
  for (const usage_type of [undefined, 0, 1, 2, 3, 4, 5]) {
    const body = { start_time: (nowSec - 30 * 86400) * k, end_time: nowSec * k, page_size: 5, page_num: 1, ...(usage_type === undefined ? {} : { usage_type }) };
    const r = await call(path, body);
    const list = r.json?.user_usage_group_by_sessions;
    console.log(`${unit} usage_type=${usage_type ?? "-"} -> HTTP ${r.status} total=${r.json?.total ?? "?"} items=${Array.isArray(list) ? list.length : "?"} ${r.json ? "" : r.text.slice(0, 120)}`);
    if (Array.isArray(list) && list.length) console.log("   first:", JSON.stringify(list[0]).slice(0, 900));
  }
}
