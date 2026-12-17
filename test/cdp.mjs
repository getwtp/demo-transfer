// A DevTools-protocol client: the gate drives real browsers on two machines
// without a driver package, because Node already has a WebSocket and the
// protocol is JSON. `--remote-debugging-port` works the same on Windows and on
// Linux, so one file drives both ends.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.waiting = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString());
      if (msg.id && this.waiting.has(msg.id)) {
        const { resolve, reject } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) this.events.push(msg);
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.next++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, method });
      setTimeout(() => {
        if (this.waiting.delete(id)) reject(new Error(`${method} timed out`));
      }, 120_000);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot reach ${wsUrl}`)), { once: true });
  });
  return new Conn(ws);
}

/** Launches a browser of its own and hands back the same interface a connected
 * one gives, so the gate does not care which end is local. */
export async function launch(bin, { extraArgs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-transfer-"));
  const child = spawn(
    bin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--remote-allow-origins=*",
      ...extraArgs,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let wsUrl = null;
  for (let i = 0; i < 400 && !wsUrl; i++) {
    const file = path.join(dir, "DevToolsActivePort");
    if (fs.existsSync(file)) {
      const [port, wsPath] = fs.readFileSync(file, "utf8").split("\n").map((line) => line.trim());
      if (port && wsPath) wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
    }
    if (!wsUrl) await sleep(50);
  }
  if (!wsUrl) {
    child.kill();
    throw new Error(`${bin} never opened a DevTools port`);
  }
  const conn = await connect(wsUrl);
  const version = await conn.send("Browser.getVersion");
  return {
    conn,
    version: version.product,
    async close() {
      try {
        await conn.send("Browser.close");
      } catch {}
      child.kill();
    },
  };
}

/** Attaches to a browser someone else started: `http://host:port` from
 * `--remote-debugging-port`, which is how the second machine's Chromium is
 * reached. */
export async function connectTo(endpoint) {
  const base = endpoint.startsWith("http") ? endpoint : `http://${endpoint}`;
  const response = await fetch(`${base}/json/version`);
  if (!response.ok) throw new Error(`${base}/json/version: ${response.status}`);
  const info = await response.json();
  // A browser reached through a forwarder advertises the address it bound —
  // `ws://127.0.0.1:9333/…` — which is not where it is reachable from here. The
  // endpoint the caller gave is the authority on that.
  const advertised = new URL(info.webSocketDebuggerUrl);
  const where = new URL(base);
  advertised.hostname = where.hostname;
  advertised.port = where.port;
  const conn = await connect(advertised.toString());
  const version = await conn.send("Browser.getVersion");
  return { conn, version: version.product, async close() {} };
}

export class Page {
  constructor(browser, sessionId) {
    this.browser = browser;
    this.session = sessionId;
  }

  /** Runs an expression in the page and returns its value. */
  async eval(expression) {
    const result = await this.browser.conn.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      this.session,
    );
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`in the page: ${detail}`);
    }
    return result.result.value;
  }

  /** Waits for an expression to become truthy, which is how the gate follows the
   * page's own `data-phase` rather than sleeping for long enough. */
  async waitFor(expression, { timeout = 120_000, what = expression } = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      const value = await this.eval(expression);
      if (value) return value;
      if (Date.now() > until) throw new Error(`timed out after ${timeout} ms waiting for ${what}`);
      await sleep(50);
    }
  }

  async text(id) {
    return this.eval(`document.getElementById(${JSON.stringify(id)}).textContent`);
  }

  async fill(id, value) {
    return this.eval(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return el.value;
    })()`);
  }

  async click(id) {
    return this.eval(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      if (!el) throw new Error("no #${id}");
      el.click();
      return true;
    })()`);
  }

  async phase() {
    return this.eval("document.body.dataset.phase");
  }
}

export async function openPage(browser, url) {
  const { targetId } = await browser.conn.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.conn.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(browser, sessionId);
  await browser.conn.send("Page.enable", {}, sessionId);
  await browser.conn.send("Page.navigate", { url }, sessionId);
  await page.waitFor("document.readyState === 'complete'", { what: `${url} to load`, timeout: 30_000 });
  return page;
}
