// The NAT-analogue front: one address at the relay, two hosts at this end.
//
// It terminates each device's connection and opens its own to the relay, so the
// relay sees one source address for both of them — which is exactly what a home
// NAT gives two machines behind it, and what the token's source binding (§13)
// asks for. The relay records the peer it sees; this file records the peers it
// saw, so a reader can check that the two connections came from two hosts.
//
// Nothing else lives here on purpose: no retry, no reconnection logic, no
// backpressure of its own, no rewriting. If this file ever needs a third
// responsibility, the handoff is being propped up by the harness instead of
// proven by it.
//
// Usage: node harness/front.mjs --listen=8086 --relay=127.0.0.1:8085 --log=front.jsonl

import net from "node:net";
import fs from "node:fs";

function arg(name, fallback) {
  const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (at < 0) return fallback;
  const flag = process.argv[at];
  return flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : process.argv[at + 1];
}

const listenPort = Number(arg("listen", 8086));
const relay = arg("relay", "127.0.0.1:8085");
const [relayHost, relayPort] = [relay.slice(0, relay.lastIndexOf(":")), Number(relay.slice(relay.lastIndexOf(":") + 1))];
const logPath = arg("log", "front.jsonl");

const log = fs.createWriteStream(logPath, { flags: "a" });
const record = (event, detail) => log.write(`${JSON.stringify({ t: Date.now(), event, ...detail })}\n`);

let next = 1;

const server = net.createServer((inbound) => {
  const conn = next++;
  const peer = inbound.remoteAddress ?? "?";
  record("open", { conn, peer });
  const outbound = net.connect(relayPort, relayHost);
  let heard = false;

  inbound.on("error", () => outbound.destroy());
  outbound.on("error", () => inbound.destroy());

  inbound.on("close", () => {
    record("close", { conn, peer });
    outbound.end();
  });
  outbound.on("close", () => {
    if (!inbound.destroyed) inbound.end();
  });

  inbound.on("data", (bytes) => {
    if (!heard) {
      heard = true;
      record("first-byte", { conn, peer, bytes: bytes.length });
    }
    if (!outbound.write(bytes)) inbound.pause();
    outbound.once("drain", () => inbound.resume());
  });
  outbound.on("data", (bytes) => {
    if (!inbound.write(bytes)) outbound.pause();
    inbound.once("drain", () => outbound.resume());
  });
});

server.listen(listenPort, "0.0.0.0", () => {
  console.log(`front: 0.0.0.0:${listenPort} -> ${relay}, log ${logPath}`);
});
