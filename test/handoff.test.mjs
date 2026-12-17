// The seam itself: what device A claims, and what device B accepts. These run in
// milliseconds and need no relay, no browser and no file, which is why they are
// the gate that runs on every push; `test/handoff.mjs` stays the two-device run.

import test from "node:test";
import assert from "node:assert/strict";
import {
  composeBlock,
  encodeBlock,
  decodeBlock,
  validateBlock,
  verifyResumed,
  checkOverrun,
  checkComplete,
  findHeaders,
} from "../page/handoff.js";

// A real block from the graded run: a 100 MiB-ish pause with the core a window
// ahead of the page.
const HEADERS = 189;
const BODY = 100_663_107;
const TOTAL = 268_435_456;
const CORE_RECV = BODY + HEADERS + 262_144;

const graded = () =>
  composeBlock({
    relay: "ws://192.168.0.53:8086",
    token: "c2Vzc2lvbi10b2tlbg",
    stream: 1,
    offsets: { recv: CORE_RECV, sent: 61 },
    headers: HEADERS,
    body: BODY,
    total: TOTAL,
    sha: { state: [1, 2, 3, 4, 5, 6, 7, 8], length: BODY },
  });

test("the claim is the consumed offset, not the core's received offset", () => {
  const block = graded();
  assert.equal(block.recv, HEADERS + BODY, "the claim must be headers parsed plus body hashed");
  assert.equal(block.offset, BODY, "the printed offset is the body the page has hashed");
  assert.equal(block.coreRecv, CORE_RECV, "the core's received offset travels only for display");
  assert.notEqual(block.recv, block.coreRecv, "if these were equal the fixture could not tell them apart");
});

test("a block claiming the core's received offset is refused by name", () => {
  const block = { ...graded(), recv: CORE_RECV };
  assert.throws(
    () => validateBlock(block),
    /it must carry the offset the first page consumed \(100663296\), not the core's received offset/,
  );
});

test("a block survives the base64 the paste box carries it in", () => {
  const block = graded();
  const carried = encodeBlock(block);
  assert.equal(/[+/=]/.test(carried), false, "the payload has to be URL-safe");
  assert.deepEqual(decodeBlock(carried), block);
  assert.deepEqual(decodeBlock(`  ${carried}\n`), block, "a pasted box usually has whitespace in it");
});

test("something that is not a block fails as a named refusal, not a crash", () => {
  assert.throws(() => decodeBlock("definitely not base64 !!"), /that is not a handoff block/);
  assert.throws(() => decodeBlock(""), /that is not a handoff block/);
  assert.throws(() => decodeBlock(undefined), /that is not a handoff block/);
});

test("a block with a field that could not have produced the claim is refused", () => {
  const cases = [
    [{ v: 2 }, /speaks version 1/],
    [{ stream: 0 }, /a stream id is a positive integer/],
    [{ headers: -1 }, /claims -1 header bytes/],
    [{ offset: -1 }, /offset is -1/],
    [{ total: 0 }, /a file has a length/],
    [{ token: "" }, /carries no session token/],
    [{ sha: null }, /carries no digest state/],
  ];
  for (const [patch, why] of cases) assert.throws(() => validateBlock({ ...graded(), ...patch }), why);
});

test("a RESUMED without the stream names the code the relay ended it with", () => {
  assert.throws(
    () => verifyResumed(graded(), null, 1),
    /did not resume stream 1 — it ended the stream with PROTOCOL_VIOLATION, for a claim of 100663296 bytes received/,
  );
  assert.throws(() => verifyResumed(graded(), null, 6), /INVALID_STREAM/);
  assert.throws(() => verifyResumed(graded(), null, 7), /INTERNAL/);
  assert.throws(() => verifyResumed(graded(), null, undefined), /^Error: the relay did not resume stream 1, for a claim/);
});

test("a RESUMED that falls behind the claim is refused, and a good one reports both numbers", () => {
  const block = graded();
  assert.throws(
    () => verifyResumed(block, { recv: 61, sent: block.recv - 1 }, undefined),
    /the relay says it sent 100663295, less than the 100663296 bytes handed over/,
  );
  assert.equal(
    verifyResumed(block, { recv: 61, sent: 100_925_440 }, undefined),
    "relay RESUMED stream 1: recv 61, sent 100925440",
  );
});

test("a stream that ends a window early names the shortfall and the handoff", () => {
  const block = graded();
  const read = TOTAL - block.offset - 262_144;
  assert.throws(
    () => checkComplete(block, read),
    /expected 268435456 bytes, received 268173312, short by 262144 from the handoff at 100663107/,
  );
  assert.equal(checkComplete(block, TOTAL - block.offset), TOTAL);
});

test("bytes past the file's length are called repeated, not finished", () => {
  const block = graded();
  assert.throws(() => checkOverrun(block, TOTAL - block.offset + 1), /268435457 bytes for a 268435456-byte file: bytes were repeated/);
  assert.equal(checkOverrun(block, TOTAL - block.offset), TOTAL);
});

test("the header terminator is found only once it is whole", () => {
  const head = new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 268435456\r\n\r\n");
  assert.equal(findHeaders(head), head.length);
  assert.equal(findHeaders(head.subarray(0, head.length - 1)), -1, "a terminator split across reads is not a terminator");
  assert.equal(findHeaders(new TextEncoder().encode("HTTP/1.1 200 OK\r\n")), -1);
});
