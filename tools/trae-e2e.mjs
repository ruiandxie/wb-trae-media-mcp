// Real end-to-end run of trae_generate_image through the actual tool code (spends Trae credits).
// usage: node tools/trae-e2e.mjs "<prompt>" [size] [out-dir]
import crypto from "node:crypto";
import fs from "node:fs";
import { createTools } from "../src/tools.mjs";

const [, , prompt, size = "1024x1024", outDir = "output"] = process.argv;
if (!prompt) {
  console.error("usage: node tools/trae-e2e.mjs <prompt> [size] [out-dir]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const seen = [];
const loggedFetch = async (url, init) => {
  const started = Date.now();
  const res = await fetch(url, init);
  const u = new URL(url);
  if (u.pathname === "/api/ide/v1/text_to_image") {
    const copy = res.clone();
    const buf = Buffer.from(await copy.arrayBuffer());
    const h = Object.fromEntries(res.headers);
    seen.push({ ms: Date.now() - started, status: res.status, bytes: buf.length, sha: crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12) });
    console.log(
      `GET #${seen.length}: HTTP ${res.status} in ${Date.now() - started} ms | ${h["content-type"]} | ${buf.length} bytes | sha ${seen.at(-1).sha}` +
        ` | etag=${h.etag ? "yes" : "no"} last-modified=${h["last-modified"] ?? "none"} | cache-control=${h["cache-control"] ?? "none"} | x-cache=${h["x-cache"] ?? "n/a"} | via=${h.via ? "yes" : "no"}`
    );
  }
  return res;
};

const started = Date.now();
const { tools } = createTools({ env: { ...process.env, MEDIA_MCP_OUTPUT_DIR: outDir }, fetchImpl: loggedFetch, log: (m) => console.error(`[server] ${m}`) });
const run = (name, args) => tools.find((t) => t.name === name).run(args, { signal: new AbortController().signal, onProgress: (p) => console.log(`  progress: ${p.message}`) });

const result = await run("trae_generate_image", { prompt, size });
console.log(`\nfirst call: ${((Date.now() - started) / 1000).toFixed(1)} s, isError=${Boolean(result.isError)}`);
console.log(result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"));
console.log("structured:", JSON.stringify(result.structuredContent));

if (!result.isError) {
  const first = seen.find((s) => s.sha !== "e330cd023298") ?? seen.at(-1);
  const t2 = Date.now();
  seen.length = 0;
  const again = await run("trae_generate_image", { prompt, size });
  console.log(`\nsecond call (same prompt): ${((Date.now() - t2) / 1000).toFixed(1)} s, isError=${Boolean(again.isError)}, requests=${seen.length}`);
  console.log(again.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"));
  console.log(`same picture bytes as the first call: ${seen.length === 1 && seen[0].sha === first.sha ? "yes" : "NO"} (${seen[0]?.sha} vs ${first.sha})`);
  const a = fs.readFileSync(result.structuredContent.files[0].path);
  const b = fs.readFileSync(again.structuredContent.files[0].path);
  if (a.equals(b)) fs.unlinkSync(again.structuredContent.files[0].path);
}
