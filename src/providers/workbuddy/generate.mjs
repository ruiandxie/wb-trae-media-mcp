// WorkBuddy image / video generation on top of the Miora client. Validation and parameter
// shaping mirror the vendor's ImageGen / VideoGen services so the backend sees requests it
// already accepts (model capabilities come from GET /capabilities).
import { writeFile } from "node:fs/promises";
import { MediaError } from "../../errors.mjs";
import { availablePath, fileNameStem, loadMedia, localTimestamp, safeExt, sniffMime } from "../../util.mjs";
import { ERROR_HINTS, WB_AUDIO_INPUT_MIME, WB_IMAGE_MIME, WB_VIDEO_INPUT_MIME } from "./client.mjs";

const caps = (model) => model.capabilities ?? {};
const gcd = (a, b) => (b ? gcd(b, a % b) : a);

export function canonicalRatio(t) {
  const m = String(t).match(/^\s*(\d+)\s*[:/]\s*(\d+)\s*$/);
  if (!m) return undefined;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!(a > 0) || !(b > 0)) return undefined;
  const g = gcd(a, b);
  return `${a / g}:${b / g}`;
}

const resolutionRank = (t) => ({ "0.5k": 0.5, "1k": 1, "1.5k": 1.5, "2k": 2, "2.5k": 2.5, "4k": 4, "5k": 5, "8k": 8 })[String(t).trim().toLowerCase()];

export function normalizeResolution(t, allowed) {
  const n = String(t).trim();
  if (!allowed?.length) return resolutionRank(n) !== undefined ? n.toUpperCase() : n;
  const exact = allowed.find((a) => a.toLowerCase() === n.toLowerCase());
  if (exact) return exact;
  const rank = resolutionRank(n);
  return (rank !== undefined && allowed.find((a) => resolutionRank(a) === rank)) || n;
}

export function normalizeAspectRatio(t, allowed) {
  const c = canonicalRatio(t);
  if (!c) return String(t).trim();
  const [a, b] = c.split(":").map(Number);
  return allowed?.find((x) => canonicalRatio(x) === c) ?? `${a}:${b}`;
}

const modelNameKey = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
const modelNames = (m) => [m.model_id, m.label, m.displayName ?? caps(m).displayName].filter((x) => x?.trim());
const describeModels = (list) => list.map((m) => (m.label && m.label !== m.model_id ? `${m.model_id} (${m.label})` : m.model_id)).join(", ");
const isDefaultAlias = (t) => !t?.trim() || ["default", "auto"].includes(t.trim().toLowerCase());

/** Resolve the requested model against a capability's model list (id / label / display name). */
export function pickModel(capability, wanted, accepts = () => true) {
  const all = capability.models ?? [];
  const usable = all.filter(accepts);
  if (isDefaultAlias(wanted)) {
    const preferred = usable.find((m) => m.model_id === capability.default_model) ?? usable.find((m) => m.default) ?? usable[0];
    if (!preferred) throw new MediaError("NO_MODEL_FOR_INPUT", "No available model accepts these inputs.", { provider: "workbuddy", hint: `Available models: ${describeModels(all)}. Adjust the inputs; nothing was generated and no credits were used.` });
    return preferred;
  }
  const key = wanted.trim().toLowerCase();
  const exact = all.find((m) => m.model_id.toLowerCase() === key) ?? all.find((m) => modelNames(m).some((n) => n.trim().toLowerCase() === key));
  if (exact) {
    if (!accepts(exact)) {
      throw new MediaError("MODEL_INPUTS_UNSUPPORTED", `Model ${exact.model_id} does not accept these inputs.`, {
        provider: "workbuddy",
        hint: usable.length ? `Models that do: ${describeModels(usable)}.` : "No available model accepts them; adjust the inputs.",
      });
    }
    return exact;
  }
  const fuzzy = all.filter((m) => modelNames(m).some((n) => modelNameKey(n).includes(modelNameKey(wanted))));
  if (fuzzy.length === 1 && accepts(fuzzy[0])) return fuzzy[0];
  if (fuzzy.length > 1) throw new MediaError("MODEL_AMBIGUOUS", `Model "${wanted}" matches several models: ${describeModels(fuzzy)}.`, { provider: "workbuddy", hint: "Call again with one exact model id." });
  throw new MediaError("MODEL_NOT_AVAILABLE", `Model "${wanted}" is not available.`, { provider: "workbuddy", hint: `Available: ${describeModels(all)}.` });
}

function checkPrompt(input, model) {
  if (!input.prompt?.trim()) throw new MediaError("MISSING_PROMPT", "prompt is required.", { provider: "workbuddy" });
  const limit = caps(model).promptLengthLimit && caps(model).promptLengthLimit > 0 ? caps(model).promptLengthLimit : 4000;
  const length = [...input.prompt.trim()].length;
  if (length > limit) throw new MediaError("PROMPT_TOO_LONG", `prompt is ${length} characters; model ${model.model_id} accepts at most ${limit}.`, { provider: "workbuddy", hint: "Nothing was generated and no credits were used." });
}

/** Image size parameters: exact `size` wins, otherwise resolution + aspect_ratio (vendor logic). */
export function shapeImageSize(model, input) {
  const c = caps(model);
  if (input.size) {
    const m = String(input.size).match(/^\s*(\d{2,5})\s*[xX×*]\s*(\d{2,5})\s*$/);
    if (!m) throw new MediaError("INVALID_SIZE", `size must be exact pixels like 1024x1024, got "${input.size}".`, { provider: "workbuddy", hint: "Or use resolution / aspect_ratio instead." });
    return { size: `${Number(m[1])}x${Number(m[2])}` };
  }
  const out = {};
  if (input.resolution) out.resolution = normalizeResolution(input.resolution, c.allowedResolutions);
  if (input.aspect_ratio) out.aspect_ratio = normalizeAspectRatio(input.aspect_ratio, c.aspectRatios);
  return out;
}

async function toReference(client, input, label, allowedMime, maxBytes, { signal }) {
  const { buffer, mimeType } = await loadMedia(input, { maxBytes, signal });
  const type = sniffMime(buffer) ?? mimeType?.toLowerCase();
  if (!allowedMime.has(type)) {
    throw new MediaError("REFERENCE_TYPE_UNSUPPORTED", `${label} "${String(input).slice(0, 120)}" is ${type ?? "not a recognized media file"}; accepted: ${[...allowedMime].join(", ")}.`, {
      provider: "workbuddy",
      hint: "Convert it first, then call again with all inputs. Nothing was generated and no credits were used.",
    });
  }
  return client.upload(buffer, type, { signal });
}

export function describeTaskFailure(task, models) {
  const err = task?.error ?? {};
  const code = err.code || "INTERNAL";
  const extra = code === "MODEL_NOT_AVAILABLE" && models?.length ? ` Available: ${describeModels(models)}.` : "";
  return new MediaError(code, err.message || `task ${task?.status}`, {
    provider: "workbuddy",
    retryable: Boolean(err.retryable),
    retryAfterSeconds: err.retry_after_seconds,
    requestId: err.requestId,
    taskId: task?.task_id,
    hint: (ERROR_HINTS[code] ?? (err.retryable ? "This error is retryable: retry at most once." : "Nothing usable was generated.")) + extra,
  });
}

/** Download the artifacts of a succeeded task into `dir`. */
export async function collectArtifacts(client, task, kind, { dir, stem, signal }) {
  if (task.status !== "succeeded") throw describeTaskFailure(task);
  const isKind = kind === "video" ? (a) => a.kind === "video" || a.mime_type?.startsWith("video/") : (a) => a.kind === "image" || a.mime_type?.startsWith("image/");
  const artifacts = (task.artifacts ?? []).filter(isKind);
  if (!artifacts.length) throw new MediaError("NO_ARTIFACT", `Task ${task.task_id} succeeded but returned no ${kind}.`, { provider: "workbuddy", taskId: task.task_id });
  const saved = [];
  for (const [i, art] of artifacts.entries()) {
    if (!art.url || art.expired) {
      throw new MediaError("ARTIFACT_EXPIRED", `Result ${i + 1} of task ${task.task_id} expired before it could be downloaded.`, {
        provider: "workbuddy",
        taskId: task.task_id,
        hint: "Generating again costs credits again; do not regenerate unless the user asks.",
      });
    }
    const { buffer, contentType } = await client.download(art.url, { signal });
    const mime = (art.mime_type ?? contentType ?? "").toLowerCase() || (kind === "video" ? "video/mp4" : "image/png");
    const file = await availablePath(dir, i > 0 ? `${stem}_${i + 1}` : stem, safeExt(mime, kind === "video" ? ".mp4" : ".png"));
    await writeFile(file, buffer);
    saved.push({ path: file, bytes: buffer.length, mimeType: mime, buffer });
  }
  return saved;
}

const credit = (task) => {
  const c = Number(task.billing?.actual_credit);
  return Number.isFinite(c) && c >= 0 && task.billing?.actual_credit ? c : undefined;
};

const imageAccepts = (refCount) => (m) => {
  const c = caps(m);
  const tools = c.supportedTools;
  const mode = refCount > 0 ? "edit_image" : "text_to_image";
  if (tools?.length && !tools.includes(mode)) return false;
  if (refCount > 0 && c.maxReferenceImages && refCount > c.maxReferenceImages) return false;
  return true;
};

export async function generateImage(client, input, { dir, signal, onProgress, timeoutMs = 600_000 }) {
  const refs = input.images ?? [];
  if (refs.length > 16) throw new MediaError("TOO_MANY_REFERENCES", "At most 16 reference images are accepted.", { provider: "workbuddy" });
  const capability = await client.capability("image.generate", { signal });
  const model = pickModel(capability, input.model, imageAccepts(refs.length));
  const c = caps(model);
  checkPrompt(input, model);
  if (input.background && !c.supportsBackground) {
    throw new MediaError("BACKGROUND_UNSUPPORTED", `Model ${model.model_id} does not support background=transparent.`, { provider: "workbuddy", hint: "Call again without background, then remove the background from the result separately." });
  }
  const maxRefBytes = c.referenceImagePreprocess?.maxSizeBytes ?? 32 * 1024 * 1024;
  const references = [];
  for (const img of refs) references.push(await toReference(client, img, "Reference image", WB_IMAGE_MIME, maxRefBytes, { signal }));
  const params = {
    prompt: input.prompt,
    ...(references.length ? { references } : {}),
    ...shapeImageSize(model, input),
    ...(input.background ? { background: input.background } : {}),
    ...(Number.isInteger(input.n) && input.n > 1 ? { n: input.n } : {}),
    ...(input.output_format ? { output_format: input.output_format } : {}),
    ...(input.footnote !== undefined ? { footnote: input.footnote } : {}),
  };
  let task = await client.submit("image.generate", model.model_id, params, { signal });
  onProgress?.({ stage: "submitted", task });
  task = await client.waitForTask(task, { signal, timeoutMs, onProgress: (t) => onProgress?.({ stage: "polling", task: t }) });
  const stem = `${fileNameStem(input.file_name ?? input.prompt, 30) || "image"}_${localTimestamp()}`;
  const saved = await collectArtifacts(client, task, "image", { dir, stem, signal });
  return { provider: "workbuddy", model: model.model_id, mode: references.length ? "edit" : "generate", taskId: task.task_id, credit: credit(task), files: saved };
}

const REF_LIMITS = { reference_images: 16, reference_videos: 8, reference_audios: 8 };

export function inferVideoType(input) {
  if (input.first_frame || input.last_frame) return "frames";
  return ["reference_images", "reference_videos", "reference_audios"].some((k) => input[k]?.length) ? "reference" : "text";
}

function validateVideoInputs(input) {
  const used = Object.keys(REF_LIMITS).filter((k) => input[k]?.length);
  if ((input.first_frame || input.last_frame) && used.length) {
    throw new MediaError("INPUTS_CONFLICT", `first_frame / last_frame cannot be combined with ${used.join(" / ")}.`, {
      provider: "workbuddy",
      hint: "Use frames to animate from (or to) an image, or references to keep a subject / motion / sound consistent.",
    });
  }
  if (input.last_frame && !input.first_frame) throw new MediaError("INPUTS_CONFLICT", "last_frame requires first_frame.", { provider: "workbuddy" });
  for (const k of used) {
    if (input[k].length > REF_LIMITS[k]) throw new MediaError("TOO_MANY_REFERENCES", `At most ${REF_LIMITS[k]} ${k} are accepted, but ${input[k].length} were given.`, { provider: "workbuddy" });
  }
}

const describeRange = (r) => (r ? (r.min === r.max ? `${r.min}` : `${r.min}-${r.max}`) : "any number");

function videoMismatch(model, input) {
  const c = caps(model);
  if (input.first_frame && !c.supportsImageUrl) return "does not support first_frame";
  if (input.last_frame && !c.supportsLastImageUrl) return "does not support last_frame";
  const ranges = { reference_images: c.referenceImagesRange, reference_videos: c.referenceVideosRange, reference_audios: c.referenceAudiosRange };
  const supported = { reference_images: c.supportsReferenceImages, reference_videos: c.supportsReferenceVideos, reference_audios: c.supportsReferenceAudios };
  for (const k of Object.keys(REF_LIMITS)) {
    const n = input[k]?.length ?? 0;
    if (!n) continue;
    if (!supported[k]) return `does not support ${k}`;
    const r = ranges[k];
    if (r && (n < r.min || n > r.max)) return `takes ${describeRange(r)} ${k}, but ${n} were given`;
  }
  return null;
}

export async function generateVideo(client, input, { dir, signal, onProgress, timeoutMs = 1_200_000 }) {
  validateVideoInputs(input);
  const type = inferVideoType(input);
  const capability = await client.capability("video.generate", { signal });
  const model = pickModel(capability, input.model, (m) => !videoMismatch(m, input));
  const c = caps(model);
  checkPrompt(input, model);
  if (input.audio !== undefined && !c.supportsAudioControl) {
    throw new MediaError("AUDIO_UNSUPPORTED", `Model ${model.model_id} does not support the audio switch.`, { provider: "workbuddy", hint: "Call again without `audio` (the model decides)." });
  }
  if (input.seconds !== undefined) {
    const r = c.secondsRange;
    if (r && (input.seconds < r.min || input.seconds > r.max)) {
      throw new MediaError("SECONDS_OUT_OF_RANGE", `Model ${model.model_id} generates ${r.min}-${r.max} seconds; asked for ${input.seconds}.`, { provider: "workbuddy" });
    }
  }
  const upload = async (list, allowed, label) => {
    const out = [];
    for (const item of list ?? []) out.push(await toReference(client, item, label, allowed, c.inputImageMaxSizeBytes ?? 64 * 1024 * 1024, { signal }));
    return out;
  };
  const [first] = await upload(input.first_frame ? [input.first_frame] : [], WB_IMAGE_MIME, "first_frame");
  const [last] = await upload(input.last_frame ? [input.last_frame] : [], WB_IMAGE_MIME, "last_frame");
  const reference_images = await upload(input.reference_images, WB_IMAGE_MIME, "reference_images");
  const reference_videos = await upload(input.reference_videos, WB_VIDEO_INPUT_MIME, "reference_videos");
  const reference_audios = await upload(input.reference_audios, WB_AUDIO_INPUT_MIME, "reference_audios");
  const params = {
    type,
    prompt: input.prompt,
    ...(first ? { first_frame: first } : {}),
    ...(last ? { last_frame: last } : {}),
    ...(reference_images.length ? { reference_images } : {}),
    ...(reference_videos.length ? { reference_videos } : {}),
    ...(reference_audios.length ? { reference_audios } : {}),
    ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
    ...(input.resolution ? { resolution: normalizeResolution(input.resolution, c.resolutions) } : {}),
    ...(input.aspect_ratio ? { aspect_ratio: normalizeAspectRatio(input.aspect_ratio, c.aspectRatios) } : {}),
    ...(input.audio !== undefined ? { audio: Boolean(input.audio) } : {}),
  };
  let task = await client.submit("video.generate", model.model_id, params, { signal });
  onProgress?.({ stage: "submitted", task });
  task = await client.waitForTask(task, { signal, timeoutMs, onProgress: (t) => onProgress?.({ stage: "polling", task: t }) });
  const stem = `${fileNameStem(input.file_name ?? input.prompt, 30) || "video"}_${localTimestamp()}`;
  const saved = await collectArtifacts(client, task, "video", { dir, stem, signal });
  return { provider: "workbuddy", model: model.model_id, type, taskId: task.task_id, credit: credit(task), files: saved };
}

/** Public model catalogue derived from /capabilities (no secrets). */
export function listModels(capability, kind) {
  return (capability?.models ?? []).map((m) => {
    const c = caps(m);
    return {
      id: m.model_id,
      name: m.label || c.displayName || m.model_id,
      description: m.description,
      default: m.model_id === capability.default_model || Boolean(m.default),
      ...(kind === "image"
        ? {
            modes: c.supportedTools ?? [],
            max_reference_images: c.maxReferenceImages,
            resolutions: c.allowedResolutions,
            aspect_ratios: c.aspectRatios,
            async: Boolean(c.supportsAsyncSubmit),
            estimated_seconds: c.estimatedDurationSeconds,
          }
        : {
            seconds: c.secondsRange ? `${c.secondsRange.min}-${c.secondsRange.max}` : undefined,
            default_seconds: c.defaultSeconds,
            resolutions: c.resolutions,
            aspect_ratios: c.aspectRatios,
            first_frame: Boolean(c.supportsImageUrl),
            last_frame: Boolean(c.supportsImageUrl && c.supportsLastImageUrl),
            reference_images: c.supportsReferenceImages ? c.referenceImagesRange : undefined,
            reference_videos: c.supportsReferenceVideos ? c.referenceVideosRange : undefined,
            reference_audios: c.supportsReferenceAudios ? c.referenceAudiosRange : undefined,
            audio_switch: Boolean(c.supportsAudioControl),
            estimated_seconds: c.estimatedDurationSeconds,
          }),
    };
  });
}
