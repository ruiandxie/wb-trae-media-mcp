// Dependency-free MCP stdio server: newline-delimited JSON-RPC 2.0 on stdin/stdout.
// Everything that is diagnostics goes to stderr; stdout carries protocol messages only.
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/**
 * @param {{name:string, version:string, instructions?:string, tools:Array<{name:string, description:string, inputSchema:object, run:Function}>, out?:NodeJS.WriteStream, log?:Function}} opts
 * `run(arguments, {signal, onProgress})` returns an MCP `tools/call` result:
 * `{ content: [...], structuredContent?, isError? }`.
 */
export function startStdioServer({ name, version, instructions = "", tools, out = process.stdout, log = () => {}, onShutdown }) {
  let protocolVersion = SUPPORTED_PROTOCOLS[0];

  const send = (msg) => out.write(JSON.stringify(msg) + "\n");
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

  async function callTool(params) {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${params?.name}`);
    const controller = new AbortController();
    const progressToken = params?._meta?.progressToken;
    const onProgress =
      progressToken === undefined
        ? undefined
        : (p) => notify("notifications/progress", { progressToken, ...p });
    try {
      return await tool.run(params?.arguments ?? {}, { signal: controller.signal, onProgress, log });
    } catch (e) {
      if (e instanceof RpcError) throw e;
      const text = typeof e?.toText === "function" ? e.toText() : String(e?.message ?? e);
      log(`tool ${tool.name} failed: ${text}`);
      return { content: [{ type: "text", text }], isError: true };
    }
  }

  async function handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (msg?.id !== undefined) fail(msg.id, -32600, "Invalid Request");
      return;
    }
    const { id } = msg;
    const isRequest = id !== undefined;
    try {
      switch (msg.method) {
        case "initialize": {
          const requested = msg.params?.protocolVersion;
          protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
          reply(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name, version },
            ...(instructions ? { instructions } : {}),
          });
          return;
        }
        case "notifications/initialized":
        case "notifications/cancelled":
        case "notifications/roots/list_changed":
          return; // notifications never get a reply
        case "ping":
          if (isRequest) reply(id, {});
          return;
        case "tools/list":
          if (isRequest) reply(id, { tools: tools.map(({ name: n, description, inputSchema, annotations }) => ({ name: n, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
          return;
        case "tools/call":
          if (isRequest) reply(id, await callTool(msg.params));
          return;
        case "resources/list":
          if (isRequest) reply(id, { resources: [] });
          return;
        case "resources/templates/list":
          if (isRequest) reply(id, { resourceTemplates: [] });
          return;
        case "prompts/list":
          if (isRequest) reply(id, { prompts: [] });
          return;
        default:
          if (isRequest) fail(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      if (isRequest) fail(id, e instanceof RpcError ? e.code : -32603, e.message, e instanceof RpcError ? e.data : undefined);
    }
  }

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    // Messages are single lines; a partial trailing line waits for more input.
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        fail(null, -32700, "Parse error");
        continue;
      }
      handle(msg).catch((e) => log(`handler crashed: ${e?.stack ?? e}`));
    }
  });
  process.stdin.on("end", () => {
    // Let the event loop drain so pipe handles close cleanly; force-exit only if something lingers.
    onShutdown?.();
    setTimeout(() => process.exit(0), 2000).unref();
  });
  process.on("uncaughtException", (e) => log(`uncaught: ${e?.stack ?? e}`));
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${e?.stack ?? e}`));
  log(`${name} ${version} ready (${tools.length} tools, protocol ${protocolVersion})`);
}
