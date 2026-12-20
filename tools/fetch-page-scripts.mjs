// Download the script bundles referenced by a saved HTML page (read-only reconnaissance of a public site).
// usage: node tools/fetch-page-scripts.mjs <saved.html> <out-dir>
import fs from "node:fs";
import path from "node:path";

const [, , htmlPath, outDir] = process.argv;
if (!htmlPath || !outDir) {
  console.error("usage: node tools/fetch-page-scripts.mjs <saved.html> <out-dir>");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
const html = fs.readFileSync(htmlPath, "utf8");
const urls = [...new Set([...html.matchAll(/<script[^>]+src="(https?:\/\/[^"]+)"/g)].map((m) => m[1]))];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
let total = 0;
for (let i = 0; i < urls.length; i += 6) {
  await Promise.all(
    urls.slice(i, i + 6).map(async (url) => {
      const name = new URL(url).pathname.split("/").pop();
      try {
        const res = await fetch(url, { headers: { "User-Agent": UA } });
        const buf = Buffer.from(await res.arrayBuffer());
        if (!res.ok) return console.log(`skip ${res.status} ${name}`);
        fs.writeFileSync(path.join(outDir, name), buf);
        total += buf.length;
      } catch (e) {
        console.log(`fail ${name}: ${e.message}`);
      }
    })
  );
}
console.log(`${urls.length} scripts, ${(total / 1024 / 1024).toFixed(1)} MB -> ${outDir}`);
