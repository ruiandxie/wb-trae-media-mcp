// Trae CN image / video generation on top of the Trae client.
import { writeFile } from "node:fs/promises";
import { MediaError } from "../../errors.mjs";
import { availablePath, fileNameStem, localTimestamp, safeExt, sleep, sniffMime } from "../../util.mjs";
import { TRAE_RATIOS, TRAE_RESOLUTIONS, mediaUrlFromPayload } from "./client.mjs";
import { classifyTraeImage, jpegDimensions } from "./generating-placeholder.mjs";

// Limits documented by the harness tool schema (harness\tools\src\generate_video\input.rs).
const MAX_IMAGE_INPUTS = 9;
const MAX_VIDEO_INPUTS = 3;
const MAX_DURATION_SECONDS = 15;
// The legacy GET holds the request for a few seconds; when the model is slower it answers with a stock
// picture and the finished one replaces it after ~60 s (both seen in testing).
const IMAGE_POLL_MS = 5000;
const IMAGE_TIMEOUT_MS = 180000;
// A response that is neither the stock picture nor a stored object is accepted once it has persisted
// this long; a stock picture this code does not know would look no different at first.
const UNCONFIRMED_GRACE_MS = 45000;

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/** Trae's image tool has a single size (harness GenerateImageArgs.image_size = "1024x1024"); other WxH values are passed through. */
export function normalizeTraeSize(v) {
  const s = String(v).trim();
  const m = s.match(/^(\d{2,5})\s*[xX×]\s*(\d{2,5})$/);
  if (m) return `${Number(m[1])}x${Number(m[2])}`;
  throw new MediaError("INVALID_SIZE", `size must look like "1024x1024"; got "${s}".`, { provider: "trae" });
}

export function normalizeTraeResolution(v) {
  const s = String(v).trim().toLowerCase();
  if (!TRAE_RESOLUTIONS.includes(s)) {
    throw new MediaError("INVALID_RESOLUTION", `resolution must be one of ${TRAE_RESOLUTIONS.join(", ")}; got "${v}".`, { provider: "trae" });
  }
  return s;
}

export function normalizeTraeRatio(v) {
  const s = String(v).trim();
  if (s.toLowerCase() === "adaptive") return "adaptive";
  const m = s.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  if (!m) throw new MediaError("INVALID_RATIO", `ratio must look like "16:9" or "adaptive"; got "${v}".`, { provider: "trae" });
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!(a > 0) || !(b > 0)) throw new MediaError("INVALID_RATIO", `ratio must have positive sides; got "${v}".`, { provider: "trae" });
  const g = gcd(a, b);
  return `${a / g}:${b / g}`;
}

/** Trae's media endpoints take URLs; local files are not uploaded by this implementation yet. */
function toUrl(input, label) {
  const s = String(input ?? "").trim();
  if (/^https?:\/\//i.test(s)) return s;
  throw new MediaError("TRAE_INPUT_MUST_BE_URL", `${label} must be an http(s) URL when using Trae: "${s.slice(0, 120)}".`, {
    provider: "trae",
    hint: "Trae reference upload is not implemented; host the file somewhere reachable and pass its URL, or use the WorkBuddy tools for local files.",
  });
}

async function save(dir, stem, buffer, mime, fallbackExt) {
  const type = sniffMime(buffer) ?? mime ?? undefined;
  const file = await availablePath(dir, stem, safeExt(type, fallbackExt));
  await writeFile(file, buffer);
  return { path: file, bytes: buffer.length, mimeType: type, buffer };
}

const sizeFields = (bytes) => {
  const dims = jpegDimensions(bytes);
  return dims ? { width: dims.width, height: dims.height } : {};
};

/**
 * Request the legacy GET until it stops answering with the stock "still generating" picture.
 * Every request reads the same prompt + size, so polling never starts a second generation.
 */
export async function pollTraeImage(client, { prompt, image_size }, { signal, onProgress, timeoutMs = IMAGE_TIMEOUT_MS, intervalMs = IMAGE_POLL_MS, graceMs = UNCONFIRMED_GRACE_MS }) {
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    const res = await client.getImage({ prompt, image_size, signal });
    const verdict = classifyTraeImage(res.buffer, res.headers);
    const elapsedMs = Date.now() - started;
    if (verdict.status === "ready") return { ...res, verdict, attempts: attempt, elapsedMs, unconfirmed: false };
    if (verdict.status === "pending" && elapsedMs >= Math.min(graceMs, timeoutMs)) return { ...res, verdict, attempts: attempt, elapsedMs, unconfirmed: true };
    if (elapsedMs >= timeoutMs) {
      throw new MediaError("TRAE_GENERATING_TIMEOUT", `Trae is still generating after ${Math.round(elapsedMs / 1000)} s (${attempt} requests).`, {
        provider: "trae",
        retryable: true,
        hint: "Call trae_generate_image again with the same prompt and size. Trae keeps the picture per prompt and size, so the retry reads the finished one instead of generating again.",
      });
    }
    onProgress?.({ attempt, elapsedMs, verdict });
    await sleep(Math.max(250, Math.min(intervalMs, timeoutMs - elapsedMs)), signal);
  }
}

export async function generateTraeImage(client, input, { dir, signal, onProgress, timeoutMs, pollIntervalMs, graceMs }) {
  if (!input.prompt?.trim()) throw new MediaError("MISSING_PROMPT", "prompt is required.", { provider: "trae" });
  const images = input.images ?? [];
  if (images.length > MAX_IMAGE_INPUTS) throw new MediaError("TOO_MANY_REFERENCES", `Trae accepts at most ${MAX_IMAGE_INPUTS} reference images.`, { provider: "trae" });
  const image_urls = images.map((x, i) => toUrl(x, `images[${i}]`));
  const image_size = input.size ? normalizeTraeSize(input.size) : undefined;
  let buffer;
  let mimeType;
  let meta = {};
  if (image_urls.length) {
    // Only the tool endpoint takes references. Exactly one request is made per call so a
    // call can never be billed twice.
    meta = { via: "tool" };
    const result = await client.generateImage({ prompt: input.prompt, image_size, image_urls, signal });
    if (result.kind === "bytes") {
      if (classifyTraeImage(result.buffer, result.headers).status === "placeholder") {
        throw new MediaError("TRAE_PLACEHOLDER", "Trae answered with its \"image is generating\" stock picture instead of a picture.", {
          provider: "trae",
          hint: "The reference-image endpoint has no polling form that this implementation knows of. Call trae_generate_image without reference images, which polls until the picture is ready.",
        });
      }
      buffer = result.buffer;
      mimeType = result.mimeType;
      meta = { ...meta, ...sizeFields(buffer) };
    } else {
      const url = mediaUrlFromPayload(result.json?.data ?? result.json, "image");
      if (!url) {
        throw new MediaError("BAD_RESPONSE", "Trae returned a success envelope without an image URL.", {
          provider: "trae",
          hint: `Raw response: ${JSON.stringify(result.json).slice(0, 600)}`,
        });
      }
      ({ buffer, contentType: mimeType } = await client.download(url, { signal }));
      const d = result.json?.data;
      meta = { via: "tool", url, ...(d && typeof d === "object" ? { model: d.model, duration_ms: d.duration_ms } : {}) };
    }
  } else {
    // Legacy GET form used by the IDE renderer for inline images: prompt + size only. While the model
    // runs it answers with a stock picture, so keep reading until the finished picture replaces it.
    const legacy = await pollTraeImage(
      client,
      { prompt: input.prompt, image_size },
      { signal, onProgress, timeoutMs, ...(pollIntervalMs ? { intervalMs: pollIntervalMs } : {}), ...(graceMs ? { graceMs } : {}) }
    );
    buffer = legacy.buffer;
    mimeType = legacy.mimeType;
    meta = { via: "get", attempts: legacy.attempts, elapsedMs: legacy.elapsedMs, ...(legacy.unconfirmed ? { unconfirmed: true } : {}), ...sizeFields(buffer) };
  }
  const stem = `${fileNameStem(input.file_name ?? input.prompt, 30) || "image"}_${localTimestamp()}`;
  const saved = await save(dir, stem, buffer, mimeType, ".png");
  return { provider: "trae", ...meta, files: [saved] };
}

/** Build the video request body; exported for dry-run validation in the tool layer. */
export function buildTraeVideoBody(input) {
  if (!input.prompt?.trim()) throw new MediaError("MISSING_PROMPT", "prompt is required.", { provider: "trae" });
  const images = input.images ?? [];
  const videos = input.videos ?? [];
  if (images.length > MAX_IMAGE_INPUTS) throw new MediaError("TOO_MANY_REFERENCES", `Trae accepts at most ${MAX_IMAGE_INPUTS} reference images.`, { provider: "trae" });
  if (videos.length > MAX_VIDEO_INPUTS) throw new MediaError("TOO_MANY_REFERENCES", `Trae accepts at most ${MAX_VIDEO_INPUTS} reference videos.`, { provider: "trae" });
  const duration = input.duration === undefined || input.duration === null ? undefined : Number(input.duration);
  if (duration !== undefined && !(duration === -1 || (Number.isInteger(duration) && duration >= 1 && duration <= MAX_DURATION_SECONDS))) {
    throw new MediaError("INVALID_DURATION", `duration must be -1 (backend choice) or 1-${MAX_DURATION_SECONDS} seconds; got ${input.duration}.`, { provider: "trae" });
  }
  return {
    prompt: input.prompt,
    ...(images.length ? { image_urls: images.map((x, i) => toUrl(x, `images[${i}]`)) } : {}),
    ...(videos.length ? { video_urls: videos.map((x, i) => toUrl(x, `videos[${i}]`)) } : {}),
    ...(Number.isFinite(Number(input.total_input_video_duration_ms)) && input.total_input_video_duration_ms !== undefined ? { total_input_video_duration_ms: Number(input.total_input_video_duration_ms) } : {}),
    ...(input.resolution ? { resolution: normalizeTraeResolution(input.resolution) } : {}),
    ...(input.ratio ? { ratio: normalizeTraeRatio(input.ratio) } : {}),
    ...(duration !== undefined ? { duration } : {}),
  };
}

export async function runTraeVideo(client, input, { dir, signal, onEvent }) {
  const body = buildTraeVideoBody(input);
  const events = await client.streamVideo(body, { signal, onEvent });
  let final = null;
  for (let i = events.length - 1; i >= 0 && !final; i--) {
    const ev = events[i];
    if (!ev.json || typeof ev.json !== "object") continue;
    const code = Number(ev.json.code ?? 0);
    if (!(code === 0 || code === 200)) {
      throw new MediaError(`TRAE_${ev.json.code}`, ev.json.message ?? "Trae video generation failed", { provider: "trae", hint: `Raw event: ${ev.data.slice(0, 600)}` });
    }
    const url = mediaUrlFromPayload(ev.json.data ?? ev.json, "video");
    if (url) {
      const d = ev.json.data && typeof ev.json.data === "object" ? ev.json.data : {};
      final = { url, lastFrameUrl: d.last_frame_uri, duration: d.duration, status: d.status };
    }
  }
  if (!final) {
    const tail = events.slice(-3).map((e) => e.data.slice(0, 300)).join("\n");
    throw new MediaError("BAD_RESPONSE", "Trae's video stream ended without a video URL.", { provider: "trae", hint: `Last events:\n${tail}` });
  }
  const { buffer, contentType } = await client.download(final.url, { signal });
  const stem = `${fileNameStem(input.file_name ?? input.prompt, 30) || "video"}_${localTimestamp()}`;
  const saved = await save(dir, stem, buffer, contentType, ".mp4");
  return { provider: "trae", ...final, files: [saved], eventCount: events.length };
}
