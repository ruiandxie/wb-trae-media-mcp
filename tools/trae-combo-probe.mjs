// Sweep the small integer domain of Trae's text-to-image context fields to find the
// combination the backend accepts. Requests rejected with an `app config` lookup error are
// free; the sweep stops at the first response that is not that error (i.e. once accepted,
// which generates one image).
// usage: node trae-combo-probe.mjs
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";

const creds = new TraeCredentials();
const session = await creds.readSession();
const headers = {
  Authorization: `Cloud-IDE-JWT ${session.token}`,
  "x-ide-token": session.token,
  "x-user-region": session.region || "CN",
  "Content-Type": "application/json",
  Accept: "application/json",
  "User-Agent": "Trae-CN",
};
const NOT_FOUND = "record not found";
outer: for (const mode_type of [0, 1, 2]) {
  for (const chat_mode of [0, 1]) {
    for (const access_type of [0, 1, 2, 3, 4]) {
      const body = { prompt: "probe", image_size: "1024x1024", mode_type, chat_mode, access_type, watermark: false };
      const res = await fetch(`${creds.origin}/api/ide/v1/tool_text_to_image`, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await res.text();
      const tag = `mode=${mode_type} chat=${chat_mode} access=${access_type}`;
      if (res.status === 200 && text.includes(NOT_FOUND)) {
        console.log(`${tag} -> app config not found`);
        continue;
      }
      console.log(`${tag} -> HTTP ${res.status} | ${text.slice(0, 600)}`);
      break outer;
    }
  }
}
