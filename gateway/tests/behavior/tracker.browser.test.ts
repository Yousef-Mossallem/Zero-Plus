import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_HEADER_NAME,
  BEHAVIOR_PROTOCOL_VERSION,
  isValidBehaviorModality,
  isValidBehaviorSeq,
} from "../../src/behavior/contract.js";

const CHROME_PATH =
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const FIXTURE_HTML = readFileSync(
  resolve(__dirname, "tracker.fixture.html"),
  "utf8",
);
const TRACKER_JS = readFileSync(
  resolve(__dirname, "../../src/behavior/client/tracker.source.js"),
  "utf8",
);

async function waitForWsUrl(userDataDir: string): Promise<string> {
  const activePortFile = join(userDataDir, "DevToolsActivePort");
  for (let i = 0; i < 60; i++) {
    try {
      const content = readFileSync(activePortFile, "utf8")
        .trim()
        .split(/\r?\n/);
      const port = Number(content[0]);
      if (port > 0) {
        const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = (await targetsRes.json()) as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = targets.find(
          (t) => t.type === "page" && t.webSocketDebuggerUrl,
        );
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for Chrome DevTools target");
}

describe("Step 39: real headless Chrome integration test", () => {
  it("runs tracker.source.js in real Chromium without errors, collects safe events, sets compressed cookie, and instruments same-origin fetch/XHR only", async () => {
    const receivedSameOriginHeaders: Array<{ path: string; header?: string }> =
      [];
    let crossOriginSawHeader = false;

    // Cross-origin test server
    const crossServer = createServer((req, res) => {
      if (req.headers[BEHAVIOR_HEADER_NAME]) crossOriginSawHeader = true;
      res.writeHead(200, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
      });
      res.end("ok");
    });
    await new Promise<void>((r) => crossServer.listen(0, "127.0.0.1", r));
    const crossPort = (crossServer.address() as { port: number }).port;

    // Same-origin test server serving fixture + tracker.js
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0];
      if (urlPath === "/tracker.js") {
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
        });
        res.end(TRACKER_JS);
        return;
      }
      if (urlPath.startsWith("/api/")) {
        receivedSameOriginHeaders.push({
          path: urlPath,
          header: req.headers[BEHAVIOR_HEADER_NAME] as string | undefined,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      const configScript = `<script>window.__FALVEX_BEHAVIOR_CONFIG__ = { enabled: true, trackingId: 'falvex_chrome_test', sampleRate: 100, excludedPaths: ['/excluded'], collectMouse: true, requireConsent: false, useBeacon: true };</script><script defer src="/tracker.js"></script>`;
      const html = FIXTURE_HTML.replace("</head>", `${configScript}\n</head>`);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const userDataDir = mkdtempSync(join(tmpdir(), "falvex-chrome-"));
    const chrome = spawn(
      CHROME_PATH,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        `http://127.0.0.1:${port}/landing?secret=query123#hashSecret`,
      ],
      { stdio: "ignore" },
    );

    let ws: WebSocket | null = null;

    try {
      const wsUrl = await waitForWsUrl(userDataDir);
      ws = new WebSocket(wsUrl);
      await new Promise<void>((resolveWs, rejectWs) => {
        ws!.addEventListener("open", () => resolveWs());
        ws!.addEventListener("error", (e) => rejectWs(e));
      });

      let msgId = 1;
      const pending = new Map<
        number,
        { resolve: (v: any) => void; reject: (e: Error) => void }
      >();
      const uncaughtErrors: string[] = [];
      const consoleErrors: string[] = [];

      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (msg.method === "Runtime.exceptionThrown") {
          uncaughtErrors.push(JSON.stringify(msg.params));
        } else if (
          msg.method === "Runtime.consoleAPICalled" &&
          msg.params?.type === "error"
        ) {
          consoleErrors.push(JSON.stringify(msg.params));
        }
      });

      const cdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((res, rej) => {
          const id = msgId++;
          pending.set(id, { resolve: res, reject: rej });
          ws!.send(JSON.stringify({ id, method, params }));
        });

      await cdp("Runtime.enable");
      await cdp("Page.enable");
      // Wait for page load + deferred tracker script execution
      for (let i = 0; i < 30; i++) {
        const ready = await cdp("Runtime.evaluate", {
          returnByValue: true,
          expression: `document.readyState === 'complete' && Boolean(document.getElementById('spa-push-btn'))`,
        });
        if (ready?.result?.value === true) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Perform real DOM interactions, SPA pushState, scroll, same-origin fetch/XHR, cross-origin fetch, and trigger pagehide flush
      const evalRes = await cdp("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          document.getElementById('secret-pass').focus();
          document.getElementById('submit-btn').click();
          const rage = document.getElementById('rage-btn');
          rage.click(); rage.click(); rage.click();
          document.getElementById('spa-push-btn').click();
          window.scrollTo(0, 1200);
          window.dispatchEvent(new Event('scroll'));
          await new Promise(r => setTimeout(r, 250));
          await fetch('/api/same-origin-fetch');
          await new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', '/api/same-origin-xhr');
            xhr.onload = () => resolve(null);
            xhr.onerror = () => resolve(null);
            xhr.send();
          });
          try { await fetch('http://127.0.0.1:${crossPort}/cross'); } catch (_) {}
          window.dispatchEvent(new Event('pagehide'));
          await new Promise(r => setTimeout(r, 250));
          return JSON.stringify({ cookie: document.cookie, pathname: location.pathname });
        })()`,
      });

      expect(evalRes.exceptionDetails).toBeUndefined();
      expect(uncaughtErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);

      const val = JSON.parse(String(evalRes.result?.value)) as {
        cookie: string;
        pathname: string;
      };
      expect(val.pathname).toBe("/dashboard/billing");

      // Same-origin fetch + XHR received x-falvex-tracking-id; cross-origin did NOT
      expect(receivedSameOriginHeaders).toEqual([
        { path: "/api/same-origin-fetch", header: "falvex_chrome_test" },
        { path: "/api/same-origin-xhr", header: "falvex_chrome_test" },
      ]);
      expect(crossOriginSawHeader).toBe(false);

      // Extract & decompress real gzip+base64url __falvex_tid cookie generated by Chromium's CompressionStream
      const cookiePair = val.cookie
        .split(";")
        .map((s) => s.trim())
        .find((s) => s.startsWith(`${BEHAVIOR_COOKIE_NAME}=`));
      expect(cookiePair).toBeTruthy();
      expect(Buffer.byteLength(cookiePair!, "utf8")).toBeLessThanOrEqual(4096);

      const encoded = cookiePair!.slice(`${BEHAVIOR_COOKIE_NAME}=`.length);
      const batch = JSON.parse(
        gunzipSync(Buffer.from(encoded, "base64url")).toString("utf8"),
      );

      expect(batch.version).toBe(BEHAVIOR_PROTOCOL_VERSION);
      expect(batch.trackingId).toBe("falvex_chrome_test");
      expect(isValidBehaviorSeq(batch.seq)).toBe(true);
      expect(batch.seq).toBe(1);
      expect(isValidBehaviorModality(batch.modality)).toBe(true);
      const serialized = JSON.stringify(batch);

      // Zero sensitive values in real Chromium batch
      expect(serialized).not.toContain("SuperSecretPassword123!");
      expect(serialized).not.toContain("confidential-query-token");
      expect(serialized).not.toContain("Private user diary text");
      expect(serialized).not.toContain("Private Visible Button Text");
      expect(serialized).not.toContain("Private Aria Label");
      expect(serialized).not.toContain("Private Title");
      expect(serialized).not.toContain("query123");
      expect(serialized).not.toContain("hashSecret");
      expect(serialized).not.toContain("token=secret");

      const eventTypes = batch.events.map((e: { type: string }) => e.type);
      expect(eventTypes).toContain("page_view");
      expect(eventTypes).toContain("click");
      expect(eventTypes).toContain("transition");
      expect(eventTypes).toContain("scroll");
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      chrome.kill("SIGKILL");
      server.close();
      crossServer.close();
      await new Promise((r) => setTimeout(r, 300));
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore temp lock on Windows
      }
    }
  }, 30_000);
});
