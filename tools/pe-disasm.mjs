// Annotated disassembly of a VA range in a PE file: objdump output where every RIP-relative
// memory reference is annotated with the ASCII string it points to (when it is one).
// usage: node pe-disasm.mjs <pe-file> <fromVa> <toVa> [--min-len 2] [--all]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const minIdx = argv.indexOf("--min-len");
let minLen = 2;
if (minIdx >= 0) {
  minLen = Number(argv[minIdx + 1]) || 2;
  argv.splice(minIdx, 2);
}
const showAll = argv.includes("--all");
const [file, fromText, toText] = argv.filter((a) => a !== "--all");
if (!file || !fromText || !toText) {
  console.error("usage: node pe-disasm.mjs <pe-file> <fromVa> <toVa> [--min-len N] [--all]");
  process.exit(2);
}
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
const vaToOff = (va) => {
  const rva = Number(va - imageBase);
  for (const s of sections) if (rva >= s.rva && rva < s.rva + s.rawSize) return s.raw + (rva - s.rva);
  return null;
};
const stringAt = (va) => {
  const off = vaToOff(va);
  if (off === null) return null;
  let end = off;
  while (end < buf.length && end - off < 120 && buf[end] >= 0x20 && buf[end] < 0x7f) end++;
  if (end - off < minLen) return null;
  return buf.toString("latin1", off, end);
};

const objdump = process.env.OBJDUMP || "objdump";
const out = execFileSync(objdump, ["-d", "-M", "intel", `--start-address=0x${BigInt(fromText).toString(16)}`, `--stop-address=0x${BigInt(toText).toString(16)}`, path.resolve(file)], {
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
});
if (process.env.PE_DISASM_DEBUG) console.error(`[debug] objdump chars=${out.length} lines=${out.split("\n").length}`);
const lineRe = /^\s*([0-9a-f]+):\s+((?:[0-9a-f]{2} )+)\s*\t(.*)$/;
for (const raw of out.split("\n")) {
  const line = raw.replace(/\r$/, ""); // CRLF line endings: "." never matches \r
  const m = lineRe.exec(line);
  if (!m) continue;
  const [, addr, bytesRaw, ins] = m;
  const kept = showAll || /lea|mov\s+r8d|call|cmp|test|neg|movabs|mov\s+(byte|dword|qword) ptr \[r[a-z0-9]+\],0x7b/.test(ins);
  if (!kept) continue;
  let note = "";
  const ref = /#\s*0x([0-9a-f]+)/.exec(ins);
  if (ref) {
    const s = stringAt(BigInt("0x" + ref[1]));
    if (s) note = `   ; "${s.length > 90 ? s.slice(0, 90) + "…" : s}"`;
  }
  const imm = /\b(?:mov\s+(?:r8d|edx|ecx|esi|edi|eax|r9d),0x([0-9a-f]+)|cmp\s+\S+,0x([0-9a-f]+))/.exec(ins);
  if (imm) note += `   ; = ${Number("0x" + (imm[1] || imm[2]))}`;
  console.log(`${addr}  ${ins.split(/\s+/)[0].padEnd(8)}${ins.slice(ins.indexOf(" ") + 1).replace(/\s+#\s*0x[0-9a-f]+/, "").padEnd(44)}${note}`);
}
