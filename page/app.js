// One transfer, two devices, one offset.
//
// Device A fetches a file through the relay, stops reading at a byte the person
// chose, and hands off the only three things a second device needs: the session
// token (§8.4), the stream's id with its two offsets (§7.2), and the digest state
// so far. Device B presents that token on its own carrier, adopts the stream
// before its `RESUME` is composed, and reads to the end — the relay's retained
// stream, not a fresh request from the beginning.
//
// Nothing in this file decides what resumed: `RESUMED` does (§7.3), and the core
// refuses an offset the relay cannot have sent. This file's job is to show both
// numbers on screen and to name the failure when they disagree.

import { RelaySession } from "./host/wtp.js";
import { Sha256 } from "./sha256.js";

const $ = (id) => document.getElementById(id);

const b64 = {
  encode(bytes) {
    let text = "";
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  decode(text) {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  },
};

const text = (bytes) => new TextDecoder().decode(bytes);
const phase = (name) => {
  document.body.dataset.phase = name;
};

function show(id, value) {
  const el = $(id);
  if (el) el.textContent = value;
}

/** A read loop parked on a promise, so "pause" means "the loop is not running",
 * not "a `read` happens to be in flight". */
function parking() {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return { gate, release };
}

// ---------------------------------------------------------------- device A

const a = {
  session: null,
  stream: 0,
  total: null,
  headers: 0,
  body: 0,
  hasher: new Sha256(),
  paused: false,
  parked: null,
  stop: false,
  error: null,
};

function paintA() {
  show("a-bytes", a.body.toLocaleString("en-US"));
  show("a-total", a.total === null ? "reading headers" : a.total.toLocaleString("en-US"));
  show("a-core", a.session && a.stream ? JSON.stringify(a.session.streamOffsets(a.stream)) : "—");
}

function findHeaders(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i + 4;
  }
  return -1;
}

async function startA() {
  const relay = $("relay").value.trim();
  const origin = $("origin").value.trim();
  const port = Number($("port").value);
  const pathName = $("path").value.trim() || "/file";
  const pauseAt = Number($("pause-at").value) || Infinity;

  a.error = null;
  a.body = 0;
  a.total = null;
  a.headers = 0;
  a.hasher = new Sha256();
  a.stop = false;
  a.paused = false;
  $("handoff-code").value = "";
  show("a-error", "");
  phase("streaming");

  a.session = new RelaySession(relay, "wtp.wasm", { resume: true });
  a.session.onphase = (name) => show("a-session", name);
  await a.session.ready();
  a.stream = a.session.open(origin, port);
  show("a-stream", `stream ${a.stream}`);
  await a.session.write(
    a.stream,
    new TextEncoder().encode(`GET ${pathName} HTTP/1.1\r\nHost: ${origin}\r\nConnection: close\r\n\r\n`),
  );

  let head = new Uint8Array(0);
  try {
    for (;;) {
      if (a.stop) break;
      if (a.paused || a.body >= pauseAt) {
        a.paused = true;
        phase("paused");
        a.parked = parking();
        await a.parked.gate;
        a.parked = null;
        continue;
      }
      const bytes = await a.session.read(a.stream, 65_536);
      if (bytes.length === 0) {
        phase(a.total !== null && a.body === a.total ? "done" : "short");
        if (a.body !== a.total) show("a-error", `the stream ended at ${a.body} of ${a.total} bytes`);
        break;
      }
      if (a.headers === 0) {
        head = new Uint8Array([...head, ...bytes]);
        const end = findHeaders(head);
        if (end < 0) continue;
        a.headers = end;
        const headerText = text(head.subarray(0, end));
        const length = /content-length:\s*(\d+)/i.exec(headerText);
        a.total = length ? Number(length[1]) : null;
        const body = head.subarray(end);
        if (body.length) {
          a.hasher.update(body);
          a.body += body.length;
        }
        head = new Uint8Array(0);
      } else {
        a.hasher.update(bytes);
        a.body += bytes.length;
      }
      paintA();
      if (a.total !== null && a.body > a.total) {
        a.error = `${a.body} bytes arrived for a ${a.total}-byte body`;
        show("a-error", a.error);
        phase("failed");
        break;
      }
    }
  } catch (err) {
    a.error = err.message;
    show("a-error", a.error);
    phase("failed");
  }
}

/**
 * Stops the read loop and waits until it is parked, so the offsets printed are
 * the ones the core holds with nothing in flight from this loop.
 */
async function pauseA() {
  if (!a.session || a.paused) return;
  a.paused = true;
  while (!a.parked) await new Promise((r) => setTimeout(r, 5));
}

/**
 * The handoff: the token the next carrier would present, the stream's id and the
 * two offsets the core counted, and the digest state. Then the carrier goes, and
 * that is the interruption the whole demo is about.
 */
async function handOffA() {
  await pauseA();
  // The offset to hand over is the one this page has *consumed* — the headers it
  // parsed plus the body bytes it has hashed — not the core's received offset.
  // The core can be a whole window ahead of a reading page, and bytes it has
  // buffered but nobody read are bytes the second device would never see if we
  // claimed them: `RESUME` would say "received", the relay would continue past
  // them, and the file would end short by exactly that window. Claiming the
  // consumed position instead asks the relay to replay them, which is what its
  // replay buffer exists for (§7.4).
  const offsets = a.session.streamOffsets(a.stream);
  const consumed = a.headers + a.body;
  const block = {
    v: 1,
    relay: $("relay").value.trim(),
    token: b64.encode(a.session.sessionToken()),
    stream: a.stream,
    recv: consumed,
    coreRecv: offsets.recv,
    sent: offsets.sent,
    headers: a.headers,
    offset: a.body,
    total: a.total,
    sha: a.hasher.export(),
  };
  $("handoff-code").value = b64.encode(new TextEncoder().encode(JSON.stringify(block)));
  show("a-core", `received ${offsets.recv}, consumed ${consumed} — handing off ${consumed}`);
  a.session.transport.close();
  show("a-offset", `handed off at byte ${block.offset.toLocaleString("en-US")} — carrier closed`);
  phase("handed-off");
}

// ---------------------------------------------------------------- device B

const b = {
  session: null,
  stream: 0,
  block: null,
  body: 0,
  hasher: null,
  resumed: null,
  error: null,
};

function paintB() {
  show("b-bytes", (b.block ? b.block.offset + b.body : b.body).toLocaleString("en-US"));
  show("b-total", b.block?.total?.toLocaleString("en-US") ?? "—");
}

async function finishB() {
  b.error = null;
  b.resumed = null;
  show("b-error", "");
  show("b-sha", "—");
  show("b-agreed", "");
  phase("finishing");

  // The block comes from the paste box; a page used on one machine can also read
  // the box A printed into, so a single-browser demonstration needs no copy.
  const pasted = ($("handoff-paste").value || $("handoff-code").value).trim();
  let block;
  try {
    block = JSON.parse(text(b64.decode(pasted)));
  } catch (err) {
    b.error = `that is not a handoff block (${err.name}: ${err.message}; ${pasted.length} characters)`;
    show("b-error", b.error);
    phase("failed");
    return;
  }
  b.block = block;
  b.body = 0;
  b.hasher = new Sha256(block.sha);

  b.session = new RelaySession(block.relay, "wtp.wasm", {
    resume: true,
    primaryResume: true,
    sessionToken: b64.decode(block.token),
    adopt: [{ stream: block.stream, recv: block.recv, sent: block.sent, flags: 0 }],
  });
  b.session.onphase = (name) => show("b-session", name);
  b.session.onresumed = (carrier, resumed) => {
    b.resumed = resumed.streams?.find((s) => s.stream === block.stream) ?? null;
    const shown = b.resumed
      ? `relay RESUMED stream ${block.stream}: recv ${b.resumed.recv}, sent ${b.resumed.sent}`
      : `relay RESUMED without stream ${block.stream}`;
    show("b-resumed", shown);
  };

  try {
    await b.session.ready();
    if (!b.session.canResume(0)) {
      // Named before anything is read: a relay that never offered the capability
      // cannot have retained the stream, and "no stream" would be the wrong reason.
      throw new Error("the relay offers no stream resumption (no session-resume/stream-resume in its HELLO)");
    }
    b.stream = block.stream;
    // `RESUMED` is the answer to this carrier's `RESUME`; until it arrives the
    // carrier may not be used for anything (§7.1).
    for (let i = 0; i < 400 && b.session.awaitingResumed(0); i++) await new Promise((r) => setTimeout(r, 10));
    if (b.session.awaitingResumed(0)) throw new Error("no RESUMED within 4 s");
    if (!b.resumed) {
      // The relay answered `RESUMED` without the id, which means it ended the
      // stream: it was evicted from the retained table, or the offset asked for
      // was one it could not replay. The code the core recorded for that stream is
      // the closest thing to a reason the wire gives us, so it goes in the message.
      const why = b.session.closedStreams?.get(block.stream);
      const code = { 1: "PROTOCOL_VIOLATION", 6: "INVALID_STREAM", 7: "INTERNAL" }[why];
      throw new Error(
        `the relay did not resume stream ${block.stream}` +
          (code ? ` — it ended the stream with ${code}` : "") +
          `, for a claim of ${block.recv} bytes received`,
      );
    }
    if (b.resumed.sent < block.recv) {
      throw new Error(`the relay says it sent ${b.resumed.sent}, less than the ${block.recv} bytes handed over`);
    }
    show("b-agreed", `handed off at ${block.offset.toLocaleString("en-US")}, resumed at ${block.offset.toLocaleString("en-US")}`);
    phase("resumed");

    for (;;) {
      const bytes = await b.session.read(b.stream, 65_536);
      if (bytes.length === 0) break;
      b.hasher.update(bytes);
      b.body += bytes.length;
      paintB();
      if (b.block.offset + b.body > b.block.total) {
        throw new Error(`${b.block.offset + b.body} bytes for a ${b.block.total}-byte file: bytes were repeated`);
      }
    }
    const at = b.block.offset + b.body;
    if (at !== block.total) {
      throw new Error(
        `the relay's stream ended before the file did: expected ${block.total} bytes, received ${at}, ` +
          `short by ${block.total - at} from the handoff at ${block.offset}`,
      );
    }
    show("b-sha", b.hasher.hex());
    show("b-count", `${at.toLocaleString("en-US")} bytes`);
    phase("done");
  } catch (err) {
    b.error = err.message;
    show("b-error", b.error);
    phase("failed");
  }
}

// ---------------------------------------------------------------- wiring

$("a-start").addEventListener("click", () => startA());
$("a-pause").addEventListener("click", () => pauseA());
$("a-handoff").addEventListener("click", () => handOffA());
$("a-resume-read").addEventListener("click", () => {
  if (!a.parked) return;
  a.paused = false;
  a.parked.release();
  phase("streaming");
});
$("b-finish").addEventListener("click", () => finishB());

phase("idle");
paintA();
