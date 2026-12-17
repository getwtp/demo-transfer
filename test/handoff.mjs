// The gate: two browsers, one transfer, the numbers the claim is made of.
//
// Device A reads part of a 256 MiB body through the relay and hands off; device B
// picks the session up by its token and reads to the end on the relay's retained
// stream. What is asserted here is what the page prints — the two offsets, the
// byte count and the digest — plus the byte count being the file's length
// *exactly*, because "at least the file" would also describe a file with bytes
// repeated through it.
//
//   node test/handoff.mjs --a=<chromium binary> --b=<chromium binary|http://host:9333>
//
// Every flag has a default for the bench this was written on; nothing is guessed.

import fs from "node:fs";
import path from "node:path";
import { launch, connectTo, openPage } from "./cdp.mjs";

function arg(name, fallback) {
  const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (at < 0) return fallback;
  const flag = process.argv[at];
  return flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : process.argv[at + 1];
}

const pageUrl = arg("page", "http://127.0.0.1:8087/");
const aTarget = arg("a", "C:\\Users\\Oliver\\AppData\\Local\\ms-playwright\\chromium-1259\\chrome-win64\\chrome.exe");
const bTarget = arg("b", aTarget);
const relay = arg("relay", pageUrl.startsWith("https") ? "" : pageUrl.replace(/^http/, "ws").replace(/:\d+\/?$/, ":8086"));
const origin = arg("origin", "127.0.0.1");
const originPort = arg("origin-port", "8087");
const filePath = arg("path", "/file");
const pauseAt = Number(arg("pause-at", 100663296));
const expectSha = arg("expect-sha", null);
const expectBytes = Number(arg("expect-bytes", 268435456));
const control = arg("control", "none");
const jsonPath = arg("json", null);
const timeout = Number(arg("timeout", 240000));

const isEndpoint = (target) => target.startsWith("http") || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(target);

async function device(target) {
  return isEndpoint(target) ? connectTo(target) : launch(target);
}

const b64 = {
  decode(text) {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/");
    const raw = Buffer.from(padded + "=".repeat((4 - (padded.length % 4)) % 4), "base64");
    return raw;
  },
  encode(buffer) {
    return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
};

/** The two controls that are a mutation of the handoff, and nothing else about
 * the run: a wrong offset, and a token spent from the address the relay did not
 * see the session arrive from. */
function mutate(block, directRelay) {
  const out = structuredClone(block);
  if (control === "wrong-offset") out.recv += 8 * 1024 * 1024;
  if (control === "direct-port") out.relay = directRelay;
  return out;
}

const result = { control, ok: false, a: {}, b: {}, error: null, versions: {} };

let a = null;
let b = null;

try {
  a = await device(aTarget);
  b = await device(bTarget);
  result.versions.a = a.version;
  result.versions.b = b.version;

  const pageA = await openPage(a, pageUrl);
  const pageB = await openPage(b, pageUrl);

  await pageA.fill("relay", relay);
  await pageA.fill("origin", origin);
  await pageA.fill("port", originPort);
  await pageA.fill("path", filePath);
  await pageA.fill("pause-at", pauseAt);

  await pageA.click("a-start");
  await pageA.waitFor(
    `document.body.dataset.phase === "paused" || document.body.dataset.phase === "failed"`,
    { timeout, what: "device A to reach its pause" },
  );
  result.a = {
    phase: await pageA.phase(),
    bytes: await pageA.text("a-bytes"),
    stream: await pageA.text("a-stream"),
    core: await pageA.text("a-core"),
    error: await pageA.text("a-error"),
  };
  if (result.a.phase !== "paused") throw new Error(`A stopped at ${result.a.phase}: ${result.a.error}`);

  await pageA.click("a-handoff");
  await pageA.waitFor(`document.body.dataset.phase === "handed-off"`, { timeout: 30000, what: "the handoff" });
  result.a.handoff = await pageA.text("a-offset");
  const code = await pageA.eval("document.getElementById('handoff-code').value");
  if (!code) throw new Error("A printed no handoff block");
  const block = JSON.parse(b64.decode(code).toString());
  result.a.block = {
    stream: block.stream,
    recv: block.recv,
    sent: block.sent,
    offset: block.offset,
    total: block.total,
    token_bytes: Object.keys(block.token ?? {}).length || (block.token?.length ?? 0),
  };

  // A's own count and the core's offset must agree on the file byte; the core's
  // number counts the response headers too, which is why both are printed.
  if (block.offset !== Number(result.a.bytes.replace(/,/g, ""))) {
    throw new Error(`A printed ${result.a.bytes} bytes but handed off at ${block.offset}`);
  }

  const directRelay = `ws://${origin}:8085`;
  const sent = mutate(block, directRelay);
  await pageB.fill("handoff-paste", control === "none" ? code : b64.encode(Buffer.from(JSON.stringify(sent))));
  await pageB.click("b-finish");
  await pageB.waitFor(
    `document.body.dataset.phase === "done" || document.body.dataset.phase === "failed"`,
    { timeout, what: "device B to finish or fail" },
  );

  result.b = {
    phase: await pageB.phase(),
    bytes: await pageB.text("b-bytes"),
    count: await pageB.text("b-count"),
    sha: await pageB.text("b-sha"),
    resumed: await pageB.text("b-resumed"),
    agreed: await pageB.text("b-agreed"),
    error: await pageB.text("b-error"),
  };

  if (control === "none") {
    if (result.b.phase !== "done") throw new Error(`B stopped at ${result.b.phase}: ${result.b.error}`);
    const count = Number(result.b.count.replace(/[^0-9]/g, ""));
    if (count !== expectBytes) throw new Error(`the file is ${count} bytes, not ${expectBytes}`);
    if (expectSha && result.b.sha !== expectSha) throw new Error(`sha256 ${result.b.sha} is not ${expectSha}`);
    if (!result.b.agreed.includes(String(block.offset).replace(/\B(?=(\d{3})+(?!\d))/g, ","))) {
      throw new Error(`B did not print the offset A reported: ${result.b.agreed}`);
    }
    result.ok = true;
  } else {
    // A control passes when the run fails loudly: a named phase, an error, and
    // no digest that could be mistaken for a finished file.
    if (result.b.phase === "done") throw new Error(`${control}: B finished a file it should have refused`);
    if (!result.b.error) throw new Error(`${control}: B failed without naming why`);
    if (result.b.sha !== "—") throw new Error(`${control}: B printed a digest anyway`);
    result.ok = true;
  }
} catch (err) {
  result.error = err.message;
} finally {
  for (const browser of [a, b]) {
    try {
      await browser?.close();
    } catch {}
  }
}

const line = JSON.stringify(result, null, 2);
console.log(line);
if (jsonPath) fs.mkdirSync(path.dirname(jsonPath), { recursive: true }), fs.writeFileSync(jsonPath, `${line}\n`);
process.exit(result.ok ? 0 : 1);
