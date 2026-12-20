// Offline test of the generation code paths against a fake Miora / Trae backend.
// Nothing reaches the network and no credits are used.
// usage: node mock-test.mjs <path-to-saved-workbuddy-capabilities.json>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeCrypto from "node:crypto";
import { createTools } from "../src/tools.mjs";
import { canonicalRatio, normalizeAspectRatio, normalizeResolution, pickModel, shapeImageSize } from "../src/providers/workbuddy/generate.mjs";
import { normalizeTraeRatio, normalizeTraeResolution, normalizeTraeSize, buildTraeVideoBody } from "../src/providers/trae/generate.mjs";
import { traeImageSign, readSse } from "../src/providers/trae/client.mjs";
import { classifyTraeImage, jpegDimensions } from "../src/providers/trae/generating-placeholder.mjs";

const capsJson = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const capabilities = capsJson.data.capabilities;
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

// ---------- pure helpers ----------
check("canonicalRatio 1920:1080 -> 16:9", canonicalRatio("1920:1080") === "16:9");
check("normalizeResolution 2k -> 2K", normalizeResolution("2k", ["2K", "4K"]) === "2K");
check("normalizeAspectRatio 4:3", normalizeAspectRatio("4:3", ["16:9", "1:1", "4:3"]) === "4:3");
check("normalizeAspectRatio unknown ratio passes through", normalizeAspectRatio("7:3", ["16:9", "1:1"]) === "7:3");
const imgCap = capabilities.find((c) => c.key === "image.generate");
const vidCap = capabilities.find((c) => c.key === "video.generate");
check("pickModel default image -> hy-image-3.5", pickModel(imgCap, undefined).model_id === "hy-image-3.5");
check("pickModel by label 'Kling Image 4.0'", pickModel(imgCap, "Kling Image 4.0").model_id === "kling-image-v4");
check("pickModel fuzzy 'happywan prime'", pickModel(vidCap, "happywan prime").model_id === "custom-model-happywan-prime");
check("shapeImageSize 2K + 16:9", JSON.stringify(shapeImageSize(imgCap.models[0], { resolution: "2k", aspect_ratio: "16:9" })) === JSON.stringify({ resolution: "2K", aspect_ratio: "16:9" }));
check("normalizeTraeSize 1024 X 1024 -> 1024x1024", normalizeTraeSize("1024 X 1024") === "1024x1024");
let badSize = null;
try {
  normalizeTraeSize("2K");
} catch (e) {
  badSize = e;
}
check("normalizeTraeSize rejects anything but WxH", badSize?.code === "INVALID_SIZE");
check("normalizeTraeResolution 1080P -> 1080p", normalizeTraeResolution("1080P") === "1080p");
check("normalizeTraeRatio 1920:1080 -> 16:9", normalizeTraeRatio("1920:1080") === "16:9");
check("traeImageSign uses the salt from textToImageRequest.js", traeImageSign("Hello", "1024x1024") === nodeCrypto.createHash("md5").update("hello1024x1024D39&a9..f0+c2-b5e.@").digest("hex"));

// ---------- fake backends ----------
const calls = [];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(64)]);
let videoPolls = 0;
const state = { videoPollsToSucceed: 2, failImage: false, slowVideo: false, imagePlaceholders: 0, imageNoEtag: false, toolPlaceholder: false, usageChargePerGeneration: 0 };
// The stock picture Trae's gateway sends while the model runs (captured from a real response).
const PLACEHOLDER = fs.readFileSync(new URL("./fixtures/trae-generating-placeholder.jpg", import.meta.url));
// Trae's usage meter (shape of a real ide_user_ent_usage response, numbers made small).
const usage = { balance: 1234.5, pending: 0 };
const chargeable = new Set(["/api/ide/v1/text_to_image", "/api/ide/v1/tool_text_to_image", "/api/ide/v1/tool_text_to_video_stream"]);
const entitlementJson = () => {
  usage.balance = Math.round((usage.balance - usage.pending) * 1000) / 1000;
  usage.pending = 0;
  const consumed = Math.round((2000 - usage.balance) * 1000) / 1000;
  return {
    balance_summary: [{ source: 1, total_balance: usage.balance }],
    is_credits_billing: true,
    is_dollar_usage_billing: false,
    total_balance: usage.balance,
    total_quota: 2000,
    usage_summary: { consumed_amount: consumed, total_amount: 2000 },
    user_entitlement_pack_list: [{ display_desc: "每月登录赠送", group_name: "每月登录积分", status: 1, entitlement_base_info: { product_type: 2, quota: { credits_limit: 500 }, start_time: 1700000000, end_time: 1702678399 }, usage: { credits_amount: Math.min(consumed, 500) } }],
  };
};

const fakeFetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = init.method || "GET";
  const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
  calls.push({ method, path: u.pathname, query: u.search, cache: init.cache, body, headers: init.headers });
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/trae/api/v2/pay/ide_user_ent_usage") {
    if (body?.require_usage !== true) return new Response("missing require_usage", { status: 400 });
    return json(entitlementJson());
  }
  if (chargeable.has(u.pathname)) usage.pending += state.usageChargePerGeneration;
  if (u.pathname === "/miora/v1/capabilities") return json(capsJson);
  if (u.pathname === "/miora/v1/uploads") return json({ code: 0, data: { file_key: "fk_" + body.sha256.slice(0, 8), reused: true } });
  if (u.pathname === "/miora/v1/tasks" && method === "POST") {
    const video = body.capability === "video.generate";
    const task = {
      task_id: (video ? "vt_" : "it_") + calls.length,
      status: "succeeded",
      artifacts: [{ kind: video ? "video" : "image", mime_type: video ? "video/mp4" : "image/png", url: "https://cos.test/art" }],
      billing: { actual_credit: video ? 60 : 4 },
    };
    if (video) {
      if (state.slowVideo) {
        Object.assign(task, { status: "running", next_poll_after_ms: 50 });
        delete task.artifacts;
      } else if (state.videoPollsToSucceed > 0) {
        Object.assign(task, { status: "running", next_poll_after_ms: 10 });
        delete task.artifacts;
      }
    }
    if (!video && state.failImage) return json({ code: 1, error_code: "CONTENT_REJECTED", msg: "prompt rejected by review", retryable: false, requestId: "r1" });
    return json({ code: 0, data: task });
  }
  if (u.pathname === "/miora/v1/tasks/batch-get") {
    const id = body.task_ids[0];
    let status = "running";
    if (id.startsWith("vt_") && !state.slowVideo && videoPolls++ >= state.videoPollsToSucceed - 1) status = "succeeded";
    return json({
      code: 0,
      data: {
        tasks: [
          {
            task_id: id,
            status,
            next_poll_after_ms: 10,
            ...(status === "succeeded" ? { artifacts: [{ kind: id.startsWith("vt_") ? "video" : "image", mime_type: id.startsWith("vt_") ? "video/mp4" : "image/png", url: "https://cos.test/art" }], billing: { actual_credit: 9 } } : {}),
          },
        ],
      },
    });
  }
  if (u.pathname === "/miora/v1/tasks/vt_cancel/cancel") return json({ code: 0, data: {} });
  if (u.hostname === "cos.test" || u.hostname === "trae-art.test") {
    const video = /\.mp4$/.test(u.pathname);
    return new Response(video ? MP4 : PNG, { status: 200, headers: { "content-type": video ? "video/mp4" : "image/png" } });
  }
  if (u.pathname === "/api/ide/v1/tool_text_to_image") {
    if (!body.prompt.trim()) return json({ code: 4001, message: "prompt is empty" });
    if (state.toolPlaceholder) return new Response(PLACEHOLDER, { status: 200, headers: { "content-type": "image/jpeg" } });
    return json({ code: 0, message: "success", data: "https://trae-art.test/img.jpg" });
  }
  if (u.pathname === "/api/ide/v1/text_to_image") {
    if (!init.headers["x-ide-sign"] || !init.headers["x-app-id"]) return new Response("missing sign", { status: 403 });
    if (state.imagePlaceholders > 0) {
      state.imagePlaceholders -= 1;
      return new Response(PLACEHOLDER, { status: 200, headers: { "content-type": "image/jpeg", "cache-control": "max-age=2592000", "x-cache": "null" } });
    }
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png", ...(state.imageNoEtag ? {} : { etag: '"png-1"', "last-modified": "Fri, 18 Dec 2026 20:33:59 GMT" }) } });
  }
  if (u.pathname === "/api/ide/v1/tool_text_to_video_stream") {
    const chunks = ['data: {"code":0,"data":{"status":"processing"}}\n\n', 'data: {"code":0,"data":{"video_url":"https://trae-art.test/out.mp4","duration":5}}\n\n', "data: [DONE]\n\n"];
    if (state.slowVideo) {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(chunks[0]));
          await new Promise((r) => setTimeout(r, 3000));
          controller.enqueue(new TextEncoder().encode(chunks[1]));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  throw new Error(`fake backend: unexpected ${method} ${url}`);
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wbmcp-"));
const refPng = path.join(tmp, "ref.png");
fs.writeFileSync(refPng, PNG);
const env = { MEDIA_MCP_OUTPUT_DIR: path.join(tmp, "out"), TRAE_POLL_INTERVAL_MS: "200", TRAE_UNCONFIRMED_GRACE_MS: "500" };
const creds = { readSession: async () => ({ accessToken: "tok", expiresAt: Date.now() + 1e7 }), describe: () => ({ installed: true, loggedIn: true }), dispose: () => {} };
const traeCreds = {
  readSession: async () => ({ token: "tok", expiresAt: new Date(Date.now() + 1e7).toISOString(), region: "CN" }),
  describe: () => ({ installed: true, loggedIn: true }),
  origin: "https://trae.test",
  product: { appId: "app-1", appVersion: "3.4.38", versionCode: "20250325", ugApi: "https://ug.test" },
};
const { tools } = createTools({ env, fetchImpl: fakeFetch, wbCredentials: creds, traeCredentials: traeCreds });
const run = (name, args = {}, ctx = {}) => tools.find((t) => t.name === name).run(args, { signal: new AbortController().signal, ...ctx });

// ---------- WorkBuddy image ----------
calls.length = 0;
let res = await run("wb_generate_image", { prompt: "a red apple on a wooden table", images: [refPng], aspect_ratio: "16:9", resolution: "2K", file_name: "apple" });
const submit = calls.find((c) => c.path === "/miora/v1/tasks");
check("image: uploads the reference first", calls.some((c) => c.path === "/miora/v1/uploads" && c.body.mime_type === "image/png"));
check("image: submits edit mode with file_key", submit?.body?.model === "hy-image-3.5" && submit.body.capability === "image.generate" && submit.body.params.references?.[0].file_key?.startsWith("fk_") && submit.body.params.resolution === "2K" && submit.body.params.aspect_ratio === "16:9", JSON.stringify(submit?.body));
check("image: result has embedded image + local path", res.content.some((c) => c.type === "image") && res.content[0].text.includes(path.join(tmp, "out")), res.content[0].text.slice(0, 120));
check("image: file written under output dir", res.structuredContent.files[0].path.startsWith(path.join(tmp, "out")) && fs.existsSync(res.structuredContent.files[0].path));
check("image: Idempotency-Key header present", Boolean(submit?.headers["Idempotency-Key"]) && submit.headers["Idempotency-Key"].length <= 64);

calls.length = 0;
state.failImage = true;
res = await run("wb_generate_image", { prompt: "x" });
check("image: CONTENT_REJECTED is an error with guidance", res.isError === true && res.content[0].text.includes("CONTENT_REJECTED") && res.content[0].text.includes("Do not retry"));
state.failImage = false;

res = await run("wb_generate_image", { prompt: "" });
check("image: empty prompt rejected locally (no submit)", res.isError && !calls.some((c) => c.path === "/miora/v1/tasks" && c.body?.params?.prompt === ""));
res = await run("wb_generate_image", { prompt: "x", model: "nope" });
check("image: unknown model lists available models", res.isError && res.content[0].text.includes("MODEL_NOT_AVAILABLE") && res.content[0].text.includes("hy-image-3.5"));
res = await run("wb_generate_image", { prompt: "x", model: "hy-image-3.5", images: [refPng, refPng, refPng, refPng, refPng, refPng] });
check("image: too many references for model is rejected", res.isError && /does not accept these inputs|MODEL_INPUTS_UNSUPPORTED|NO_MODEL/.test(res.content[0].text));

// ---------- WorkBuddy video ----------
calls.length = 0;
videoPolls = 0;
state.videoPollsToSucceed = 2;
res = await run("wb_generate_video", { prompt: "waves at sunset", first_frame: refPng, seconds: 5, wait_seconds: 30 });
const vsubmit = calls.find((c) => c.path === "/miora/v1/tasks");
check("video: frames type with first_frame file_key", vsubmit?.body?.params?.type === "frames" && vsubmit.body.params.first_frame.file_key?.startsWith("fk_") && vsubmit.body.params.seconds === 5, JSON.stringify(vsubmit?.body));
check("video: polls then downloads", videoPolls >= 1 && res.structuredContent?.type === "frames", res.content[0].text.slice(0, 120));

res = await run("wb_generate_video", { prompt: "x", last_frame: refPng });
check("video: last_frame without first_frame rejected", res.isError && res.content[0].text.includes("last_frame requires first_frame"));
res = await run("wb_generate_video", { prompt: "x", first_frame: refPng, reference_images: [refPng] });
check("video: frames + references rejected", res.isError && res.content[0].text.includes("cannot be combined"));
res = await run("wb_generate_video", { prompt: "x", model: "kling-video-v4-flash", audio: true });
check("video: audio switch rejected for models without it", res.isError && res.content[0].text.includes("AUDIO_UNSUPPORTED"));
res = await run("wb_generate_video", { prompt: "x", model: "minimax-h3", seconds: 30 });
check("video: seconds outside model range rejected", res.isError && res.content[0].text.includes("SECONDS_OUT_OF_RANGE"));
res = await run("wb_generate_video", { prompt: "x", model: "kling-video-v4.5-preview", reference_images: [refPng] });
check("video: model without reference support rejected", res.isError && /does not accept these inputs/.test(res.content[0].text));

// slow video -> handle, then wb_task_status collects
calls.length = 0;
videoPolls = 0;
state.slowVideo = true;
res = await run("wb_generate_video", { prompt: "slow one", wait_seconds: 0 });
check("video: wait_seconds=0 returns a running handle", res.structuredContent?.status === "running" && /^vt_/.test(res.structuredContent.taskId), res.content[0].text.slice(0, 100));
const handle = res.structuredContent;
state.slowVideo = false;
videoPolls = 0;
state.videoPollsToSucceed = 0;
res = await run("wb_task_status", { task_id: handle.taskId, kind: "video", wait_seconds: 10 });
check("video: wb_task_status collects the finished task", res.structuredContent?.taskId === handle.taskId && res.content.some((c) => c.type === "resource"), res.content[0].text.slice(0, 120));

calls.length = 0;
res = await run("wb_cancel_task", { task_id: "vt_cancel" });
check("cancel calls the cancel route", calls.some((c) => c.path.endsWith("/cancel")) && !res.isError);

// ---------- Trae ----------
calls.length = 0;
res = await run("trae_generate_image", { prompt: "a blue circle", images: ["https://example.com/a.png"] });
const tsub = calls.find((c) => c.path === "/api/ide/v1/tool_text_to_image");
check("trae image: body + Cloud-IDE-JWT header", JSON.stringify(tsub?.body) === JSON.stringify({ prompt: "a blue circle", image_urls: ["https://example.com/a.png"] }) && tsub?.headers.Authorization === "Cloud-IDE-JWT tok" && tsub.headers["x-user-region"] === "CN", JSON.stringify(tsub));
check("trae image: saves embedded image", res.content.some((c) => c.type === "image"));
check("trae image: tool request carries x-app-id", tsub?.headers["x-app-id"] === "app-1" && tsub.headers["x-ide-version"] === "3.4.38");
calls.length = 0;
res = await run("trae_generate_image", { prompt: "a plain cat" });
const getCall = calls.find((c) => c.path === "/api/ide/v1/text_to_image");
check("trae image: no references -> legacy GET with x-ide-sign", Boolean(getCall) && getCall.method === "GET" && getCall.headers["x-ide-sign"] === traeImageSign("a plain cat", "1024x1024") && !calls.some((c) => c.path === "/api/ide/v1/tool_text_to_image"), JSON.stringify(getCall?.headers));
check("trae image: GET path saves an image", res.content.some((c) => c.type === "image") && res.structuredContent.via === "get" && res.structuredContent.attempts === 1);
res = await run("trae_generate_image", { prompt: "x", images: [refPng] });
check("trae image: local file input is rejected with a clear hint", res.isError && res.content[0].text.includes("TRAE_INPUT_MUST_BE_URL"));

// Trae's "still generating" stock picture (captured from a real response)
check("trae placeholder: recognised by exact bytes, frame is 1832x1832", classifyTraeImage(PLACEHOLDER, {}).status === "placeholder" && jpegDimensions(PLACEHOLDER)?.width === 1832 && jpegDimensions(PLACEHOLDER)?.height === 1832);
const reencoded = Buffer.from(PLACEHOLDER);
reencoded[90000] ^= 0x5a;
check("trae placeholder: same frame with other bytes is still recognised", classifyTraeImage(reencoded, { etag: '"x"' }).status === "placeholder");
check("trae placeholder: stored object with other bytes is ready", classifyTraeImage(PNG, { ETag: '"png-1"' }).status === "ready");
check("trae placeholder: unknown bytes without ETag/Last-Modified are pending", classifyTraeImage(PNG, { "x-cache": "null" }).status === "pending");
check("jpegDimensions ignores non-JPEG data", jpegDimensions(PNG) === null && jpegDimensions(Buffer.alloc(0)) === null);

calls.length = 0;
state.imagePlaceholders = 2;
res = await run("trae_generate_image", { prompt: "slow cat", wait_seconds: 10 });
const getCalls = calls.filter((c) => c.path === "/api/ide/v1/text_to_image");
check("trae image: polls past the stock picture until the stored object arrives", getCalls.length === 3 && res.structuredContent?.attempts === 3 && res.structuredContent.unconfirmed === false, `${getCalls.length} GETs, attempts=${res.structuredContent?.attempts}`);
check("trae image: saved bytes are the finished picture, not the stock one", !res.isError && res.structuredContent?.files?.[0]?.bytes === PNG.length, res.content[0].text.slice(0, 160));
check("trae image: every poll is a cache-bypassing read with the same signature", getCalls.every((c) => /[?&]_t=\d+/.test(c.query) && c.cache === "no-store" && c.headers["x-ide-sign"] === traeImageSign("slow cat", "1024x1024")), JSON.stringify(getCalls.map((c) => c.query)));

calls.length = 0;
state.imagePlaceholders = 99;
res = await run("trae_generate_image", { prompt: "never ready", wait_seconds: 1 });
check("trae image: still generating after wait_seconds is a retryable error", res.isError && res.content[0].text.includes("TRAE_GENERATING_TIMEOUT") && res.content[0].text.includes("same prompt") && !res.structuredContent?.files, res.content[0].text.slice(0, 200));
state.imagePlaceholders = 0;
state.imageNoEtag = true;
res = await run("trae_generate_image", { prompt: "odd object", wait_seconds: 10 });
check("trae image: unknown bytes without ETag are accepted after the grace period and flagged", !res.isError && res.structuredContent?.unconfirmed === true && /warning/.test(res.content[0].text) && res.structuredContent.attempts >= 2, res.content[0].text.slice(0, 200));
state.imageNoEtag = false;
state.toolPlaceholder = true;
res = await run("trae_generate_image", { prompt: "cat", images: ["https://example.com/a.png"] });
check("trae image: stock picture from the reference endpoint is an error, never a result", res.isError && res.content[0].text.includes("TRAE_PLACEHOLDER") && !res.structuredContent?.files, res.content[0].text.slice(0, 200));
state.toolPlaceholder = false;

// Trae usage meter: a running total only, so a call's cost is the difference of two readings
res = await run("trae_usage");
check("trae usage: reads the meter for free", !res.isError && res.structuredContent?.billing === "credits" && res.structuredContent?.balance === 1234.5 && res.structuredContent?.quota === 2000, res.content[0].text.slice(0, 160));
res = await run("trae_generate_image", { prompt: "free picture" });
check("trae image: unchanged meter is reported as no recorded cost", res.structuredContent?.creditsUsed === 0 && /none recorded at return time/.test(res.content[0].text), res.content[0].text.slice(0, 200));
state.usageChargePerGeneration = 4.5;
res = await run("trae_generate_image", { prompt: "priced picture" });
check("trae image: meter difference is reported as the cost", res.structuredContent?.creditsUsed === 4.5 && res.structuredContent?.meterBefore === 1234.5 && res.structuredContent?.meterAfter === 1230 && /credits: 4\.5/.test(res.content[0].text), res.content[0].text.slice(0, 200));
state.usageChargePerGeneration = 0;
res = await run("media_status");
check("media_status: shows the Trae credit balance", res.structuredContent?.trae?.credits?.balance === 1230, JSON.stringify(res.structuredContent?.trae?.credits));

calls.length = 0;
res = await run("trae_generate_video", { prompt: "drone shot", images: ["https://example.com/f.png"], videos: ["https://example.com/v.mp4"], resolution: "1080p", ratio: "9:16", duration: 5, total_input_video_duration_ms: 4200 });
const vreq = calls.find((c) => c.path === "/api/ide/v1/tool_text_to_video_stream");
check("trae video: request body", JSON.stringify(vreq?.body) === JSON.stringify({ prompt: "drone shot", image_urls: ["https://example.com/f.png"], video_urls: ["https://example.com/v.mp4"], total_input_video_duration_ms: 4200, resolution: "1080p", ratio: "9:16", duration: 5 }), JSON.stringify(vreq?.body));
check("trae video: result collected from SSE", res.structuredContent?.status !== "running" && res.content.some((c) => c.type === "resource"), res.content[0].text.slice(0, 120));
res = await run("trae_generate_video", { prompt: "x", duration: 99 });
check("trae video: duration validated before the request", res.isError && res.content[0].text.includes("INVALID_DURATION"));

state.slowVideo = true;
res = await run("trae_generate_video", { prompt: "slow", wait_seconds: 0 });
check("trae video: wait_seconds=0 returns a running job", res.structuredContent?.status === "running" && res.structuredContent.jobId);
const jobId = res.structuredContent.jobId;
state.slowVideo = false;
res = await run("trae_job_status", { job_id: jobId, wait_seconds: 10 });
check("trae video: job status collects the video", res.structuredContent?.jobId === jobId && res.content.some((c) => c.type === "resource"), res.content[0].text.slice(0, 120));
res = await run("trae_job_status", { job_id: "missing" });
check("trae video: unknown job is an error", res.isError && res.content[0].text.includes("JOB_NOT_FOUND"));

// SSE parser robustness (CRLF, multi-line data, comments)
const sse = ': keep-alive\r\nevent: a\r\ndata: {"x":\r\ndata: 1}\r\n\r\ndata: [DONE]';
const events = await readSse(new Response(sse, { headers: { "content-type": "text/event-stream" } }));
check("readSse handles CRLF + multi-line data", events.length === 2 && events[0].json?.x === 1 && events[0].event === "a");

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
