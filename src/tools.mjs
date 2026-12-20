// Tool catalogue of the MCP server. Each tool returns a standard MCP tool result and embeds
// generated images (and reasonably sized videos) next to the saved file paths.
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { MediaError } from "./errors.mjs";
import { fileNameStem, localTimestamp, sleep } from "./util.mjs";
import { WorkBuddyCredentials, WorkBuddyCredentialError } from "./providers/workbuddy/credentials.mjs";
import { WorkBuddyMediaClient } from "./providers/workbuddy/client.mjs";
import { collectArtifacts, describeTaskFailure, generateImage, generateVideo, listModels } from "./providers/workbuddy/generate.mjs";
import { TraeCredentials, TraeCredentialError } from "./providers/trae/credentials.mjs";
import { TraeMediaClient } from "./providers/trae/client.mjs";
import { buildTraeVideoBody, generateTraeImage, runTraeVideo } from "./providers/trae/generate.mjs";
import { summarizeTraeUsage } from "./providers/trae/usage.mjs";

const EMBED_LIMIT = 8 * 1024 * 1024;
const str = (description) => ({ type: "string", description });
const strArray = (description) => ({ type: "array", items: { type: "string" }, description });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const CREDITS_NOTE = "Generation consumes the signed-in user's credits.";

function describeError(e) {
  if (e instanceof MediaError || e instanceof WorkBuddyCredentialError || e instanceof TraeCredentialError) {
    return `[${e.code}] ${e.message}${e.taskId ? ` | task_id: ${e.taskId}` : ""}${e.requestId ? ` | requestId: ${e.requestId}` : ""}${e.hint ? ` | ${e.hint}` : ""}`;
  }
  return `[ERROR] ${String(e?.message ?? e)}`;
}

function errorResult(e) {
  return {
    content: [{ type: "text", text: describeError(e) }],
    isError: true,
    structuredContent: { error: { code: e?.code ?? "ERROR", message: String(e?.message ?? e), ...(e?.taskId ? { taskId: e.taskId } : {}) } },
  };
}

const fmtBytes = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

/** Build an MCP tool result from saved media files. */
function fileResult({ headline, details = [], files, structured = {} }) {
  const lines = [headline, ...details];
  const content = [];
  for (const f of files) {
    const uri = pathToFileURL(f.path).href;
    lines.push(`- ${f.path}  (${f.mimeType ?? "unknown type"}, ${fmtBytes(f.bytes)})`);
    if (f.mimeType?.startsWith("image/") && f.bytes <= EMBED_LIMIT) {
      content.push({ type: "image", data: f.buffer.toString("base64"), mimeType: f.mimeType });
    } else if (f.mimeType?.startsWith("video/") && f.bytes <= EMBED_LIMIT) {
      content.push({ type: "resource", resource: { uri, mimeType: f.mimeType, blob: f.buffer.toString("base64") } });
    }
  }
  content.unshift({ type: "text", text: lines.join("\n") });
  return {
    content,
    structuredContent: {
      ...structured,
      files: files.map((f) => ({ path: f.path, uri: pathToFileURL(f.path).href, mimeType: f.mimeType ?? null, bytes: f.bytes })),
    },
  };
}

function textResult(text, structured) {
  return { content: [{ type: "text", text }], structuredContent: structured ?? { text } };
}

const resolveDir = (outputDir, fallback) => path.resolve(outputDir || fallback);
const asInt = (v) => (v === undefined || v === null || v === "" ? undefined : Number(v));

export function createTools({ env = process.env, fetchImpl = fetch, log = () => {}, wbCredentials: wbCreds, traeCredentials: traeCreds } = {}) {
  const wbCredentials = wbCreds ?? new WorkBuddyCredentials({ env });
  const traeCredentials = traeCreds ?? new TraeCredentials({ env });
  const wb = new WorkBuddyMediaClient({ credentials: wbCredentials, endpoint: env.WORKBUDDY_ENDPOINT, fetchImpl, log });
  const trae = new TraeMediaClient({ credentials: traeCredentials, fetchImpl, log });
  const traeJobs = new Map();
  const resolveOutputDir = () => path.resolve(env.MEDIA_MCP_OUTPUT_DIR?.trim() || path.join(process.cwd(), "generated-media"));
  // Pace of the Trae text-to-image poll (see providers/trae/generate.mjs); the defaults are what Trae needs.
  const traePolling = { pollIntervalMs: asInt(env.TRAE_POLL_INTERVAL_MS), graceMs: asInt(env.TRAE_UNCONFIRMED_GRACE_MS) };

  // Trae exposes a usage meter but no per-call bill, so a call's cost is the difference of two readings.
  // The meter is optional: never fail a generation because it could not be read.
  const traeMeter = async () => {
    try {
      return summarizeTraeUsage(await trae.readUsage());
    } catch {
      return null;
    }
  };
  const meterDelta = (before, after) => ({
    creditsUsed: typeof before?.balance === "number" && typeof after?.balance === "number" ? Math.round((before.balance - after.balance) * 1000) / 1000 : null,
    meterBefore: before?.balance ?? null,
    meterAfter: after?.balance ?? null,
  });
  const creditLine = (m) =>
    m.creditsUsed === null
      ? "credits: no usage reading"
      : m.creditsUsed === 0
        ? `credits: none recorded at return time (usage meter ${m.meterBefore} -> ${m.meterAfter}; Trae may bill later, see trae_usage)`
        : `credits: ${m.creditsUsed} (usage meter ${m.meterBefore} -> ${m.meterAfter})`;

  const wbTaskLine = (r) => `${r.credit !== undefined ? `credit used: ${r.credit}` : "no credit reported"}`;

  // ---- long jobs return a handle instead of blocking the client forever ----
  // `start` runs the generation and reports the task id once submitted. If it has not
  // finished within waitSeconds, the background waiting is aborted (so nothing is
  // downloaded twice) and `{ __running, taskId }` is handed back for wb_task_status.
  async function wbRunWithWait(start, waitSeconds) {
    const controller = new AbortController();
    let resolveSubmitted;
    const submitted = new Promise((resolve) => {
      resolveSubmitted = resolve;
    });
    const guarded = start({ signal: controller.signal, onSubmitted: resolveSubmitted }).then(
      (r) => ({ done: r }),
      (e) => {
        throw e;
      }
    );
    try {
      const first = await Promise.race([guarded, submitted.then((id) => ({ id }))]);
      if (first.done) return first.done;
      if (waitSeconds > 0) {
        const later = await Promise.race([guarded, sleep(waitSeconds * 1000).then(() => null)]);
        if (later) return later.done;
      }
      controller.abort();
      return { __running: true, taskId: first.id };
    } catch (e) {
      if (e instanceof MediaError && e.code === "UPSTREAM_TIMEOUT" && e.taskId) return { __running: true, taskId: e.taskId };
      throw e;
    }
  }

  const tools = [
    {
      name: "media_status",
      description: "Check which media backends are usable on this machine: WorkBuddy and Trae CN login state, token expiry and the WorkBuddy model catalogue. Free, generates nothing.",
      inputSchema: obj({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run() {
        const out = {};
        try {
          const info = wbCredentials.describe();
          const session = await wbCredentials.readSession();
          const caps = await wb.capabilities();
          out.workbuddy = {
            ...info,
            loggedIn: true,
            tokenExpiresAt: Number.isFinite(Number(session.expiresAt)) ? new Date(Number(session.expiresAt)).toISOString() : null,
            endpoint: wb.endpoint,
            imageModels: caps.find((c) => c.key === "image.generate")?.models.map((m) => m.model_id) ?? [],
            videoModels: caps.find((c) => c.key === "video.generate")?.models.map((m) => m.model_id) ?? [],
          };
        } catch (e) {
          out.workbuddy = { usable: false, error: describeError(e) };
        }
        try {
          const info = traeCredentials.describe();
          const session = await traeCredentials.readSession();
          const meter = await traeMeter();
          out.trae = {
            ...info,
            loggedIn: true,
            tokenExpiresAt: session.expiresAt ?? null,
            usable: Date.parse(session.expiresAt) > Date.now(),
            credits: meter?.balance === null ? null : { balance: meter.balance, quota: meter.quota, consumed: meter.consumed },
          };
        } catch (e) {
          out.trae = { usable: false, error: describeError(e) };
        }
        out.outputDir = resolveOutputDir();
        return textResult(JSON.stringify(out, null, 2), out);
      },
    },
    {
      name: "wb_models",
      description: "List the image and video generation models available to the signed-in WorkBuddy account, with their limits (resolutions, aspect ratios, reference counts, durations). Free.",
      inputSchema: obj({ kind: { type: "string", enum: ["image", "video", "all"], description: "Which catalogue to return. Default: all." } }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(args) {
        const caps = await wb.capabilities();
        const kind = args.kind ?? "all";
        const pick = (key, k) => (kind === "all" || kind === k ? { default: caps.find((c) => c.key === key)?.default_model, models: listModels(caps.find((c) => c.key === key), k) } : undefined);
        const out = { image: pick("image.generate", "image"), video: pick("video.generate", "video") };
        return textResult(JSON.stringify(out, null, 2), out);
      },
    },
    {
      name: "wb_generate_image",
      description: `Generate (or edit with reference images) a still image through the signed-in WorkBuddy account. ${CREDITS_NOTE} Saves the image under output_dir and returns it embedded plus its path.`,
      inputSchema: obj(
        {
          prompt: str("What to generate. With reference images: describe only the change and what must stay, referring to references as image 1, image 2, ..."),
          images: strArray("Reference images (local path, http(s) URL or data URL). Providing any switches the model to editing mode."),
          model: str("Model id from wb_models. Omit for the account default."),
          resolution: str('Tier such as "1K", "1.5K", "2K", "4K", "8K" when the model lists it.'),
          aspect_ratio: str('W:H such as "1:1", "16:9", "9:16", "3:4".'),
          size: str("Exact WxH pixels (overrides resolution and aspect_ratio)."),
          n: { type: "integer", minimum: 1, description: "Number of images to request." },
          output_format: str("Output format when the model allows it (e.g. png, jpeg, webp)."),
          footnote: str("Watermark switch for models that support it: false, 0, off or no turns the watermark off; omitted keeps it on."),
          background: { type: "string", enum: ["transparent"], description: "Only for models with native alpha support." },
          file_name: str("Base name for the saved file (extension is added). Default: derived from the prompt."),
          output_dir: str("Directory to save into. Default: generated-media under the working directory."),
          wait_seconds: { type: "integer", minimum: 0, description: "How long to wait for the result before returning a task handle. Default: 300." },
        },
        ["prompt"]
      ),
      annotations: { destructiveHint: false, openWorldHint: true },
      async run(args, { signal, onProgress }) {
        const dir = resolveDir(args.output_dir, resolveOutputDir());
        const wait = asInt(args.wait_seconds) ?? 300;
        const result = await wbRunWithWait(
          ({ signal, onSubmitted }) =>
            generateImage(wb, args, {
              dir,
              signal,
              onProgress: (p) => {
                if (p.stage === "submitted") {
                  onSubmitted(p.task?.task_id);
                  onProgress?.({ progress: 1, total: 2, message: `task ${p.task?.task_id} submitted` });
                } else {
                  onProgress?.({ progress: 1, total: 2, message: `status: ${p.task?.status}` });
                }
              },
            }),
          wait
        );
        if (result.__running) {
          return textResult(
            `Image task ${result.taskId} is still running on WorkBuddy's servers. Poll it with wb_task_status (task_id "${result.taskId}", output_dir "${dir}"). Do not submit the same prompt again: it would cost credits twice.`,
            { status: "running", taskId: result.taskId, outputDir: dir }
          );
        }
        return fileResult({
          headline: `Generated ${result.files.length} image(s) with WorkBuddy (model ${result.model}, mode ${result.mode}).`,
          details: [`task_id: ${result.taskId}`, wbTaskLine(result)],
          files: result.files,
          structured: { provider: "workbuddy", model: result.model, taskId: result.taskId, credit: result.credit ?? null },
        });
      },
    },
    {
      name: "wb_generate_video",
      description: `Generate a video through the signed-in WorkBuddy account: text-to-video, first/last-frame animation, or reference-driven generation. ${CREDITS_NOTE} Returns a running task handle when it does not finish within wait_seconds; collect later with wb_task_status.`,
      inputSchema: obj(
        {
          prompt: str("What the video should show."),
          model: str("Model id from wb_models. Omit for the account default."),
          first_frame: str("Image to start from (local path, http(s) URL or data URL)."),
          last_frame: str("Image to end on; requires first_frame."),
          reference_images: strArray("Reference images for subject/style consistency (max 16)."),
          reference_videos: strArray("Reference videos, MP4/MOV (max 8)."),
          reference_audios: strArray("Reference audios, MP3/WAV (max 8)."),
          seconds: { type: "integer", description: "Duration in seconds within the model's range." },
          resolution: str('Tier listed by the model, e.g. "720P", "1080P", "768P", "2K".'),
          aspect_ratio: str('W:H or "adaptive", as listed by the model.'),
          audio: { type: "boolean", description: "Audio switch; only for models with audio_switch." },
          file_name: str("Base name for the saved file (.mp4 is appended)."),
          output_dir: str("Directory to save into. Default: generated-media under the working directory."),
          wait_seconds: { type: "integer", minimum: 0, description: "How long to wait before returning a task handle. Default: 240." },
        },
        ["prompt"]
      ),
      annotations: { destructiveHint: false, openWorldHint: true },
      async run(args, { signal, onProgress }) {
        const dir = resolveDir(args.output_dir, resolveOutputDir());
        const wait = asInt(args.wait_seconds) ?? 240;
        const result = await wbRunWithWait(
          ({ signal, onSubmitted }) =>
            generateVideo(wb, args, {
              dir,
              signal,
              onProgress: (p) => {
                if (p.stage === "submitted") {
                  onSubmitted(p.task?.task_id);
                  onProgress?.({ progress: 1, total: 3, message: `task ${p.task?.task_id} submitted` });
                } else {
                  onProgress?.({ progress: 2, total: 3, message: `status: ${p.task?.status}` });
                }
              },
            }),
          wait
        );
        if (result.__running) {
          return textResult(
            `Video task ${result.taskId} is still running on WorkBuddy's servers (generation takes several minutes). Poll it with wb_task_status (task_id "${result.taskId}", output_dir "${dir}"). Do not submit the same prompt again: it would cost credits twice.`,
            { status: "running", taskId: result.taskId, outputDir: dir }
          );
        }
        return fileResult({
          headline: `Generated ${result.files.length} video(s) with WorkBuddy (model ${result.model}, type ${result.type}).`,
          details: [`task_id: ${result.taskId}`, wbTaskLine(result)],
          files: result.files,
          structured: { provider: "workbuddy", model: result.model, type: result.type, taskId: result.taskId, credit: result.credit ?? null },
        });
      },
    },
    {
      name: "wb_task_status",
      description: "Check a WorkBuddy media task returned as still running, optionally keep waiting, and download the result into output_dir once it has succeeded.",
      inputSchema: obj(
        {
          task_id: str("Task id from wb_generate_image / wb_generate_video."),
          output_dir: str("Directory to download results into. Default: generated-media under the working directory."),
          file_name: str("Base name for downloaded files."),
          wait_seconds: { type: "integer", minimum: 0, description: "Keep polling up to this long when the task is still running. Default: 120." },
          kind: { type: "string", enum: ["image", "video"], description: "Artifact type to collect. Default: inferred from the task when possible, else image." },
        },
        ["task_id"]
      ),
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(args, { signal, onProgress }) {
        let task = await wb.getTask(args.task_id, { signal });
        if (!task) throw new MediaError("TASK_NOT_FOUND", `WorkBuddy has no task ${args.task_id}.`, { provider: "workbuddy", taskId: args.task_id });
        const wait = asInt(args.wait_seconds) ?? 120;
        if (!["succeeded", "failed", "cancelled"].includes(task.status) && wait > 0) {
          // A still-running task after the wait window is reported as such below.
          task = await wb.waitForTask(task, { signal, timeoutMs: wait * 1000, onProgress: (t) => onProgress?.({ message: `status: ${t.status}` }) }).catch((e) => {
            if (e instanceof MediaError && e.code === "UPSTREAM_TIMEOUT") return task;
            throw e;
          });
        }
        const kind = args.kind ?? (task.capability === "video.generate" || (task.artifacts ?? []).some((a) => a.kind === "video") ? "video" : "image");
        if (task.status !== "succeeded") {
          if (task.status === "failed" || task.status === "cancelled") throw describeTaskFailure(task);
          return textResult(`Task ${task.task_id} is ${task.status}. Call again later to collect the result.`, { status: task.status, taskId: task.task_id });
        }
        const dir = resolveDir(args.output_dir, resolveOutputDir());
        const stem = `${fileNameStem(args.file_name ?? kind, 30)}_${task.task_id.slice(-8)}_${localTimestamp()}`;
        const saved = await collectArtifacts(wb, task, kind, { dir, stem, signal });
        return fileResult({
          headline: `Collected ${saved.length} ${kind}(s) from WorkBuddy task ${task.task_id}.`,
          details: [`status: ${task.status}`],
          files: saved,
          structured: { provider: "workbuddy", taskId: task.task_id, kind },
        });
      },
    },
    {
      name: "wb_cancel_task",
      description: "Cancel a still-running WorkBuddy media task.",
      inputSchema: obj({ task_id: str("Task id to cancel.") }, ["task_id"]),
      annotations: { destructiveHint: true, openWorldHint: true },
      async run(args, { signal }) {
        await wb.cancel(args.task_id, { signal });
        return textResult(`Cancellation requested for WorkBuddy task ${args.task_id}.`, { status: "cancel_requested", taskId: args.task_id });
      },
    },
    {
      name: "trae_generate_image",
      description: `Generate a 1024x1024 still image through the signed-in Trae CN account. ${CREDITS_NOTE} Text-to-image waits until Trae's "still generating" stock picture is replaced by the real one (seconds to about a minute). Reference images must be http(s) URLs and go through Trae's agent-tool endpoint, which may refuse with a rate limit (4011) even while text-to-image works. Saves the image under output_dir and returns it embedded plus its path.`,
      inputSchema: obj(
        {
          prompt: str("What to generate."),
          images: strArray("Optional reference image URLs (max 9) for image-to-image generation."),
          size: str('Requested size as "WxH". Default "1024x1024", the only size seen honoured: a "2048x2048" request still produced a 1024x1024 picture. The result reports the actual size.'),
          file_name: str("Base name for the saved file (extension is added)."),
          output_dir: str("Directory to save into. Default: generated-media under the working directory."),
          wait_seconds: { type: "integer", minimum: 0, description: "How long to keep polling for the finished picture. Default: 180." },
        },
        ["prompt"]
      ),
      annotations: { destructiveHint: false, openWorldHint: true },
      async run(args, { signal, onProgress }) {
        const meterBefore = await traeMeter();
        const result = await generateTraeImage(trae, args, {
          dir: resolveDir(args.output_dir, resolveOutputDir()),
          signal,
          timeoutMs: (asInt(args.wait_seconds) ?? 180) * 1000,
          ...traePolling,
          onProgress: (p) => onProgress?.({ progress: p.attempt, message: `Trae is still generating (${Math.round(p.elapsedMs / 1000)} s, request ${p.attempt})` }),
        });
        const credit = meterDelta(meterBefore, await traeMeter());
        return fileResult({
          headline: `Generated ${result.files.length} image(s) with Trae CN${result.model ? ` (model ${result.model})` : ""}.`,
          details: [
            result.width ? `size: ${result.width}x${result.height}` : null,
            result.elapsedMs !== undefined ? `ready after ${result.attempts} request(s), ${(result.elapsedMs / 1000).toFixed(1)} s` : null,
            creditLine(credit),
            result.unconfirmed ? "warning: accepted without a storage ETag, so this is not confirmed to be the finished picture; look at it before relying on it." : null,
          ].filter(Boolean),
          files: result.files,
          structured: {
            provider: "trae",
            model: result.model ?? null,
            via: result.via ?? null,
            width: result.width ?? null,
            height: result.height ?? null,
            attempts: result.attempts ?? null,
            elapsedMs: result.elapsedMs ?? null,
            unconfirmed: Boolean(result.unconfirmed),
            ...credit,
          },
        });
      },
    },
    {
      name: "trae_usage",
      description: "Read the Trae CN account's usage meter: remaining credits, quota, consumed amount, usage and expiry of each credit pack, fast-request quota. Free. Trae has no per-call bill, so this is also how to check what a generation cost.",
      inputSchema: obj({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run() {
        const summary = summarizeTraeUsage(await trae.readUsage());
        return textResult(JSON.stringify(summary, null, 2), summary);
      },
    },
    {
      name: "trae_generate_video",
      description: `Generate a video through the signed-in Trae CN account (Seedance). ${CREDITS_NOTE} Reference images/videos must be http(s) URLs. Returns a job handle when generation is not done within wait_seconds; collect it with trae_job_status.`,
      inputSchema: obj(
        {
          prompt: str("What the video should show."),
          images: strArray("Reference image URLs (max 9)."),
          videos: strArray("Reference video URLs, MP4/MOV (max 3)."),
          resolution: { type: "string", enum: ["480p", "720p", "1080p", "4k"], description: "Output resolution. Default: 720p." },
          ratio: { type: "string", enum: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"], description: "Output aspect ratio. Default: adaptive." },
          duration: { type: "integer", minimum: -1, maximum: 15, description: "Seconds. -1 lets the backend choose; otherwise up to 15. Default: -1." },
          total_input_video_duration_ms: { type: "integer", minimum: 0, description: "Total duration of the reference videos in milliseconds, when known." },
          file_name: str("Base name for the saved file (.mp4 is appended)."),
          output_dir: str("Directory to save into. Default: generated-media under the working directory."),
          wait_seconds: { type: "integer", minimum: 0, description: "How long to wait before returning a job handle. Default: 240." },
        },
        ["prompt"]
      ),
      annotations: { destructiveHint: false, openWorldHint: true },
      async run(args, { onProgress }) {
        buildTraeVideoBody(args); // validate before opening the stream
        const meterBefore = await traeMeter();
        const jobId = crypto.randomUUID();
        const job = { id: jobId, status: "running", startedAt: Date.now(), events: 0, lastEvent: null, credit: null };
        job.controller = new AbortController();
        job.promise = runTraeVideo(trae, args, {
          dir: resolveDir(args.output_dir, resolveOutputDir()),
          signal: job.controller.signal,
          onEvent: (ev) => {
            job.events += 1;
            job.lastEvent = ev.data.slice(0, 300);
            onProgress?.({ message: `event ${job.events}: ${job.lastEvent}` });
          },
        }).then(
          // The meter is read inside the chain so a reply that waits on the job also carries the cost.
          async (r) => Object.assign(job, { status: "succeeded", result: r, credit: meterDelta(meterBefore, await traeMeter()) }),
          (e) => Object.assign(job, { status: "failed", error: describeError(e) })
        );
        traeJobs.set(jobId, job);
        const wait = asInt(args.wait_seconds) ?? 240;
        if (wait > 0) await Promise.race([job.promise.catch(() => {}), sleep(wait * 1000)]);
        return jobReply(job);
      },
    },
    {
      name: "trae_job_status",
      description: "Check a Trae video job returned as still running, optionally keep waiting, and get the saved video once it has finished.",
      inputSchema: obj(
        {
          job_id: str("Job id from trae_generate_video."),
          wait_seconds: { type: "integer", minimum: 0, description: "Keep waiting up to this long. Default: 120." },
        },
        ["job_id"]
      ),
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(args, { signal }) {
        const job = traeJobs.get(args.job_id);
        if (!job) throw new MediaError("JOB_NOT_FOUND", `No Trae video job ${args.job_id} in this server process.`, { provider: "trae" });
        const wait = asInt(args.wait_seconds) ?? 120;
        if (job.status === "running" && wait > 0) {
          await Promise.race([job.promise.catch(() => {}), sleep(wait * 1000, signal)]);
        }
        return jobReply(job);
      },
    },
  ];

  function jobReply(job) {
    if (job.status === "running") {
      return textResult(
        `Trae video job ${job.id} is still running (${job.events} stream events so far${job.lastEvent ? `, last: ${job.lastEvent}` : ""}). Poll it with trae_job_status. Do not submit the same prompt again: it would cost credits twice.`,
        { status: "running", jobId: job.id, events: job.events, lastEvent: job.lastEvent }
      );
    }
    if (job.status === "failed") {
      return { content: [{ type: "text", text: `Trae video job ${job.id} failed: ${job.error}` }], isError: true, structuredContent: { status: "failed", jobId: job.id, error: job.error } };
    }
    const r = job.result;
    return fileResult({
      headline: `Generated ${r.files.length} video(s) with Trae CN.`,
      details: [r.duration !== undefined ? `duration: ${r.duration}` : null, r.lastFrameUrl ? `last_frame: ${r.lastFrameUrl}` : null, creditLine(job.credit)].filter(Boolean),
      files: r.files,
      structured: { provider: "trae", jobId: job.id, duration: r.duration ?? null, lastFrameUrl: r.lastFrameUrl ?? null, ...job.credit },
    });
  }

  return {
    // Tools never throw: failures come back as `isError` results with a stable error code,
    // so direct callers and the MCP layer see the same shape.
    tools: tools.map((t) => ({
      ...t,
      async run(args, ctx) {
        try {
          return await t.run(args, ctx);
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          return errorResult(e);
        }
      },
    })),
    dispose: () => wbCredentials.dispose(),
  };
}
