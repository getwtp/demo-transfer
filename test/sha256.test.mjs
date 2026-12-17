import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Sha256 } from "../page/sha256.js";

const once = (bytes) => {
  const h = new Sha256();
  h.update(bytes);
  return h.hex();
};

test("the digest matches Node's for every length around a block boundary", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 89 + 7) & 0xff);
    assert.equal(once(bytes), crypto.createHash("sha256").update(bytes).digest("hex"), `${n} bytes`);
  }
});

test("the same bytes in any split hash the same, which is what a seam needs", () => {
  const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31 + 11) & 0xff);
  const whole = once(bytes);
  for (const cuts of [[1, 4999], [63, 64, 65], [1000, 2000, 2000], [4096, 904]]) {
    let at = 0;
    const first = new Sha256();
    for (const cut of cuts) {
      first.update(bytes.subarray(at, at + cut));
      at += cut;
    }
    first.update(bytes.subarray(at));
    assert.equal(first.hex(), whole, `cuts ${cuts.join(",")}`);
  }
});

test("an exported state finishes a digest another page started", () => {
  const bytes = Uint8Array.from({ length: 3001 }, (_, i) => (i * 7 + 3) & 0xff);
  const left = new Sha256();
  left.update(bytes.subarray(0, 777));
  // What a handoff block carries is JSON, so the state has to survive that.
  const carried = JSON.parse(JSON.stringify(left.export()));
  const right = new Sha256(carried);
  right.update(bytes.subarray(777));
  assert.equal(right.hex(), crypto.createHash("sha256").update(bytes).digest("hex"));
});

test("asking for the digest twice does not disturb the object", () => {
  const h = new Sha256();
  h.update(Uint8Array.from([1, 2, 3]));
  assert.equal(h.hex(), h.hex());
  h.update(Uint8Array.from([4, 5]));
  const both = crypto.createHash("sha256").update(Uint8Array.from([1, 2, 3])).digest("hex");
  assert.notEqual(h.hex(), both);
});
