// Search Trae's localised UI strings for keywords and report the bundle index + nls key of each hit,
// so the code that uses a string can be found in the workbench bundle (messages are referenced by index).
// usage: node tools/trae-nls-search.mjs <resources/app/out> <out-file> <keyword> [<keyword>...]
import fs from "node:fs";
import path from "node:path";

const [, , outDir, outFile, ...keywords] = process.argv;
if (!outDir || !outFile || !keywords.length) {
  console.error("usage: node tools/trae-nls-search.mjs <resources/app/out> <out-file> <keyword> [...]");
  process.exit(2);
}
const messages = JSON.parse(fs.readFileSync(path.join(outDir, "nls.zh-cn.messages.json"), "utf8"));
const keys = JSON.parse(fs.readFileSync(path.join(outDir, "nls.keys.json"), "utf8"));

// nls.keys.json maps module name -> key list; the message array is the keys flattened in that order.
const keyAt = (i) => {
  let offset = 0;
  for (const [module, list] of Object.entries(keys)) {
    if (i < offset + list.length) return `${module}:${list[i - offset]}`;
    offset += list.length;
  }
  return "?";
};

const lines = [];
messages.forEach((text, i) => {
  if (keywords.some((k) => String(text).includes(k))) lines.push(`#${i}  ${keyAt(i)}\n    ${String(text).replace(/\s+/g, " ").slice(0, 220)}`);
});
fs.writeFileSync(outFile, `${messages.length} messages; keys for ${Object.values(keys).reduce((n, l) => n + l.length, 0)}\n\n${lines.join("\n")}\n`);
console.log(`${lines.length} hit(s) of ${messages.length} messages written to ${outFile}`);
