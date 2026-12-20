// Small shared helpers: file naming, media sniffing, input loading, polling.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export function localTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/** File-name stem from free text: keeps letters/digits (any script), collapses the rest. */
export function fileNameStem(text, max = 30) {
  const s = [...String(text ?? "").trim()]
    .slice(0, max)
    .join("")
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  return s;
}

export function safeExt(mimeOrName, fallback) {
  const map = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
  };
  if (map[mimeOrName]) return map[mimeOrName];
  const ext = path.extname(String(mimeOrName || "")).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : fallback;
}

/** Never overwrite: name, name-2, name-3, ... */
export async function availablePath(dir, base, ext) {
  await fsp.mkdir(dir, { recursive: true });
  for (let i = 1; ; i++) {
    const p = path.join(dir, `${base}${i > 1 ? `-${i}` : ""}${ext}`);
    try {
      await fsp.access(p);
    } catch {
      return p;
    }
  }
}

/** Detect common image/video/audio types from magic bytes. */
export function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buf.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (buf.toString("latin1", 4, 8) === "ftyp") return "video/mp4"; // QuickTime also starts with ftyp
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WAVE") return "audio/wav";
  if (buf.toString("latin1", 0, 3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  return null;
}

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/**
 * Load a media input (local path | http(s) URL | data URL) into memory.
 * Rejects early on oversize inputs using the declared length when available.
 */
export async function loadMedia(input, { maxBytes = 64 * 1024 * 1024, fetchImpl = fetch, signal } = {}) {
  const s = String(input ?? "").trim();
  if (!s) throw new Error("empty media input");
  if (s.startsWith("data:")) {
    const m = s.match(/^data:([^;,]+)?(?:;[^,]*)?;base64,(.+)$/s);
    if (!m) throw new Error(`unsupported data URL: ${s.slice(0, 40)}`);
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > maxBytes) throw new Error(`input exceeds ${maxBytes} bytes`);
    return { buffer: buf, mimeType: sniffMime(buf) ?? m[1]?.toLowerCase() };
  }
  if (/^https?:\/\//i.test(s)) {
    const res = await fetchImpl(s, { signal, redirect: "follow" });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${s.slice(0, 120)}`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`input exceeds ${maxBytes} bytes (${declared} bytes declared)`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`input exceeds ${maxBytes} bytes`);
    const headerType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    return { buffer: buf, mimeType: sniffMime(buf) ?? (headerType && headerType !== "application/octet-stream" ? headerType : null) };
  }
  const stat = await fsp.stat(s).catch(() => null);
  if (!stat?.isFile()) throw new Error(`file not found: ${s}`);
  if (stat.size > maxBytes) throw new Error(`input exceeds ${maxBytes} bytes`);
  const buf = await fsp.readFile(s);
  return { buffer: buf, mimeType: sniffMime(buf) ?? MIME_BY_EXT[path.extname(s).toLowerCase()] ?? null };
}

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function randomIdempotencyKey(prefix) {
  return `${prefix}-${crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex").slice(0, 40)}`.slice(0, 64);
}

export function defaultOutputDir(env = process.env) {
  return env.MEDIA_MCP_OUTPUT_DIR?.trim() || path.join(process.cwd(), "generated-media");
}

/** Pick the media URL out of an arbitrary JSON payload. */
export function findMediaUrl(node, kind, acc = { best: [], rest: [] }) {
  const kindRe = kind === "video" ? /\.(mp4|mov|webm|m4v)([?#]|$)/i : kind === "image" ? /\.(png|jpe?g|webp|gif|bmp)([?#]|$)/i : null;
  const walk = (v, key) => {
    if (typeof v === "string") {
      if (/^https?:\/\/\S+$/i.test(v)) {
        const keyHit = key && /uri|url|link|path|video|image|tos|result/i.test(key);
        if ((kindRe && kindRe.test(v)) || keyHit) acc.best.push({ url: v, key });
        else acc.rest.push({ url: v, key });
      }
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(node, null);
  const scored = [...acc.best, ...acc.rest].map((c, i) => {
    let score = acc.best.length - Math.max(0, acc.best.indexOf(c));
    if (kindRe && kindRe.test(c.url)) score += 100;
    return { ...c, score, i };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored[0] ?? null;
}
