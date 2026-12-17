// The 256 MiB body, generated on the host that serves it so the file never has
// to move. Bytes are a xorshift stream from a fixed seed, so the same file comes
// out of every run and a recorded digest stays comparable.
//
// Usage: node harness/make-file.mjs --out=/tmp/demo-transfer/file.bin [--bytes=268435456]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function arg(name, fallback) {
  const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (at < 0) return fallback;
  const flag = process.argv[at];
  return flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : process.argv[at + 1];
}

const out = arg("out", "/tmp/demo-transfer/file.bin");
const bytes = Number(arg("bytes", 268435456));

if (fs.existsSync(out) && fs.statSync(out).size === bytes) {
  console.log(`${out} already holds ${bytes} bytes`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(out), { recursive: true });
const fd = fs.openSync(out, "w");
const hash = crypto.createHash("sha256");
const CHUNK = 1 << 20;
const buf = Buffer.alloc(CHUNK);
let state = 0x2545f491;

for (let written = 0; written < bytes; ) {
  const take = Math.min(CHUNK, bytes - written);
  for (let i = 0; i < take; i++) {
    // xorshift32, so the body is not compressible and not a repeated pattern.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = state & 0xff;
  }
  const piece = buf.subarray(0, take);
  fs.writeSync(fd, piece);
  hash.update(piece);
  written += take;
}
fs.closeSync(fd);
console.log(`${out} ${bytes} bytes sha256 ${hash.digest("hex")}`);
