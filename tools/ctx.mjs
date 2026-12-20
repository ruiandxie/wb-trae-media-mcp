#!/usr/bin/env node
// Print context around regex matches inside (possibly huge minified) files.
// Usage: node ctx.mjs <file> <regex> [before=200] [after=400] [max=20] [flags=g]
// Read-only: the target file is only read as text, never executed.
import fs from "node:fs";

const [, , file, pattern, before = "200", after = "400", max = "20", flags = "g"] = process.argv;
if (!file || !pattern) {
  console.error("usage: node ctx.mjs <file> <regex> [before] [after] [max] [flags]");
  process.exit(2);
}
const text = fs.readFileSync(file, "utf8");
const re = new RegExp(pattern, flags.includes("g") ? flags : flags + "g");
let m;
let n = 0;
while ((m = re.exec(text)) && n < Number(max)) {
  const s = Math.max(0, m.index - Number(before));
  const e = Math.min(text.length, m.index + m[0].length + Number(after));
  console.log(`\n===== #${n} @${m.index} =====`);
  console.log(text.slice(s, e));
  n++;
  if (m[0].length === 0) re.lastIndex++;
}
console.log(`\n[showed ${n} match(es)]`);
