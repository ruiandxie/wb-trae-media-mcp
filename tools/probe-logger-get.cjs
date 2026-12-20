// Call the vendor's native workbuddyStorage.loggerGet() under ELECTRON_RUN_AS_NODE and
// print only the SHAPE of the returned build-key payload (never the key material).
const b = process._linkedBinding("electron_browser_workbuddy_storage");
const out = b.loggerGet();
console.log("return type:", typeof out, Array.isArray(out) ? "(array)" : "");
const describe = (v, d = 0) => {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) {
      const x = v[k];
      const t = x === null ? "null" : Buffer.isBuffer(x) ? `Buffer(${x.length})` : Array.isArray(x) ? `array[${x.length}]` : typeof x;
      const len = typeof x === "string" ? ` (len ${x.length})` : "";
      console.log("  ".repeat(d + 1) + k + ": " + t + len);
      if (x && typeof x === "object" && !Buffer.isBuffer(x) && d < 3) describe(x, d + 1);
    }
  }
};
describe(out);
if (typeof out === "string") {
  try {
    const j = JSON.parse(out);
    console.log("parses as JSON, top-level keys:", Object.keys(j));
    describe(j);
  } catch (e) {
    console.log("not JSON:", String(e.message).slice(0, 80));
  }
}
