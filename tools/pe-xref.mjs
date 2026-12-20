// Cross-reference scanner for PE files: finds code sites that reference given string literals
// through RIP-relative addressing (lea/mov r64, [rip+disp32]) and prints the VAs.
// With --ptr, it first resolves one extra hop: data slots (8-byte little-endian pointers) that
// hold the literal's address — Rust commonly keeps `&str` as {ptr,len} pairs in static tables.
// usage: node pe-xref.mjs <pe-file> <literal> [<literal> ...] [--ptr] [--objdump <bytes-before>]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const odIdx = args.indexOf("--objdump");
let odWindow = 0;
if (odIdx >= 0) {
  odWindow = Number(args[odIdx + 1]) || 0;
  args.splice(odIdx, 2);
}
const wantPtr = args.includes("--ptr");
const [file, ...literals] = args.filter((a) => a !== "--ptr");
if (!file || literals.length === 0) {
  console.error("usage: node pe-xref.mjs <pe-file> <literal> [...] [--ptr] [--objdump <bytes-before>]");
  process.exit(2);
}
const buf = fs.readFileSync(file);

// ---- PE headers ----
const pe = buf.readUInt32LE(0x3c);
if (buf.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("not a PE file");
const numSections = buf.readUInt16LE(pe + 6);
const optSize = buf.readUInt16LE(pe + 20);
const opt = pe + 24;
const imageBase = buf.readUInt16LE(opt) === 0x20b ? buf.readBigUInt64LE(opt + 24) : BigInt(buf.readUInt32LE(opt + 28));
const secTable = opt + optSize;
const sections = [];
for (let i = 0; i < numSections; i++) {
  const s = secTable + i * 40;
  sections.push({
    name: buf.toString("latin1", s, s + 8).replace(/\0+$/, ""),
    vsize: buf.readUInt32LE(s + 8),
    rva: buf.readUInt32LE(s + 12),
    rawSize: buf.readUInt32LE(s + 16),
    raw: buf.readUInt32LE(s + 20),
  });
}
const offToRva = (off) => {
  for (const s of sections) if (off >= s.raw && off < s.raw + s.rawSize) return s.rva + (off - s.raw);
  return null;
};
const hex = (v) => "0x" + v.toString(16);
console.log("imageBase", hex(imageBase), "| sections:", sections.map((s) => `${s.name}@${hex(s.rva)}+${hex(s.vsize)}`).join(" "));

// ---- targets: literal addresses, optionally plus pointer slots holding them ----
const labels = new Map(); // VA (string) -> label
for (const lit of literals) {
  const n = Buffer.from(lit, "latin1");
  let idx = -1;
  while ((idx = buf.indexOf(n, idx + 1)) !== -1) {
    const rva = offToRva(idx);
    if (rva !== null) {
      const va = imageBase + BigInt(rva);
      labels.set(String(va), `"${lit}"`);
      console.log(`literal "${lit}" file=${hex(idx)} va=${hex(va)}`);
    }
  }
}
if (wantPtr) {
  const slots = [];
  for (const [vaText, label] of labels) {
    const needle = Buffer.alloc(8);
    needle.writeBigUInt64LE(BigInt(vaText));
    let idx = -1;
    while ((idx = buf.indexOf(needle, idx + 1)) !== -1) {
      if (idx % 8 !== 0) continue; // aligned pointer slots only
      const rva = offToRva(idx);
      if (rva !== null) slots.push({ slot: imageBase + BigInt(rva), label });
    }
  }
  for (const s of slots) {
    labels.set(String(s.slot), `&${s.label}`);
    console.log(`ptr-slot ${s.label} @ va=${hex(s.slot)}`);
  }
}

// ---- scan all sections for RIP-relative references to any target ----
const hits = [];
for (const s of sections) {
  if (s.rawSize === 0) continue;
  const start = s.raw;
  const end = s.raw + Math.min(s.rawSize, s.vsize || s.rawSize);
  for (let i = start; i + 7 <= end; i++) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    // REX.W (48|4C|4D) + 8D (lea) or 8B (mov) : modrm mod=00 rm=101 (RIP-relative)
    if ((b0 === 0x48 || b0 === 0x4c || b0 === 0x4d) && (b1 === 0x8d || b1 === 0x8b) && (buf[i + 2] & 0xc7) === 0x05) {
      const nextRva = offToRva(i + 7);
      if (nextRva === null) continue;
      const target = imageBase + BigInt(nextRva + buf.readInt32LE(i + 3));
      const label = labels.get(String(target));
      if (label !== undefined) hits.push({ label, off: i, va: imageBase + BigInt(offToRva(i)) });
    }
  }
}
for (const h of hits) console.log(`xref  ${h.label}  <- code @ file=${hex(h.off)} va=${hex(h.va)}`);

// ---- optional disassembly window around each hit ----
if (odWindow > 0 && hits.length) {
  const objdump = process.env.OBJDUMP || "objdump";
  const seen = new Set();
  for (const h of hits) {
    const from = h.va - BigInt(odWindow);
    const to = h.va + BigInt(odWindow);
    const key = String(from);
    if (seen.has(key)) continue;
    seen.add(key);
    console.log(`\n===== disassembly ${hex(from)}..${hex(to)} (ref ${h.label}) =====`);
    try {
      console.log(execFileSync(objdump, ["-d", "-M", "intel", `--start-address=${hex(from)}`, `--stop-address=${hex(to)}`, path.resolve(file)], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }));
    } catch (e) {
      console.log("objdump failed:", String(e.message).slice(0, 200));
    }
  }
}
