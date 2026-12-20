// Probe which Electron linked bindings are reachable when the vendor binary runs
// in ELECTRON_RUN_AS_NODE mode. Prints method names only, never key material.
const names = (process.env.PROBE_BINDINGS || "electron_browser_workbuddy_storage")
  .split(",")
  .filter(Boolean);

for (const n of names) {
  try {
    const b = process._linkedBinding(n);
    const own = Object.getOwnPropertyNames(b);
    const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(b) || {});
    console.log(n, "=> OK", "type:", typeof b, "own:", JSON.stringify(own), "proto:", JSON.stringify(proto));
  } catch (e) {
    console.log(n, "=> ERR", String(e && e.message).slice(0, 200));
  }
}
console.log("electron", process.versions.electron, "node", process.versions.node);
