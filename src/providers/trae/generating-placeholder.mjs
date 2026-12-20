// Trae's gateway answers the legacy image GET right away: while the model is still running it returns a
// stock picture ("The image is generating... Please refresh page to preview.") and only serves the
// finished picture on later requests (about a minute afterwards in testing). A caller that takes the
// first response at face value hands that stock picture around as the result.
//
// The stock picture is a static 1832x1832 JPEG (JFIF + ICC, quality 100) served by the gateway itself.
// Finished pictures are objects on ByteDance's CDN: they match the requested image_size and carry
// ETag / Last-Modified.
import crypto from "node:crypto";

export const PLACEHOLDER_SHA256 = "e330cd023298a812503e10a067a3f88e1cbc094f37f6fd2a88fdb6799495b37e";
const PLACEHOLDER_WIDTH = 1832;
const PLACEHOLDER_HEIGHT = 1832;

/** Pixel size from a JPEG's frame segment; nothing is decoded. Null for anything that is not a JPEG. */
export function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const marker = bytes[pos + 1];
    if (marker === 0xff) {
      pos += 1; // fill byte before a marker
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2; // standalone markers carry no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / scan before any frame
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (pos + 9 > bytes.length) return null;
      const height = bytes.readUInt16BE(pos + 5);
      const width = bytes.readUInt16BE(pos + 7);
      return width && height ? { width, height } : null;
    }
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2) return null;
    pos += 2 + length;
  }
  return null;
}

/**
 * What a response of the legacy image GET is.
 *   "placeholder"  the known "still generating" picture: exact bytes, or the same 1832x1832 frame
 *   "pending"      not that picture, but not a stored object either (no ETag / Last-Modified), i.e.
 *                  something the gateway is serving itself, which finished pictures never are
 *   "ready"        a stored object
 */
export function classifyTraeImage(buffer, headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const dims = jpegDimensions(buffer);
  const known = crypto.createHash("sha256").update(buffer).digest("hex") === PLACEHOLDER_SHA256;
  const placeholderFrame = dims?.width === PLACEHOLDER_WIDTH && dims?.height === PLACEHOLDER_HEIGHT;
  const stored = Boolean(h.etag || h["last-modified"]);
  const status = known || placeholderFrame ? "placeholder" : stored ? "ready" : "pending";
  return { status, known, placeholderFrame, stored, width: dims?.width ?? null, height: dims?.height ?? null };
}
