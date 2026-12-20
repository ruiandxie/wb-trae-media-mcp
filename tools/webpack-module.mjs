// usage: node webpack-module.mjs <bundle> <moduleId> [maxChars]
// Extracts one webpack module body ` <id>(t,i,n){ ... }` from a minified bundle by brace matching.
import fs from "node:fs";

const [, , file, moduleId, max = "20000"] = process.argv;
const t = fs.readFileSync(file, "utf8");
const heads = [`${moduleId}(t,i,n){`, `${moduleId}(t,i){`, `${moduleId}(e,t,n){`, `${moduleId}(e,t){`, `${moduleId}(t,e,n){`, `${moduleId}(t,e){`];
let s = -1;
for (const h of heads) {
  const i = t.indexOf(h);
  if (i >= 0 && (i === 0 || /[^0-9]/.test(t[i - 1]))) {
    s = i;
    break;
  }
}
if (s < 0) {
  console.error("module not found:", moduleId);
  process.exit(1);
}
let depth = 0;
let e = -1;
let inStr = null;
for (let i = s + h0(); i < t.length; i++) {
  const c = t[i];
  if (inStr) {
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === inStr) inStr = null;
    continue;
  }
  if (c === '"' || c === "'" || c === "`") {
    inStr = c;
    continue;
  }
  if (c === "{") depth++;
  else if (c === "}") {
    depth--;
    if (depth === 0) {
      e = i + 1;
      break;
    }
  }
}
function h0() {
  return 0;
}
const body = t.slice(s, e);
console.log(body.slice(0, Number(max)));
console.log(`\n[module ${moduleId}: ${body.length} chars @${s}]`);
