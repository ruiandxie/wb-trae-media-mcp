// Find direct `call rel32` sites in a PE whose target falls inside a VA range.
// usage: node pe-callers.mjs <pe-file> <targetVa> [targetEndVa]
import fs from "node:fs";

const [, , file, fromText, toText] = process.argv;
const from = BigInt(fromText);
const to = BigInt(toText ?? fromText);
const buf = fs.readFileSync(file);
const pe = buf.readUInt32LE(0x3c);
const numSections = buf.readUInt16LE(pe + 6);
const optSize = buf.readUInt16LE(pe + 20);
const opt = pe + 24;
const imageBase = buf.readUInt16LE(opt) === 0x20b ? buf.readBigUInt64LE(opt + 24) : BigInt(buf.readUInt32LE(opt + 28));
const secTable = opt + optSize;
const sections = [];
for (let i = 0; i < numSections; i++) {
  const s = secTable + i * 40;
  sections.push({ name: buf.toString("latin1", s, s + 8).replace(/\0+$/, ""), vsize: buf.readUInt32LE(s + 8), rva: buf.readUInt32LE(s + 12), rawSize: buf.readUInt32LE(s + 16), raw: buf.readUInt32LE(s + 20) });
}
const hex = (v) => "0x" + v.toString(16);
for (const s of sections) {
  if (s.name !== ".text" || s.rawSize === 0) continue;
  const end = s.raw + Math.min(s.rawSize, s.vsize || s.rawSize);
  for (let i = s.raw; i + 5 <= end; i++) {
    if (buf[i] !== 0xe8) continue;
    const nextRva = s.rva + (i + 5 - s.raw);
    const target = imageBase + BigInt(nextRva + buf.readInt32LE(i + 1));
    if (target >= from && target <= to) console.log(`call ${hex(target)} <- ${hex(imageBase + BigInt(s.rva + (i - s.raw)))}`);
  }
}
