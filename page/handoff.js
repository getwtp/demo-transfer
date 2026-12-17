// The handoff block, and the checks on both sides of it, with no DOM in sight.
//
// Everything here runs in the page and in `test/handoff.test.mjs` unchanged, so
// the rule the demo exists to show — the offset that crosses the seam is the one
// the first page *consumed*, never the one the core *received* — is a unit test
// that finishes in milliseconds, while the two-device run stays the gate.

export const b64 = {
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

export const text = (bytes) => new TextDecoder().decode(bytes);

/** The index just past the blank line that ends the response headers, or -1. */
export function findHeaders(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i + 4;
  }
  return -1;
}

/**
 * What device A prints. `offsets` are the core's two counters; `headers` and
 * `body` are what this page has parsed and hashed. The claim is `headers + body`
 * — the consumed position — and the core's received offset travels alongside it
 * only so the screen can show the gap that made the bug possible.
 */
export function composeBlock({ relay, token, stream, offsets, headers, body, total, sha }) {
  const consumed = headers + body;
  return {
    v: 1,
    relay,
    token,
    stream,
    recv: consumed,
    coreRecv: offsets.recv,
    sent: offsets.sent,
    headers,
    offset: body,
    total,
    sha,
  };
}

export function encodeBlock(block) {
  return b64.encode(new TextEncoder().encode(JSON.stringify(block)));
}

/**
 * The block off the paste box, or a named refusal. The invariant checked here is
 * the one a buggy page would break: `recv` must be exactly the headers it parsed
 * plus the body it hashed, because that is the position the relay is being asked
 * to continue from. A block carrying the core's received offset instead claims
 * bytes nobody handed over, and the file would end short by exactly the window
 * the core had buffered.
 */
export function decodeBlock(pasted) {
  const trimmed = String(pasted ?? "").trim();
  let block;
  try {
    block = JSON.parse(text(b64.decode(trimmed)));
  } catch (err) {
    throw new Error(`that is not a handoff block (${err.name}: ${err.message}; ${trimmed.length} characters)`);
  }
  return validateBlock(block);
}

export function validateBlock(block) {
  if (!block || typeof block !== "object") throw new Error("the handoff block is not an object");
  if (block.v !== 1) throw new Error(`a handoff block from version ${block.v}, and this page speaks version 1`);
  if (!Number.isInteger(block.stream) || block.stream <= 0) {
    throw new Error(`the handoff block's stream is ${block.stream}, and a stream id is a positive integer`);
  }
  if (!Number.isInteger(block.headers) || block.headers < 0) {
    throw new Error(`the handoff block claims ${block.headers} header bytes`);
  }
  if (!Number.isInteger(block.offset) || block.offset < 0) {
    throw new Error(`the handoff block's offset is ${block.offset}`);
  }
  if (!(Number.isInteger(block.total) && block.total > 0)) {
    throw new Error(`the handoff block's total is ${block.total}, and a file has a length`);
  }
  if (typeof block.token !== "string" || !block.token) throw new Error("the handoff block carries no session token");
  if (typeof block.sha !== "object" || !block.sha) throw new Error("the handoff block carries no digest state");
  if (block.recv !== block.headers + block.offset) {
    throw new Error(
      `the handoff block claims ${block.recv} bytes received for ${block.headers} header bytes and an offset of ` +
        `${block.offset} — it must carry the offset the first page consumed (${block.headers + block.offset}), ` +
        `not the core's received offset`,
    );
  }
  return block;
}

/**
 * `RESUMED` is the only thing that says a stream resumed (§7.3). `code` is the
 * WTP code the core recorded for the stream the relay answered without, when it
 * recorded one.
 */
export function verifyResumed(block, resumed, code) {
  const named = { 1: "PROTOCOL_VIOLATION", 6: "INVALID_STREAM", 7: "INTERNAL" }[code];
  if (!resumed) {
    throw new Error(
      `the relay did not resume stream ${block.stream}` +
        (named ? ` — it ended the stream with ${named}` : "") +
        `, for a claim of ${block.recv} bytes received`,
    );
  }
  if (resumed.sent < block.recv) {
    throw new Error(`the relay says it sent ${resumed.sent}, less than the ${block.recv} bytes handed over`);
  }
  return `relay RESUMED stream ${block.stream}: recv ${resumed.recv}, sent ${resumed.sent}`;
}

/** Bytes past the file's length mean the relay replayed, not resumed. */
export function checkOverrun(block, read) {
  const at = block.offset + read;
  if (at > block.total) throw new Error(`${at} bytes for a ${block.total}-byte file: bytes were repeated`);
  return at;
}

/** A stream that ends early names the shortfall, never a silent success. */
export function checkComplete(block, read) {
  const at = block.offset + read;
  if (at !== block.total) {
    throw new Error(
      `the relay's stream ended before the file did: expected ${block.total} bytes, received ${at}, ` +
        `short by ${block.total - at} from the handoff at ${block.offset}`,
    );
  }
  return at;
}
