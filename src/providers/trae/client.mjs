// Trae CN media API client (protocol recovered from resources/app/out/main.js and the Rust
// agent harness.dll; see docs/).
//
//   base:    https://trae-api-cn.mchost.guru   (product.json bootConfig.agent.trae.normal)
//   auth:    Authorization: Cloud-IDE-JWT <token>   x-ide-token: <token>   x-user-region: CN
//   POST /api/ide/v1/tool_text_to_image          JSON  { prompt, image_size?, image_urls?, ... }
//   POST /api/ide/v1/tool_text_to_video_stream   SSE   { prompt, image_urls?, video_urls?, resolution?, ratio?, duration?, ... }
//   GET  /api/ide/v1/text_to_image?prompt=&image_size=   (+ x-ide-sign = md5(lower(prompt)+image_size+SALT))
//          answers 200 image/jpeg at once: the stock "image is generating" picture while the model runs,
//          the finished picture on later requests (see generating-placeholder.mjs)
//   envelope: { code, message, data }  (code 0 = ok; e.g. 4001 "prompt is empty")
import crypto from "node:crypto";
import { MediaError } from "../../errors.mjs";
import { findMediaUrl } from "../../util.mjs";
import { TraeCredentialError } from "./credentials.mjs";

export const IMAGE_PATH = "/api/ide/v1/tool_text_to_image";
export const VIDEO_STREAM_PATH = "/api/ide/v1/tool_text_to_video_stream";
export const IMAGE_GET_PATH = "/api/ide/v1/text_to_image";
export const TRAE_RESOLUTIONS = ["480p", "720p", "1080p", "4k"];
export const TRAE_RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"];
const SIGN_SALT = "D39&a9..f0+c2-b5e.@";

export function traeImageSign(prompt, imageSize) {
  return crypto.createHash("md5").update(`${String(prompt ?? "").toLocaleLowerCase()}${imageSize ?? ""}${SIGN_SALT}`).digest("hex");
}

/** Parse a server-sent-events stream into {event, data, json} records. */
export async function readSse(res, { onEvent } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  let pending = { event: "", data: [] };
  const flush = () => {
    if (pending.data.length) {
      const data = pending.data.join("\n");
      let json = null;
      try {
        json = JSON.parse(data);
      } catch {
        json = null;
      }
      const ev = { event: pending.event, data, json };
      events.push(ev);
      onEvent?.(ev);
    }
    pending = { event: "", data: [] };
  };
  const line = (l) => {
    if (l === "") return flush();
    if (l.startsWith(":")) return; // comment / keep-alive
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    const value = i < 0 ? "" : l.slice(i + 1).replace(/^ /, "");
    if (field === "event") pending.event = value;
    else if (field === "data") pending.data.push(value);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      line(buffer.slice(0, idx).replace(/\r$/, ""));
      buffer = buffer.slice(idx + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) line(buffer.replace(/\r$/, ""));
  flush();
  return events;
}

export class TraeMediaClient {
  constructor({ credentials, fetchImpl = fetch, log = () => {} }) {
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
    this.log = log;
  }

  async #token() {
    const session = await this.credentials.readSession().catch((e) => {
      throw new MediaError(e.code ?? "TRAE_CREDENTIALS", e.message, { provider: "trae", hint: e.hint });
    });
    const expiresIn = Date.parse(session.expiresAt) - Date.now();
    if (Number.isFinite(expiresIn) && expiresIn <= 0) {
      throw new MediaError("TRAE_TOKEN_EXPIRED", "The Trae CN login token stored on this machine has expired.", {
        provider: "trae",
        hint: "Open Trae CN (it refreshes the token automatically), then retry. Nothing was generated and no credits were used.",
      });
    }
    return session;
  }

  async #headers(extra = {}) {
    const session = await this.#token();
    const { appId, appVersion, versionCode } = this.credentials.product ?? {};
    return {
      Authorization: `Cloud-IDE-JWT ${session.token}`,
      "x-ide-token": session.token,
      "x-user-region": session.region || "CN",
      "User-Agent": "Trae-CN",
      ...(appId ? { "x-app-id": appId } : {}),
      ...(appVersion ? { "x-app-version": appVersion, "x-ide-version": appVersion } : {}),
      ...(versionCode ? { "x-ide-version-code": versionCode } : {}),
      ...extra,
    };
  }

  get origin() {
    return this.credentials.origin;
  }

  /**
   * Usage meter (remaining credits etc.), the reading the IDE's usage panel shows. Free to call.
   * Returns the raw entitlement response; see usage.mjs for the summary.
   */
  async readUsage({ signal } = {}) {
    const ugApi = this.credentials.product?.ugApi;
    if (!ugApi) {
      throw new MediaError("TRAE_USAGE_UNAVAILABLE", "This Trae install does not expose the usage API host (bootConfig.ug.trae.normal).", { provider: "trae" });
    }
    const session = await this.#token();
    const res = await this.fetchImpl(`${ugApi}/trae/api/v2/pay/ide_user_ent_usage`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", Authorization: `Cloud-IDE-JWT ${session.token}`, "x-user-region": session.region || "CN" },
      body: JSON.stringify({ require_usage: true, req_source: 1 }),
    }).catch((e) => {
      throw this.#mapError(e);
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok || !json || (json.code !== undefined && json.code !== 0)) {
      throw this.#envelopeError(json, `usage endpoint failed (HTTP ${res.status})`);
    }
    return json;
  }

  #mapError(e) {
    if (e instanceof MediaError || e instanceof TraeCredentialError) return e;
    return new MediaError("NETWORK_ERROR", `cannot reach ${this.origin}: ${e.message}`, { provider: "trae", retryable: true, cause: e });
  }

  #envelopeError(json, fallback) {
    const code = json?.code ?? json?.status_code ?? "ERROR";
    const message = json?.message ?? json?.msg ?? json?.error?.message ?? fallback;
    const inner = /code=(\d+)/.exec(message)?.[1];
    const rateLimited = inner === "4011" || /rate limit/i.test(message);
    const appConfig = /get app config/i.test(message);
    return new MediaError(`TRAE_${code}`, message, {
      provider: "trae",
      retryable: rateLimited,
      retryAfterSeconds: rateLimited ? 60 : undefined,
      requestId: json?.request_id ?? json?.logid,
      hint: appConfig
        ? "The backend could not identify the calling app; the Trae install's product.json must expose bootConfig.agent.appId."
        : rateLimited
          ? "Rate limited by Trae's model gateway; wait a minute before retrying once."
          : "Nothing was generated and no credits were used.",
    });
  }

  /** Non-stream image endpoint. Returns the raw envelope so callers can fall back to other forms. */
  async generateImage({ prompt, image_size, image_urls, signal }) {
    const res = await this.fetchImpl(`${this.origin}${IMAGE_PATH}`, {
      method: "POST",
      signal,
      headers: await this.#headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ prompt, ...(image_size ? { image_size } : {}), ...(image_urls?.length ? { image_urls } : {}) }),
    }).catch((e) => {
      throw this.#mapError(e);
    });
    const contentType = res.headers.get("content-type") || "";
    if (contentType.startsWith("image/")) {
      return { kind: "bytes", buffer: Buffer.from(await res.arrayBuffer()), mimeType: contentType.split(";")[0], headers: Object.fromEntries(res.headers) };
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (res.status === 401 || res.status === 403) {
      throw new MediaError("UNAUTHENTICATED", `Trae rejected the login token (HTTP ${res.status}).`, { provider: "trae", hint: "Open Trae CN and make sure you are signed in." });
    }
    if (!json) throw new MediaError("BAD_RESPONSE", `unexpected response (HTTP ${res.status}): ${text.slice(0, 200)}`, { provider: "trae" });
    const code = Number(json.code ?? 0);
    if (!(code === 0 || code === 200)) throw this.#envelopeError(json, `HTTP ${res.status}`);
    return { kind: "json", json };
  }

  /** Streaming video endpoint; yields every parsed SSE event, returns the final payload. */
  async streamVideo(body, { signal, onEvent } = {}) {
    const res = await this.fetchImpl(`${this.origin}${VIDEO_STREAM_PATH}`, {
      method: "POST",
      signal,
      headers: await this.#headers({ "Content-Type": "application/json", Accept: "text/event-stream" }),
      body: JSON.stringify(body),
    }).catch((e) => {
      throw this.#mapError(e);
    });
    if (res.status === 401 || res.status === 403) {
      throw new MediaError("UNAUTHENTICATED", `Trae rejected the login token (HTTP ${res.status}).`, { provider: "trae", hint: "Open Trae CN and make sure you are signed in." });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      if (json) throw this.#envelopeError(json, `HTTP ${res.status}`);
      throw new MediaError("UPSTREAM_ERROR", `video endpoint failed (HTTP ${res.status}): ${text.slice(0, 200)}`, { provider: "trae" });
    }
    const events = await readSse(res, { onEvent }).catch((e) => this.#mapError(e));
    return events;
  }

  /**
   * Legacy GET form used by the IDE renderer for inline images. While the model is running this answers
   * with the "still generating" stock picture (see generating-placeholder.mjs), so callers classify the
   * bytes instead of trusting the 200. The response headers travel along for that.
   */
  async getImage({ prompt, image_size, signal }) {
    const size = image_size || "1024x1024";
    // _t is not part of the signature (prompt + image_size only); it only stops an intermediary cache
    // from replaying the stock picture the gateway answers with while the model is running.
    const query = new URLSearchParams({ prompt, image_size: size, _t: String(Date.now()) });
    const url = `${this.origin}${IMAGE_GET_PATH}?${query}`;
    const res = await this.fetchImpl(url, { signal, cache: "no-store", headers: await this.#headers({ "x-ide-sign": traeImageSign(prompt, size) }) }).catch((e) => {
      throw this.#mapError(e);
    });
    const contentType = res.headers.get("content-type") || "";
    if (res.ok && contentType.startsWith("image/")) {
      return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: contentType.split(";")[0], headers: Object.fromEntries(res.headers) };
    }
    const text = await res.text().catch(() => "");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (json && Number(json.code ?? 0) !== 0) throw this.#envelopeError(json, `HTTP ${res.status}`);
    throw new MediaError("BAD_RESPONSE", `legacy image endpoint returned HTTP ${res.status} (${contentType || "no content-type"})`, { provider: "trae" });
  }

  async download(url, { maxBytes = 512 * 1024 * 1024, signal } = {}) {
    const res = await this.fetchImpl(url, { signal, redirect: "follow" }).catch((e) => {
      throw this.#mapError(e);
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new MediaError("DOWNLOAD_FAILED", `artifact download failed (HTTP ${res.status})`, { provider: "trae" });
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new MediaError("ARTIFACT_TOO_LARGE", `artifact exceeds the ${maxBytes}-byte limit`, { provider: "trae" });
    return { buffer, contentType: res.headers.get("content-type")?.split(";")[0] || null };
  }
}

/** Pull a media URL out of an envelope or an SSE event payload. */
export function mediaUrlFromPayload(payload, kind) {
  if (typeof payload === "string" && /^https?:\/\//i.test(payload)) return payload;
  const hit = findMediaUrl(payload, kind);
  return hit?.url ?? null;
}
