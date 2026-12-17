# Provenance

Every file in this directory is a verbatim copy from another repository, so that
what the page runs is what those repositories ship. Nothing here is edited; a
change belongs upstream, and this directory is re-copied when that lands.

| file | from | at |
|---|---|---|
| `wtp.js`, `frames.js`, `transport.js`, `wt.js` | `getwtp/wayfarer` `browser/` | `81f45bc` (the merge of #149, "hand the chain token, not the credential") |
| `../wtp.wasm` | `getwtp/translator` release `v1.11.0` | asset `wtp.wasm`, 216,572 bytes, sha256 `50aa765a75992ff9a1ad1ff55700e34009eff09b76c4105b51e0ae68fa8c000f` |

`v1.11.0` is this repository's pin and the only pin that differs from the
organisation's `v1.10.1`: the page needs `waf_session_token`,
`waf_stream_offsets`, `waf_resume_adopt`, `WAF_FLAG_PRIMARY_RESUME` and
`waf_client_new_session`, none of which exist before it. Every other repository
stays on `v1.10.1` on purpose, and the divergence ends with the next translator
release after `v1.11.0` — the one that carries these exports into `wayfarer`'s own
pin, at which point this repository re-pins and this sentence is deleted.

The host files are a copy rather than a dependency because this page is meant to
run from a static directory with one wasm next to it: no build step, no package
manager, nothing to install on either device.
