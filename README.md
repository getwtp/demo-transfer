# demo-transfer

A 256 MiB file fetched through a WTP relay is interrupted on one device, and a
second device finishes it from the offset the first one reports — on the relay's
own retained stream, not by asking the origin again. The page prints the offset
both sides agreed, the exact byte count, and the SHA-256 of what came out.

## What the relay saw, and what the front saw

The relay binds a session token to the source address the session arrived from
(§13), so two devices that reach it from two addresses cannot spend one token
between them. On this bench the two devices are on one LAN behind one NAT
(`192.168.0.226` and `192.168.0.53`, both behind `192.168.0.1`, both seen as one
public address), and the relay is on that LAN — so a NAT-analogue front
(`harness/front.mjs`) terminates both carriers and re-originates them, and
**the relay saw one source address because a front terminated both carriers;
the front itself saw two physical hosts**. Its log is the witness, one JSON line
per connection with the peer it saw:

```json
{"t":1797539913150,"event":"close","peer":"192.168.0.226"}
{"t":1797539913161,"event":"first-byte","peer":"192.168.0.53"}
```

The front is a TCP forwarder with a timestamped log and nothing else: no retry,
no reconnection, no backpressure of its own, no rewriting. That log is also the
clock the handoff is measured on, because it is the only process that sees both
carriers.

The address binding is proved, not assumed, by the third control below: spend the
token on the relay's own port and it answers as a stranger.

## Running it

Two machines, one of them serving everything. On the host that serves (here
`capy-hollis-vm`):

```sh
node harness/make-file.mjs --out=/tmp/demo-transfer/file.bin   # 256 MiB, deterministic
posthouse --port=8085 --allow-private --ports=8087             # the relay
node harness/front.mjs --listen=8086 --relay=127.0.0.1:8085 --log=front.jsonl
node harness/origin.mjs --file=/tmp/demo-transfer/file.bin --page=page --port=8087
```

Then open `http://<that host>:8087/` on device A, and the same URL on device B.
A: pick the relay (`ws://<that host>:8086` — the front, not the relay), the
origin and the port, press **Start**, press **Pause** (or set a pause byte), press
**Hand off**, and copy the block it prints. B: paste the block and press
**Finish it here**.

In a browser, the page is the whole client: the core is `wtp.wasm` from
`v1.11.0`, the host is `page/host/wtp.js` vendored from
`getwtp/wayfarer@81f45bc` (see [page/host/PROVENANCE.md](page/host/PROVENANCE.md)),
and the digest is `page/sha256.js`, whose state crosses the seam so the file is
hashed once even though two machines read it.

## The gate

`test/handoff.mjs` drives two browsers and asserts what the pages print. It talks
the DevTools protocol directly (Node has a `WebSocket`; there is no driver
package), so the same file drives a local Chromium and one on another machine:

```sh
node test/handoff.mjs \
  --page=http://192.168.0.53:8087/ --relay=ws://192.168.0.53:8086 \
  --origin=192.168.0.53 --origin-port=8087 --pause-at=100663296 \
  --expect-sha=<sha256 of the file> --expect-bytes=268435456 \
  --a=<chromium binary> --b=http://192.168.0.53:9334
```

`--b` may be a binary (launch a second local browser — the single-machine
harness baseline, which is *not* the claim) or an endpoint. **To drive a browser
on another machine you need a forwarder**: this Chromium build ignores
`--remote-debugging-address=0.0.0.0` and binds `127.0.0.1` regardless, so run
`node harness/front.mjs --listen=9334 --relay=127.0.0.1:9333` next to a Chromium
started with `--remote-debugging-port=9333`, and give `--b` the forwarder. The
CDP client also rewrites the loopback `webSocketDebuggerUrl` the browser
advertises to the endpoint it was given, for the same reason — a client that
pinned `127.0.0.1` would connect to a browser on the wrong machine, or to none.

**The printed offset is a floor, not the flag.** The page pauses on the first
chunk boundary at or past `--pause-at`, so a run can print a larger number
(`--pause-at=100663296` printed `100,679,491` in one run and `100,663,296` in
another on the same bench). What the gate asserts is that A and B print the
*same* offset and that the file arrives whole — not equality with the flag.

`test/wire.mjs` is the same handoff with no browser at all: it drives the page's
own host module from Node, which is what turned an ambiguous browser symptom into
a wire-level one. It is the instrument to reach for when a tab will not.

```sh
node test/wire.mjs --relay=ws://192.168.0.53:8086 --wasm=http://192.168.0.53:8087/wtp.wasm \
  --origin=192.168.0.53 --port=8087 --pause-at=1048576
```

`node --test test/sha256.test.mjs` checks the digest against Node's own across
every length around a block boundary and across an exported state.

## The cheap gate, on every push

The two-device run above is the claim, but it needs a relay, two browsers and
256 MiB, so it cannot be the first thing CI does. `.github/workflows/test.yml`
runs the half that can be seconds instead — `npm test`, fourteen tests, no
dependencies to install:

```sh
npm test    # node --test test/sha256.test.mjs test/handoff.test.mjs
```

- `test/sha256.test.mjs` — the digest against Node's own across every length
  around a block boundary, and an exported state finishing another page's digest.
- `test/handoff.test.mjs` — the seam's one rule: the claim is the offset device A
  *consumed* (`headers + body`), never the offset the core *received*. It also
  covers the named refusals on both sides — a block that carries the core's
  received offset, a `RESUMED` without the stream (naming `PROTOCOL_VIOLATION`,
  `INVALID_STREAM`, `INTERNAL`), a `RESUMED` that falls behind the claim, a stream
  that ends short (naming the shortfall), bytes past the file's length, and a
  header terminator split across two reads.

Both sides of the run and the test call the same functions: the seam lives in
[page/handoff.js](page/handoff.js), which the page imports and Node imports
unchanged. With `claim = offsets.recv` — the defect that made a transfer end a
window short — four of the fourteen tests fail, which is what makes this gate
worth having.

The default workflow also checks that every module the browser loads parses.
The full two-device gate stays a hand-run command, because a hosted runner has no
second physical device and no posthouse.

## The controls, and what each one kills

| control | what it shows |
|---|---|
| relay started with `--stream-resume=off` | the page refuses by name before reading a byte: `the relay offers no stream resumption (no session-resume/stream-resume in its HELLO)` |
| the handoff block's `recv` raised by 8 MiB | the relay ends the stream and the page reports the code: `the relay did not resume stream 1 — it ended the stream with PROTOCOL_VIOLATION` |
| the handoff block's `relay` rewritten to the relay's own port | the token is spent from the other device's address, the relay starts a fresh session, and the page says `INVALID_STREAM`. This is §13 biting: a token is bound to the address its session arrived from |
| a clean run | `done`, `268,435,456 bytes`, the file's own SHA-256, and `handed off at N, resumed at N` |

A short stream is never reported as a finished one: the page prints no digest and
names the shortfall (`expected …, received …, short by … from the handoff at …`).

## What this does not claim

- The front is a stand-in for a NAT, and it is named as one. What it cannot show
  is a relay outside the NAT answering two devices that arrive from one public
  address; no public WTP relay exists yet, and `getwtp/demo-proxy` cannot hold a
  session's streams (it advertises `carrier` and `resolve` at version 1 and builds
  one relay per socket).
- The relay retains what §8.4 lets it: 64 streams and 8 MiB, oldest evicted, and a
  30 s grace window. The demo pauses tens of kilobytes into that budget, on
  purpose — the offset is the stream's, not a replay of the whole transfer.

## Pins

`page/wtp.wasm` is the `v1.11.0` release asset of `getwtp/translator`, and its
digest is in [page/host/PROVENANCE.md](page/host/PROVENANCE.md). **Every other
repository stays on `v1.10.1` on purpose**: this demo needs five additions that
only exist in `v1.11.0`. The divergence ends with the next translator release
after `v1.11.0` — the one that carries these exports into `wayfarer`'s own pin —
and this repository then re-pins and drops this paragraph. Until that release
exists, this is the only pin that differs.

Code is AGPL-3.0-only, like every other repository in the organisation.
