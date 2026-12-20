// Measure what one Trae text-to-image generation costs: read the usage meter, generate, read it again.
// Spends Trae credits for exactly one new picture.
// usage: node tools/trae-cost-measure.mjs "<prompt>" [size] [out-dir]
import fs from "node:fs";
import { TraeCredentials } from "../src/providers/trae/credentials.mjs";
import { TraeMediaClient } from "../src/providers/trae/client.mjs";
import { summarizeTraeUsage } from "../src/providers/trae/usage.mjs";
import { generateTraeImage } from "../src/providers/trae/generate.mjs";

const [, , prompt, size = "1024x1024", outDir = "output/_usage"] = process.argv;
if (!prompt) {
  console.error("usage: node tools/trae-cost-measure.mjs <prompt> [size] [out-dir]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const trae = new TraeMediaClient({ credentials: new TraeCredentials() });
const read = async (label) => {
  const s = summarizeTraeUsage(await trae.readUsage());
  console.log(`${label.padEnd(22)} balance=${s.balance} consumed=${s.consumed} (${s.billing})`);
  return s;
};

const before = await read("before");
const started = Date.now();
const result = await generateTraeImage(trae, { prompt, size }, { dir: outDir });
console.log(`generated in ${((Date.now() - started) / 1000).toFixed(1)} s after ${result.attempts} request(s): ${result.width}x${result.height} -> ${result.files[0].path}`);

// Billing may lag the response; watch the meter for a while.
let last = null;
for (const wait of [0, 3, 5, 10, 15, 20, 30]) {
  if (wait) await new Promise((r) => setTimeout(r, wait * 1000));
  const s = await read(`after +${wait}s`);
  last = s;
  if (s.balance !== before.balance) break;
}
const delta = last?.balance !== null && before.balance !== null ? Math.round((before.balance - last.balance) * 1000) / 1000 : null;
console.log(`\ncost of this picture: ${delta === null ? "unknown (no meter reading)" : delta === 0 ? "0 credits (meter unchanged so far)" : `${delta} credits`}`);
