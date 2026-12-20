// Minimal MCP client for exercising the server end to end over stdio.
// usage: node mcp-smoke.mjs [--free] [--call <tool> <jsonArgs>]... [--progress]
//   --free        initialize, tools/list, media_status, wb_models (nothing is generated)
//   --call        invoke a tool once with JSON arguments
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "src", "server.mjs");

const argv = process.argv.slice(2);
const free = argv.includes("--free");
const calls = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--call") {
    calls.push({ name: argv[i + 1], args: JSON.parse(argv[i + 2] ?? "{}") });
    i += 2;
  }
}
if (!free && calls.length === 0) {
  console.error("usage: node mcp-smoke.mjs [--free] [--call <tool> <jsonArgs>]...");
  process.exit(2);
}

const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
let nextId = 1;
let buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === "notifications/progress") {
      console.log("  [progress]", JSON.stringify(msg.params).slice(0, 200));
      continue;
    }
    const p = pending.get(msg.id);
    if (!p) continue;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  }
});
child.on("exit", (code) => {
  for (const p of pending.values()) p.reject(new Error(`server exited (code ${code})`));
  pending.clear();
});

function rpc(method, params, timeoutMs = 20 * 60 * 1000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }
    }, timeoutMs).unref();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");

const summarize = (result) => {
  const content = (result.content ?? []).map((c) => {
    if (c.type === "text") return `text: ${c.text.length > 700 ? c.text.slice(0, 700) + "…" : c.text}`;
    if (c.type === "image") return `image: ${c.mimeType}, ${Math.round((c.data.length * 3) / 4 / 1024)} KB`;
    if (c.type === "resource") return `resource: ${c.resource.uri} (${c.resource.mimeType})`;
    return c.type;
  });
  return content.join("\n");
};

try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  console.log("initialize ->", JSON.stringify({ ...init, instructions: init.instructions ? `${init.instructions.length} chars` : undefined }));
  notify("notifications/initialized", {});
  const list = await rpc("tools/list", {});
  console.log("tools/list  ->", list.tools.map((t) => t.name).join(", "));

  if (free) {
    for (const name of ["media_status", "wb_models"]) {
      const started = Date.now();
      const res = await rpc("tools/call", { name, arguments: {} });
      console.log(`\n== ${name} (${Date.now() - started} ms) isError=${Boolean(res.isError)}\n${summarize(res)}`);
    }
  }
  for (const call of calls) {
    const started = Date.now();
    const res = await rpc("tools/call", { name: call.name, arguments: call.args, _meta: { progressToken: "smoke" } });
    console.log(`\n== ${call.name} (${Date.now() - started} ms) isError=${Boolean(res.isError)}\n${summarize(res)}`);
    if (res.structuredContent) console.log("structured:", JSON.stringify(res.structuredContent).slice(0, 500));
  }
} catch (e) {
  console.error("smoke failed:", e.message);
  process.exitCode = 1;
} finally {
  child.stdin.end();
}
