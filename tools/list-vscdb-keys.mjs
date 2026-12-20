// usage: node list-vscdb-keys.mjs <state.vscdb> [keyRegex]
// Lists ItemTable keys (with value lengths) of a VS Code state database. Read-only.
import { DatabaseSync } from "node:sqlite";

const [, , dbPath, keyRegex = "."] = process.argv;
const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  console.log("tables:", tables.join(", "));
  const re = new RegExp(keyRegex, "i");
  const rows = db.prepare("SELECT key, length(value) AS len FROM ItemTable").all();
  console.log("total keys:", rows.length);
  for (const r of rows) {
    if (re.test(String(r.key))) console.log(String(r.key).slice(0, 120).padEnd(122), r.len);
  }
} finally {
  db.close();
}
