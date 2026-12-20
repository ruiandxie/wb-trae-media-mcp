// Read bytes at given virtual addresses of a PE file and print them as text.
// usage: node pe-read.mjs <pe-file> <va:len> [<va:len> ...]
import fs from "node:fs";

const [, , file, ...specs] = process.argv;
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
  sections.push({ vsize: buf.readUInt32LE(s + 8), rva: buf.readUInt32LE(s + 12), rawSize: buf.readUInt32LE(s + 16), raw: buf.readUInt32LE(s + 20) });
}
const vaToOff = (va) => {
  const rva = Number(va - imageBase);
  for (const s of sections) if (rva >= s.rva && rva < s.rva + s.rawSize) return s.raw + (rva - s.rva);
  return null;
};
for (const spec of specs) {
  const [vaText, lenText] = spec.split(":");
  const va = BigInt(vaText);
  const len = Number(lenText);
  const off = vaToOff(va);
  if (off === null) {
    console.log(`${vaText}:${len} -> <unmapped>`);
    continue;
  }
  const bytes = buf.subarray(off, off + len);
  const printable = [...bytes].filter((b) => b >= 0x20 && b < 0x7f).length / Math.max(1, len);
  console.log(`${vaText}:${len} -> ${printable > 0.9 ? JSON.stringify(bytes.toString("latin1")) : bytes.toString("hex")}`);
}
