// The same handoff, without a browser: the page's own host module driven from
// Node. It exists because a browser tab can be throttled, and a throttle must not
// be able to look like a wire defect — this script says whether the relay kept
// the stream, with timings that are the process's own.
//
//   node test/wire.mjs --relay=ws://127.0.0.1:8086 --wasm=http://127.0.0.1:8087/wtp.wasm \
//        --origin=127.0.0.1 --port=8087 --path=/file --pause-at=1048576

import { RelaySession } from "../page/host/wtp.js";

function arg(name, fallback) {
  const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (at < 0) return fallback;
  const flag = process.argv[at];
  return flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : process.argv[at + 1];
}

const relay = arg("relay", "ws://127.0.0.1:8086");
const wasm = arg("wasm", "http://127.0.0.1:8087/wtp.wasm");
const origin = arg("origin", "127.0.0.1");
const port = Number(arg("port", 8087));
const pathName = arg("path", "/file");
const pauseAt = Number(arg("pause-at", 1 << 20));
const expectSha = arg("expect-sha", null);

const t0 = Date.now();
const at = () => `${String(Date.now() - t0).padStart(6)} ms`;

function findHeaders(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i + 4;
  }
  return -1;
}

const a = { session: null, stream: 0, body: 0, total: null, head: new Uint8Array(0), headers: 0 };
const out = { ok: false, a: {}, b: {}, timings: {} };

try {
  a.session = new RelaySession(relay, wasm, { resume: true });
  a.session.onphase = (name) => console.log(`${at()} A session ${name}`);
  await a.session.ready();
  a.stream = a.session.open(origin, port);
  console.log(`${at()} A stream ${a.stream}`);
  await a.session.write(
    a.stream,
    new TextEncoder().encode(`GET ${pathName} HTTP/1.1\r\nHost: ${origin}\r\nConnection: close\r\n\r\n`),
  );

  while (a.body < pauseAt) {
    const bytes = await a.session.read(a.stream, 65_536);
    if (bytes.length === 0) throw new Error("the body ended before the pause");
    if (a.headers === 0) {
      a.head = new Uint8Array([...a.head, ...bytes]);
      const end = findHeaders(a.head);
      if (end < 0) continue;
      a.headers = end;
      const length = /content-length:\s*(\d+)/i.exec(new TextDecoder().decode(a.head.subarray(0, end)));
      a.total = length ? Number(length[1]) : null;
      const rest = a.head.subarray(end);
      a.body += rest.length;
      a.head = new Uint8Array(0);
    } else {
      a.body += bytes.length;
    }
  }

  const offsets = a.session.streamOffsets(a.stream);
  const token = a.session.sessionToken();
  out.a = { body: a.body, total: a.total, headers: a.headers, stream: a.stream, offsets, token: token.length };
  console.log(`${at()} A paused at ${a.body} of ${a.total}, core ${JSON.stringify(offsets)}, token ${token.length} bytes`);

  a.session.transport.close();
  const closedAt = Date.now();
  console.log(`${at()} A carrier closed`);

  const b = new RelaySession(relay, wasm, {
    resume: true,
    primaryResume: true,
    sessionToken: token,
    adopt: [{ stream: a.stream, recv: offsets.recv, sent: offsets.sent, flags: 0 }],
  });
  b.onphase = (name) => console.log(`${at()} B session ${name}`);
  b.onresumed = (carrier, resumed) => console.log(`${at()} B RESUMED ${JSON.stringify(resumed)}`);
  console.log(`${at()} B options: sessionToken ${b.options.sessionToken?.length} bytes, flags ${b.options.resume}/${b.options.primaryResume}`);
  try {
    await b.ready();
  } catch (err) {
    console.error(`${at()} B handshake failed: ${err.message}`);
    console.error("B wire:", JSON.stringify(b.wire.slice(0, 12)));
    console.error("B phase:", b.phase, "error:", b.error?.message);
    throw err;
  }
  for (let i = 0; i < 200 && b.awaitingResumed(0); i++) await new Promise((r) => setTimeout(r, 10));
  out.timings.handoffMs = Date.now() - closedAt;
  console.log(`${at()} B attached, awaitingResumed=${b.awaitingResumed(0)} (handoff ${out.timings.handoffMs} ms)`);
  if (!b.resumed.get(0)?.streams?.some((s) => s.stream === a.stream)) {
    throw new Error(`the relay did not resume stream ${a.stream}: ${JSON.stringify(b.resumed.get(0))}`);
  }

  let body = 0;
  for (;;) {
    const bytes = await b.read(a.stream, 65_536);
    if (bytes.length === 0) break;
    body += bytes.length;
    if (a.body + body > a.total) throw new Error(`${a.body + body} bytes for a ${a.total}-byte file`);
  }
  out.b = { read: body, file: a.body + body, total: a.total };
  console.log(`${at()} B read ${body} more, file ends at ${a.body + body} of ${a.total}`);
  if (a.body + body !== a.total) throw new Error(`the file ended at ${a.body + body}, not ${a.total}`);
  if (expectSha) console.log(`sha256 of the file is checked separately: ${expectSha}`);
  out.ok = true;
} catch (err) {
  out.error = err.message;
  console.error(`${at()} failed: ${err.message}`);
} finally {
  try {
    a.session?.transport?.close();
  } catch {}
}

console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
