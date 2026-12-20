#!/usr/bin/env node
// wb-trae-media-mcp — MCP stdio server exposing the built-in image / video generation of
// WorkBuddy (Tencent) and Trae CN (ByteDance) through the accounts already signed in on
// this machine. See README.md for setup, docs/ for how the protocols were recovered.
import { createTools } from "./tools.mjs";
import { startStdioServer } from "./mcp/protocol.mjs";

const VERSION = "0.1.0";
const log = (m) => process.stderr.write(`[wb-trae-media-mcp] ${m}\n`);

const instructions = [
  "Image and video generation for the signed-in WorkBuddy and Trae CN accounts on this machine.",
  "Start with media_status (free) to see which backends are usable; wb_models (free) lists WorkBuddy models and limits; trae_usage (free) reads the Trae credit meter.",
  "Every generate call consumes the user's credits: call each generation once, and ask before expensive video requests.",
  "wb_generate_video / trae_generate_video may return a running handle; poll it with wb_task_status / trae_job_status instead of resubmitting.",
  "Trae text-to-image returns 1024x1024 and waits for the finished picture; its reference-image endpoint may answer 'rate limit' (4011) even while text-to-image works.",
  "Trae reports its usage meter before and after each generation instead of a per-call bill; an unchanged meter only means nothing was posted by return time.",
  "Trae reference images and videos must be http(s) URLs; WorkBuddy also accepts local paths and data URLs.",
].join("\n");

const { tools, dispose } = createTools({ log });
startStdioServer({ name: "wb-trae-media-mcp", version: VERSION, instructions, tools, log, onShutdown: dispose });

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    dispose();
    setTimeout(() => process.exit(0), 500).unref();
    process.stdin.pause();
  });
}
