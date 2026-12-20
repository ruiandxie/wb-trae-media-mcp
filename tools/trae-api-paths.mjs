// List the backend API paths a (minified) client bundle refers to.
// usage: node tools/trae-api-paths.mjs <file> [<file>...] [--filter <regex>]
import fs from "node:fs";

const argv = process.argv.slice(2);
const filterAt = argv.indexOf("--filter");
const filter = filterAt >= 0 ? new RegExp(argv[filterAt + 1], "i") : null;
const files = argv.filter((a, i) => a !== "--filter" && i !== filterAt + 1);
const counts = new Map();
const re = /\/trae\/api\/v\d\/[A-Za-z0-9_/.-]+|\/api\/ide\/v\d\/[A-Za-z0-9_/.-]+|\/cloudide\/api\/v\d\/[A-Za-z0-9_/.-]+/g;
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  for (const m of text.matchAll(re)) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
}
const list = [...counts].sort();
console.log(`${list.length} distinct paths in ${files.length} file(s)`);
for (const [p, n] of list.filter(([p]) => !filter || filter.test(p))) console.log(String(n).padStart(4), p);
