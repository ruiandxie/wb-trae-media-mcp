// usage: node find-alias-usage.mjs <dir> <module-file-name> <export,export,...>
// Lists which files in <dir> require ./<module-file-name> and use which exports.
import fs from "node:fs";
import path from "node:path";

const [, , dir, mod, exportsList] = process.argv;
const want = new Set((exportsList || "").split(",").filter(Boolean));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const requireRe = new RegExp("\\b([A-Za-z_$][\\w$]*)=require\\(\"\\./" + esc(mod) + "\"\\)", "g");

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js"))) {
  const t = fs.readFileSync(path.join(dir, f), "utf8");
  let m;
  while ((m = requireRe.exec(t))) {
    const alias = m[1];
    const useRe = new RegExp("(?<![\\w$.])" + esc(alias) + "\\.([A-Za-z_$][\\w$]*)", "g");
    const counts = {};
    let k;
    while ((k = useRe.exec(t))) {
      if (want.size === 0 || want.has(k[1])) (counts[k[1]] ??= []).push(k.index);
    }
    const keys = Object.keys(counts);
    if (keys.length) {
      console.log(f.padEnd(48), "alias", alias, "=>", keys.map((x) => x + "x" + counts[x].length).join(" "));
    }
  }
}
