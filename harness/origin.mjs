// The file and the page: one 256 MiB body with a `Content-Length` and a `Range`,
// and the static directory the page is loaded from.
//
// Both are served from this host, so the relay's `CONNECT` lands on a private
// address and `--allow-private` is what makes that legal. Nothing here is
// HTTP/1.1 beyond what a client needs to stream one body: status line, headers,
// `\r\n\r\n`, then the bytes.
//
// Usage: node harness/origin.mjs --file=/tmp/demo-transfer/file.bin --page=page --port=8087

import http from "node:http";
import fs from "node:fs";
import path from "node:path";

function arg(name, fallback) {
  const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (at < 0) return fallback;
  const flag = process.argv[at];
  return flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : process.argv[at + 1];
}

const file = arg("file", "/tmp/demo-transfer/file.bin");
const pageDir = path.resolve(arg("page", "page"));
const port = Number(arg("port", 8087));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

const size = fs.statSync(file).size;

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://origin");
    if (url.pathname === "/file") {
      // A `Range` is answered because a client that asks for one is not this
      // demo's claim — the claim is that nobody has to ask.
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (range && start >= size) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(range ? 206 : 200, {
        "content-type": "application/octet-stream",
        "content-length": String(end - start + 1),
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
        "cache-control": "no-store",
      });
      if (req.method === "HEAD") return res.end();
      const body = fs.createReadStream(file, { start, end });
      body.pipe(res);
      body.on("error", () => res.destroy());
      return;
    }
    // Everything else is the page. Path traversal is not a concern for a
    // throwaway bench, but refusing it costs one line and keeps the demo honest.
    const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    const target = path.join(pageDir, rel === "/" ? "index.html" : rel);
    if (!target.startsWith(pageDir)) {
      res.writeHead(403).end("outside the page directory");
      return;
    }
    fs.readFile(target, (err, bytes) => {
      if (err) {
        res.writeHead(404, { "content-type": "text/plain" }).end(`no ${url.pathname}`);
        return;
      }
      res.writeHead(200, {
        "content-type": TYPES[path.extname(target)] ?? "application/octet-stream",
        "content-length": String(bytes.length),
        "cache-control": "no-store",
      });
      res.end(bytes);
    });
  })
  .listen(port, "0.0.0.0", () => {
    console.log(`origin: 0.0.0.0:${port}, /file is ${size} bytes of ${file}`);
  });
