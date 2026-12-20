// WorkBuddy "Miora" media API client (protocol recovered from cli/dist/codebuddy-lite-wb.mjs, 5.13.2).
//
//   base:  {WORKBUDDY_ENDPOINT:-https://www.workbuddy.cn}/miora/v1
//   auth:  Authorization: Bearer <accessToken>       (the desktop app's login token)
//   GET    /capabilities                 -> { capabilities: [{key, title, models[], default_model, ...}] }
//   POST   /uploads {mime_type,bytes,sha256} -> {file_key, reused, upload:{url,method,headers}}
//          then PUT the raw bytes to upload.url when reused === false
//   POST   /tasks {capability, model, params}  (Idempotency-Key header) -> task
//   POST   /tasks/batch-get {task_ids}  -> { tasks: [...] }
//   POST   /tasks/{id}/cancel
//   envelope: { code, msg, data, error_code, retryable, retry_after_seconds, requestId }
import { MediaError } from "../../errors.mjs";
import { randomIdempotencyKey, sha256, sleep } from "../../util.mjs";
import { WorkBuddyCredentialError } from "./credentials.mjs";

const DEFAULT_ENDPOINT = "https://www.workbuddy.cn";
const API_PREFIX = "/miora/v1";
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const CAPABILITY_TTL_MS = 60_000;

/** Vendor retry guidance per Miora error code (from describeMioraError in the CLI bundle). */
export const ERROR_HINTS = {
  INVALID_ARGUMENT: "Fix the parameter and call again.",
  MODEL_NOT_AVAILABLE: "Pick one of the available models.",
  CONTENT_REJECTED: "The request was rejected by content review. Do not retry with the same content.",
  QUOTA_EXCEEDED: "Credits are insufficient; do not retry.",
  RATE_LIMITED: "Rate limited; retry later at most once.",
  CONCURRENCY_LIMITED: "Too many concurrent tasks; retry later at most once.",
  UPSTREAM_BUSY: "Upstream is busy; retry later at most once.",
};

export class WorkBuddyMediaClient {
  constructor({ credentials, endpoint, fetchImpl = fetch, log = () => {} }) {
    this.credentials = credentials;
    this.endpoint = (endpoint ?? process.env.WORKBUDDY_ENDPOINT ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.#caps = null;
  }

  #caps;

  #mapError(e) {
    if (e instanceof MediaError || e instanceof WorkBuddyCredentialError) return e;
    return new MediaError("NETWORK_ERROR", `cannot reach ${this.endpoint}: ${e.message}`, { provider: "workbuddy", retryable: true, cause: e });
  }

  async #authHeaders() {
    const session = await this.credentials.readSession().catch((e) => {
      throw new MediaError(e.code ?? "WB_CREDENTIALS", e.message, { provider: "workbuddy", hint: e.hint ?? "Sign in to the WorkBuddy desktop app, then retry." });
    });
    const expiresIn = Number(session.expiresAt) - Date.now();
    if (Number.isFinite(expiresIn) && expiresIn <= 0) {
      throw new MediaError("WB_TOKEN_EXPIRED", "The WorkBuddy login token stored on this machine has expired.", {
        provider: "workbuddy",
        hint: "Open the WorkBuddy desktop app (it refreshes the token automatically), then retry. Nothing was generated and no credits were used.",
      });
    }
    return { Authorization: `Bearer ${session.accessToken}` };
  }

  #envelopeError(json, fallback, { taskId } = {}) {
    const code = json.error_code || "INTERNAL";
    return new MediaError(code, json.msg || json.message || fallback, {
      provider: "workbuddy",
      retryable: Boolean(json.retryable),
      retryAfterSeconds: json.retry_after_seconds,
      requestId: json.requestId ?? json.request_id,
      taskId,
      hint: ERROR_HINTS[code] ?? (json.retryable ? "This error is retryable: retry at most once." : "Nothing was generated and no credits were used."),
    });
  }

  async call(method, apiPath, { body, headers = {}, signal } = {}) {
    const url = `${this.endpoint}${API_PREFIX}${apiPath}`;
    let res;
    try {
      res = await this.fetchImpl(url, {
        method,
        signal,
        headers: { "Content-Type": "application/json", ...(await this.#authHeaders()), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw this.#mapError(e);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 401 || res.status === 403) {
      throw new MediaError("UNAUTHENTICATED", `WorkBuddy rejected the login token (HTTP ${res.status}).`, {
        provider: "workbuddy",
        hint: "Open the WorkBuddy desktop app and make sure you are signed in, then retry.",
      });
    }
    if (!res.ok) {
      if (json && typeof json.code !== "undefined" && json.code !== 0) throw this.#envelopeError(json, `HTTP ${res.status}`);
      throw new MediaError(res.status >= 500 ? "UPSTREAM_ERROR" : "INTERNAL", `miora-media ${method} ${apiPath} failed (HTTP ${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`, {
        provider: "workbuddy",
        retryable: res.status >= 500 || res.status === 429,
        hint: "Nothing was generated and no credits were used.",
      });
    }
    if (!json || typeof json.code === "undefined") {
      throw new MediaError("BAD_RESPONSE", `miora-media ${method} ${apiPath} returned an unexpected response`, { provider: "workbuddy" });
    }
    if (json.code !== 0) throw this.#envelopeError(json, "miora-media request failed");
    return json.data;
  }

  async capabilities({ force = false, signal } = {}) {
    if (!force && this.#caps && Date.now() - this.#caps.at < CAPABILITY_TTL_MS) return this.#caps.value;
    const value = this.call("GET", "/capabilities", { signal }).then((d) => {
      if (Array.isArray(d)) return d;
      if (Array.isArray(d?.capabilities)) return d.capabilities;
      throw new MediaError("BAD_RESPONSE", "capabilities response has no `capabilities` list", { provider: "workbuddy" });
    });
    this.#caps = { at: Date.now(), value };
    value.catch(() => {
      if (this.#caps?.value === value) this.#caps = null;
    });
    return value;
  }

  async capability(key, { signal } = {}) {
    const cap = (await this.capabilities({ signal })).find((c) => c.key === key);
    if (!cap?.models?.length) {
      throw new MediaError("CAPABILITY_UNAVAILABLE", `No ${key} models are open for this WorkBuddy account right now.`, {
        provider: "workbuddy",
        hint: "Nothing was generated and no credits were used. Do not retry with the same request.",
      });
    }
    return cap;
  }

  /** Register a buffer and return its `file_key` reference object. */
  async upload(buffer, mimeType, { signal } = {}) {
    const registration = await this.call("POST", "/uploads", {
      signal,
      body: { mime_type: mimeType, bytes: buffer.length, sha256: sha256(buffer) },
    });
    if (!registration?.file_key) throw new MediaError("BAD_RESPONSE", "upload registration returned no file_key", { provider: "workbuddy" });
    if (!registration.reused) {
      const target = registration.upload;
      if (!target?.url) throw new MediaError("BAD_RESPONSE", "upload registration returned no upload URL", { provider: "workbuddy" });
      let res;
      try {
        res = await this.fetchImpl(target.url, {
          method: target.method || "PUT",
          headers: { ...(target.headers ?? {}) },
          body: new Uint8Array(buffer),
          signal,
        });
      } catch (e) {
        throw this.#mapError(e);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new MediaError("UPLOAD_FAILED", `uploading the reference file failed (HTTP ${res.status})`, { provider: "workbuddy", retryable: true });
      }
    }
    return { file_key: registration.file_key };
  }

  async submit(capability, model, params, { signal } = {}) {
    return this.call("POST", "/tasks", {
      signal,
      headers: { "Idempotency-Key": randomIdempotencyKey(capability) },
      body: { capability, ...(model ? { model } : {}), params },
    });
  }

  async getTasks(taskIds, { signal } = {}) {
    const data = await this.call("POST", "/tasks/batch-get", { signal, body: { task_ids: taskIds } });
    const list = Array.isArray(data) ? data : data?.tasks;
    if (!Array.isArray(list)) throw new MediaError("BAD_RESPONSE", "task query returned no task list", { provider: "workbuddy" });
    return list;
  }

  async getTask(taskId, { signal } = {}) {
    return (await this.getTasks([taskId], { signal }))[0] ?? null;
  }

  async cancel(taskId, { signal } = {}) {
    return this.call("POST", `/tasks/${encodeURIComponent(taskId)}/cancel`, { signal, body: {} });
  }

  /** Poll until a terminal status; mirrors the CLI's back-off (0.5s..10s, server hint first). */
  async waitForTask(task, { signal, timeoutMs = 600_000, onProgress } = {}) {
    const deadline = Date.now() + timeoutMs;
    let current = task;
    while (!TERMINAL.has(current.status)) {
      const hint = Number(current.next_poll_after_ms);
      const delay = Math.min(10_000, Math.max(500, Number.isFinite(hint) && hint > 0 ? hint : 2000));
      if (Date.now() + delay > deadline) {
        throw new MediaError("UPSTREAM_TIMEOUT", `task ${current.task_id} did not finish within ${Math.round(timeoutMs / 1000)}s (last status ${current.status})`, {
          provider: "workbuddy",
          taskId: current.task_id,
          hint: "The task keeps running server-side. Poll it with wb_task_status; do not submit it again.",
        });
      }
      await sleep(delay, signal);
      current = (await this.getTasks([current.task_id], { signal }))[0] ?? current;
      onProgress?.(current);
    }
    return current;
  }

  /** Artifact URLs are pre-signed; plain fetch, size-capped. */
  async download(url, { maxBytes = 512 * 1024 * 1024, signal } = {}) {
    let res;
    try {
      res = await this.fetchImpl(url, { signal, redirect: "follow" });
    } catch (e) {
      throw this.#mapError(e);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new MediaError("DOWNLOAD_FAILED", `artifact download failed (HTTP ${res.status})`, { provider: "workbuddy" });
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new MediaError("ARTIFACT_TOO_LARGE", `artifact exceeds the ${maxBytes}-byte limit`, { provider: "workbuddy" });
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new MediaError("ARTIFACT_TOO_LARGE", `artifact exceeds the ${maxBytes}-byte limit`, { provider: "workbuddy" });
    return { buffer, contentType: res.headers.get("content-type")?.split(";")[0] || null };
  }
}

export const WB_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
export const WB_VIDEO_INPUT_MIME = new Set(["video/mp4", "video/quicktime"]);
export const WB_AUDIO_INPUT_MIME = new Set(["audio/mpeg", "audio/wav"]);
