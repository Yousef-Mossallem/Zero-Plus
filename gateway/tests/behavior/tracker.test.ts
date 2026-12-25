import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_EVENT_TYPE_SET,
  BEHAVIOR_HEADER_NAME,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_PAYLOAD_BYTES,
  BEHAVIOR_PROTOCOL_VERSION,
  isValidBehaviorModality,
  isValidBehaviorSeq,
} from "../../src/behavior/contract.js";

const TRACKER_PATH = resolve(
  __dirname,
  "../../src/behavior/client/tracker.source.js",
);
const TRACKER_CODE = readFileSync(TRACKER_PATH, "utf8");

interface MockEnvOptions {
  config?: unknown;
  pathname?: string;
  search?: string;
  hash?: string;
  protocol?: string;
  dnt?: string | null;
  gpc?: boolean;
  consentGlobal?: boolean;
  initialCookie?: string;
  throwLocalStorage?: boolean;
  throwSessionStorage?: boolean;
  throwCookie?: boolean;
  noCompression?: boolean;
  randomValues?: number[];
  preLocalStorage?: Record<string, string>;
  preSessionStorage?: Record<string, string>;
}

function createMockEnvironment(opts: MockEnvOptions = {}) {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const cookieJar = new Map<string, string>();
  if (opts.initialCookie) {
    for (const pair of opts.initialCookie.split(";")) {
      const [k, ...rest] = pair.trim().split("=");
      if (k) cookieJar.set(k, rest.join("="));
    }
  }

  const localStore = new Map<string, string>(
    Object.entries(opts.preLocalStorage ?? {}),
  );
  const sessionStore = new Map<string, string>(
    Object.entries(opts.preSessionStorage ?? {}),
  );

  const makeStorage = (store: Map<string, string>, shouldThrow?: boolean) => ({
    getItem(k: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      return store.has(k) ? store.get(k)! : null;
    },
    setItem(k: string, v: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      store.set(k, String(v));
    },
    removeItem(k: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      store.delete(k);
    },
  });

  const fetchCalls: Array<{ url: string; headers: Record<string, string> }> =
    [];
  const origFetch = vi.fn(
    async (
      input: unknown,
      init?: { headers?: Headers | Record<string, string> },
    ) => {
      const url =
        typeof input === "string" ? input : (input as { url: string }).url;
      const hObj: Record<string, string> = {};
      const hSrc =
        init?.headers ??
        (input && typeof input === "object"
          ? (input as { headers?: Headers }).headers
          : undefined);
      if (hSrc instanceof Headers) {
        hSrc.forEach((v, k) => {
          hObj[k.toLowerCase()] = v;
        });
      } else if (hSrc && typeof hSrc === "object") {
        for (const [k, v] of Object.entries(hSrc)) {
          hObj[k.toLowerCase()] = String(v);
        }
      }
      fetchCalls.push({ url, headers: hObj });
      if (url.includes("reject")) {
        throw new Error("network down");
      }
      return { status: 200, ok: true };
    },
  );

  const xhrHeaders: Array<{ url: string; headers: Record<string, string> }> =
    [];
  class MockXMLHttpRequest {
    private _url = "";
    private _headers: Record<string, string> = {};
    open(_method: string, url: string) {
      this._url = url;
      this._headers = {};
      return "open-ok";
    }
    setRequestHeader(k: string, v: string) {
      this._headers[k.toLowerCase()] = v;
    }
    send() {
      xhrHeaders.push({ url: this._url, headers: { ...this._headers } });
      return "send-ok";
    }
  }

  let nextTimerId = 1;
  const activeTimers = new Map<
    number,
    { fn: () => void; interval?: boolean }
  >();

  const locationObj = {
    protocol: opts.protocol ?? "https:",
    origin: "https://shop.example.com",
    href: `https://shop.example.com${opts.pathname ?? "/"}${opts.search ?? ""}${opts.hash ?? ""}`,
    pathname: opts.pathname ?? "/",
    search: opts.search ?? "",
    hash: opts.hash ?? "",
  };

  const historyObj = {
    pushState(_state: unknown, _title: string, url?: string) {
      if (url) {
        const u = new URL(url, "https://shop.example.com");
        locationObj.pathname = u.pathname;
        locationObj.search = u.search;
        locationObj.hash = u.hash;
        locationObj.href = u.href;
      }
      return "pushed";
    },
    replaceState(_state: unknown, _title: string, url?: string) {
      if (url) {
        const u = new URL(url, "https://shop.example.com");
        locationObj.pathname = u.pathname;
        locationObj.search = u.search;
        locationObj.hash = u.hash;
        locationObj.href = u.href;
      }
      return "replaced";
    },
  };

  const docObj = {
    visibilityState: "visible",
    documentElement: { scrollHeight: 2000, clientHeight: 500, scrollTop: 0 },
    body: { scrollHeight: 2000 },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type) ?? [];
      docListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    get cookie() {
      if (opts.throwCookie) throw new Error("Cookie blocked");
      return Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    },
    set cookie(val: string) {
      if (opts.throwCookie) throw new Error("Cookie blocked");
      const [first, ...attrs] = val.split(";");
      const eq = first.indexOf("=");
      if (eq === -1) return;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1);
      if (attrs.some((a) => a.trim().toLowerCase() === "max-age=0")) {
        cookieJar.delete(name);
      } else {
        cookieJar.set(name, value);
      }
    },
  };

  let randIdx = 0;
  const randomVals = opts.randomValues ?? [0.1];

  const winObj: Record<string, unknown> = {
    __FALVEX_BEHAVIOR_CONFIG__: opts.config,
    __FALVEX_BEHAVIOR_CONSENT__: opts.consentGlobal,
    location: locationObj,
    history: historyObj,
    navigator: {
      doNotTrack: opts.dnt ?? null,
      globalPrivacyControl: opts.gpc ?? false,
    },
    localStorage: makeStorage(localStore, opts.throwLocalStorage),
    sessionStorage: makeStorage(sessionStore, opts.throwSessionStorage),
    innerHeight: 500,
    scrollY: 0,
    fetch: origFetch,
    XMLHttpRequest: MockXMLHttpRequest,
    Headers,
    Request,
    URL,
    TextEncoder,
    btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
    crypto: {
      getRandomValues(arr: Uint8Array) {
        for (let i = 0; i < arr.length; i++) arr[i] = (i * 17 + 5) & 0xff;
        return arr;
      },
    },
    setTimeout(fn: () => void) {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, interval: false });
      return id;
    },
    clearTimeout(id: number) {
      activeTimers.delete(id);
    },
    setInterval(fn: () => void) {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, interval: true });
      return id;
    },
    clearInterval(id: number) {
      activeTimers.delete(id);
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
  };

  if (!opts.noCompression) {
    winObj.CompressionStream = globalThis.CompressionStream;
  }

  const mathCopy = Object.create(Math);
  mathCopy.random = () => {
    const v = randomVals[randIdx % randomVals.length];
    randIdx++;
    return v;
  };

  const context = vm.createContext({
    ...winObj,
    window: undefined as unknown,
    document: docObj,
    Math: mathCopy,
    Date,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Promise,
    RegExp,
    Symbol,
    WeakMap,
    Error,
    Uint8Array,
    parseInt,
    isFinite,
  });
  (context as Record<string, unknown>).window = context;
  winObj.window = context;

  function runTracker() {
    vm.runInContext(TRACKER_CODE, context);
  }

  async function triggerFlush() {
    docObj.visibilityState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
    await new Promise((r) => setTimeout(r, 25));
    docObj.visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
    return cookieJar.has(BEHAVIOR_COOKIE_NAME);
  }

  function decodeCookieBatch() {
    const raw = cookieJar.get(BEHAVIOR_COOKIE_NAME);
    if (!raw) return null;
    const gz = Buffer.from(raw, "base64url");
    return JSON.parse(gunzipSync(gz).toString("utf8"));
  }

  return {
    context,
    winObj,
    docObj,
    cookieJar,
    localStore,
    sessionStore,
    listeners,
    docListeners,
    fetchCalls,
    xhrHeaders,
    activeTimers,
    runTracker,
    triggerFlush,
    decodeCookieBatch,
    emitDoc(type: string, ev: unknown) {
      for (const fn of docListeners.get(type) ?? []) fn(ev);
    },
    emitWin(type: string, ev: unknown) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
  };
}

describe("Step 39: tracker.source.js", () => {
  it("16.1 initialization: missing/disabled/excluded config fails closed and repeated init does not double-wrap", () => {
    const envMissing = createMockEnvironment({ config: undefined });
    envMissing.runTracker();
    expect(envMissing.docListeners.size).toBe(0);
    expect(envMissing.fetchCalls.length).toBe(0);

    const envDisabled = createMockEnvironment({
      config: { enabled: false, trackingId: "falvex_test_1", sampleRate: 100 },
    });
    envDisabled.runTracker();
    expect(envDisabled.docListeners.size).toBe(0);

    const envExcluded = createMockEnvironment({
      pathname: "/admin/users",
      config: {
        enabled: true,
        trackingId: "falvex_test_1",
        sampleRate: 100,
        excludedPaths: ["/admin"],
      },
    });
    envExcluded.runTracker();
    // Active for SPA/navigation, but no initial page_view emitted on excluded path
    envExcluded.emitDoc("click", {
      target: { nodeType: 1, tagName: "BUTTON", getAttribute: () => null },
    });
    expect(envExcluded.cookieJar.has(BEHAVIOR_COOKIE_NAME)).toBe(false);

    const envValid = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_test_1", sampleRate: 100 },
    });
    envValid.runTracker();
    const fetchAfterFirst = (envValid.context as { fetch: unknown }).fetch;
    envValid.runTracker();
    expect((envValid.context as { fetch: unknown }).fetch).toBe(
      fetchAfterFirst,
    );
  });

  it("16.2 privacy: DNT, GPC, consent, form/text avoidance, and query/hash stripping", async () => {
    const dntEnv = createMockEnvironment({
      dnt: "1",
      config: { enabled: true, trackingId: "falvex_priv", sampleRate: 100 },
    });
    dntEnv.runTracker();
    expect(dntEnv.docListeners.size).toBe(0);

    const gpcEnv = createMockEnvironment({
      gpc: true,
      config: { enabled: true, trackingId: "falvex_priv", sampleRate: 100 },
    });
    gpcEnv.runTracker();
    expect(gpcEnv.docListeners.size).toBe(0);

    const noConsentEnv = createMockEnvironment({
      config: {
        enabled: true,
        trackingId: "falvex_priv",
        sampleRate: 100,
        requireConsent: true,
      },
    });
    noConsentEnv.runTracker();
    expect(noConsentEnv.docListeners.size).toBe(0);

    const env = createMockEnvironment({
      pathname: "/checkout",
      search: "?secretToken=abc",
      hash: "#password=xyz",
      consentGlobal: true,
      config: {
        enabled: true,
        trackingId: "falvex_priv",
        sampleRate: 100,
        requireConsent: true,
      },
    });
    env.runTracker();

    // Simulate typing in password field and clicking button with sensitive text/aria-label
    let valueAccessed = false;
    const passwordInput = {
      nodeType: 1,
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "password" : null),
      get value() {
        valueAccessed = true;
        return "MySecretPass123";
      },
    };
    env.emitDoc("keydown", { key: "S", code: "KeyS", target: passwordInput });
    env.emitDoc("click", { target: passwordInput });

    const sensitiveBtn = {
      nodeType: 1,
      tagName: "BUTTON",
      innerText: "Pay $500 Now",
      textContent: "Pay $500 Now",
      getAttribute: (name: string) =>
        name === "aria-label"
          ? "Secret Aria"
          : name === "title"
            ? "Secret Title"
            : null,
    };
    env.emitDoc("click", { target: sensitiveBtn });

    await env.triggerFlush();
    expect(valueAccessed).toBe(false);

    const batch = env.decodeCookieBatch();
    const rawJson = JSON.stringify(batch);
    expect(rawJson).not.toContain("MySecretPass123");
    expect(rawJson).not.toContain("Pay $500 Now");
    expect(rawJson).not.toContain("Secret Aria");
    expect(rawJson).not.toContain("Secret Title");
    expect(rawJson).not.toContain("secretToken");
    expect(rawJson).not.toContain("password=xyz");
    expect(rawJson).not.toContain("KeyS");
    expect(batch.events[0].data.path).toBe("/checkout");
    expect(batch.events[1].data.elementLabel).toBe("button");
  });

  it("16.3 sampling: persists once per visitor+trackingId and reuses persisted decision", () => {
    const env = createMockEnvironment({
      randomValues: [0.9], // 90 >= 50 -> false
      config: { enabled: true, trackingId: "falvex_samp", sampleRate: 50 },
    });
    env.runTracker();
    expect(env.localStore.get("__falvex_falvex_samp_sample")).toBe(
      JSON.stringify({ sampled: false }),
    );
    expect(env.docListeners.size).toBe(0);

    // Persisted positive decision remains positive even if sampleRate drops
    const envPos = createMockEnvironment({
      preLocalStorage: {
        __falvex_falvex_samp_sample: JSON.stringify({ sampled: true }),
      },
      config: { enabled: true, trackingId: "falvex_samp", sampleRate: 0 },
    });
    envPos.runTracker();
    expect(envPos.docListeners.size).toBeGreaterThan(0);
  });

  it("16.4 & 16.5 collection: SPA navigation, scroll depth, rage clicks, modality, and dwell", async () => {
    const env = createMockEnvironment({
      pathname: "/home",
      config: {
        enabled: true,
        trackingId: "falvex_col",
        sampleRate: 100,
        collectMouse: true,
      },
    });
    env.runTracker();

    // Touch -> mouse -> keyboard hybrid modality
    env.emitDoc("pointerdown", { pointerType: "touch" });
    env.emitDoc("keydown", {});
    env.emitDoc("pointerdown", { pointerType: "mouse" });
    env.emitDoc("mousemove", {});

    // Rage click (3 rapid clicks on same button)
    const btn = {
      nodeType: 1,
      tagName: "BUTTON",
      getAttribute: () => null,
    };
    env.emitDoc("click", { target: btn });
    env.emitDoc("click", { target: btn });
    env.emitDoc("click", { target: btn });

    // Scroll depth
    (env.context as { scrollY: number }).scrollY = 500; // (500 + 500) / 2000 = 50%
    env.emitWin("scroll", {});
    for (const [id, t] of env.activeTimers.entries()) {
      if (!t.interval) {
        env.activeTimers.delete(id);
        t.fn();
      }
    }

    // SPA pushState preserves return value & records transition + page_view
    const ret = (
      env.context as { history: { pushState: Function } }
    ).history.pushState({}, "", "/pricing?plan=pro#top");
    expect(ret).toBe("pushed");

    await env.triggerFlush();

    const batch = env.decodeCookieBatch();
    expect(batch.version).toBe(BEHAVIOR_PROTOCOL_VERSION);
    expect(batch.trackingId).toBe("falvex_col");
    for (const ev of batch.events) {
      expect(BEHAVIOR_EVENT_TYPE_SET.has(ev.type)).toBe(true);
    }

    const types = batch.events.map((e: { type: string }) => e.type);
    expect(types).toContain("page_view");
    expect(types).toContain("click");
    expect(types).toContain("scroll");
    expect(types).toContain("transition");

    const rageEv = batch.events.find(
      (e: { type: string; data: { rageClick?: boolean } }) =>
        e.type === "click" && e.data.rageClick === true,
    );
    expect(rageEv).toBeTruthy();

    const transEv = batch.events.find(
      (e: { type: string }) => e.type === "transition",
    );
    expect(transEv.data).toEqual({ path: "/pricing", referrerPath: "/home" });
  });

  it("16.6 batch & cookie: gzip+base64url decodable, implicit ack clears prior cookie only, sequence increments", async () => {
    const priorPayload = Buffer.from(
      gzipSync(Buffer.from(JSON.stringify({ version: 1, old: true }))),
    ).toString("base64url");

    const env = createMockEnvironment({
      initialCookie: `other_app_cookie=keepme; ${BEHAVIOR_COOKIE_NAME}=${priorPayload}`,
      config: { enabled: true, trackingId: "falvex_batch", sampleRate: 100 },
    });
    env.runTracker();

    // Prior batch cookie was implicitly acknowledged (deleted), unrelated cookie untouched
    expect(env.cookieJar.has(BEHAVIOR_COOKIE_NAME)).toBe(false);
    expect(env.cookieJar.get("other_app_cookie")).toBe("keepme");

    await env.triggerFlush();
    expect(env.cookieJar.has(BEHAVIOR_COOKIE_NAME)).toBe(true);
    expect(env.localStore.get("__falvex_falvex_batch_seq")).toBe("1");
    const cookieVal = env.cookieJar.get(BEHAVIOR_COOKIE_NAME)!;
    expect(
      Buffer.byteLength(`${BEHAVIOR_COOKIE_NAME}=${cookieVal}`, "utf8"),
    ).toBeLessThanOrEqual(4096);
    expect(JSON.stringify(env.decodeCookieBatch()).length).toBeLessThanOrEqual(
      BEHAVIOR_MAX_PAYLOAD_BYTES,
    );
    expect(env.decodeCookieBatch().events.length).toBeLessThanOrEqual(
      BEHAVIOR_MAX_EVENTS_PER_BATCH,
    );
  });

  it("16.7 fetch/XHR: attaches header to same-origin only and preserves rejection", async () => {
    const env = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_net", sampleRate: 100 },
    });
    env.runTracker();

    const fetchFn = (
      env.context as { fetch: (u: string, i?: unknown) => Promise<unknown> }
    ).fetch;
    await fetchFn("/api/orders", { headers: { "x-custom": "1" } });
    await fetchFn("https://evil.example.com/collect", {
      headers: { "x-custom": "2" },
    });
    await expect(fetchFn("/api/reject")).rejects.toThrow("network down");

    expect(env.fetchCalls[0].headers[BEHAVIOR_HEADER_NAME]).toBe("falvex_net");
    expect(env.fetchCalls[0].headers["x-custom"]).toBe("1");
    expect(env.fetchCalls[1].headers[BEHAVIOR_HEADER_NAME]).toBeUndefined();

    const XHR = (
      env.context as {
        XMLHttpRequest: new () => { open: Function; send: Function };
      }
    ).XMLHttpRequest;
    const x1 = new XHR();
    expect(x1.open("GET", "/api/profile")).toBe("open-ok");
    expect(x1.send()).toBe("send-ok");

    const x2 = new XHR();
    x2.open("POST", "https://thirdparty.example.org/hook");
    x2.send();

    expect(env.xhrHeaders[0].headers[BEHAVIOR_HEADER_NAME]).toBe("falvex_net");
    expect(env.xhrHeaders[1].headers[BEHAVIOR_HEADER_NAME]).toBeUndefined();
  });

  it("16.9 failure isolation: blocked storage, cookie error, and missing CompressionStream do not throw", async () => {
    const env = createMockEnvironment({
      throwLocalStorage: true,
      throwSessionStorage: true,
      throwCookie: true,
      noCompression: true,
      config: { enabled: true, trackingId: "falvex_fail", sampleRate: 100 },
    });

    expect(() => env.runTracker()).not.toThrow();
    await expect(env.triggerFlush()).resolves.toBe(false);

    // Host fetch still succeeds cleanly
    const fetchFn = (
      env.context as { fetch: (u: string) => Promise<{ ok: boolean }> }
    ).fetch;
    const res = await fetchFn("/api/health");
    expect(res.ok).toBe(true);
  });

  it("seq regression: serializes incrementing seq, persists across reloads, handles corrupt values, and keeps seq stable on size trimming", async () => {
    // 1. Fresh start -> seq = 1, second flush -> seq = 2
    const env = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_seq", sampleRate: 100 },
    });
    env.runTracker();
    await env.triggerFlush();
    const b1 = env.decodeCookieBatch();
    expect(b1.seq).toBe(1);
    expect(isValidBehaviorSeq(b1.seq)).toBe(true);

    env.emitDoc("click", {
      target: { nodeType: 1, tagName: "BUTTON", getAttribute: () => null },
    });
    await env.triggerFlush();
    const b2 = env.decodeCookieBatch();
    expect(b2.seq).toBe(2);

    // 2. Simulated reload reuses persisted seq -> seq = 3
    const reloaded = createMockEnvironment({
      preLocalStorage: {
        __falvex_falvex_seq_sample: env.localStore.get("__falvex_falvex_seq_sample")!,
        __falvex_falvex_seq_seq: env.localStore.get("__falvex_falvex_seq_seq")!,
      },
      config: { enabled: true, trackingId: "falvex_seq", sampleRate: 100 },
    });
    reloaded.runTracker();
    await reloaded.triggerFlush();
    expect(reloaded.decodeCookieBatch().seq).toBe(3);

    // 3. Corrupt persisted seq values fall back safely to 1
    for (const badSeq of ["-5", "1.5", "NaN", "12abc"]) {
      const badEnv = createMockEnvironment({
        preLocalStorage: { __falvex_falvex_seqbad_seq: badSeq },
        config: { enabled: true, trackingId: "falvex_seqbad", sampleRate: 100 },
      });
      badEnv.runTracker();
      await badEnv.triggerFlush();
      expect(badEnv.decodeCookieBatch().seq).toBe(1);
    }

    // 4. Cookie-size trimming retries do not increment seq twice for one batch
    const trimEnv = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_trim", sampleRate: 100 },
    });
    trimEnv.runTracker();
    for (let i = 0; i < 60; i++) {
      trimEnv.emitDoc("click", {
        target: {
          nodeType: 1,
          tagName: "BUTTON",
          getAttribute: () => null,
        },
      });
      (
        trimEnv.context as { history: { pushState: Function } }
      ).history.pushState(
        {},
        "",
        `/very-long-unique-path-segment-${i}-${"x".repeat(120)}`,
      );
    }
    await trimEnv.triggerFlush();
    expect(trimEnv.localStore.get("__falvex_falvex_trim_seq")).toBe("1");
    if (trimEnv.cookieJar.has(BEHAVIOR_COOKIE_NAME)) {
      expect(trimEnv.decodeCookieBatch().seq).toBe(1);
    }
  });

  it("modality regression: defaults to unknown and reflects mouse, touch, keyboard, and hybrid transitions", async () => {
    const env = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_mod", sampleRate: 100 },
    });
    env.runTracker();

    // Initial state before any input -> unknown
    await env.triggerFlush();
    const bInit = env.decodeCookieBatch();
    expect(bInit.modality).toBe("unknown");
    expect(isValidBehaviorModality(bInit.modality)).toBe(true);

    // Touch -> modality = touch
    env.emitDoc("pointerdown", { pointerType: "touch" });
    env.emitDoc("click", {
      target: { nodeType: 1, tagName: "BUTTON", getAttribute: () => null },
    });
    await env.triggerFlush();
    expect(env.decodeCookieBatch().modality).toBe("touch");

    // Keyboard -> modality = keyboard (and no key values leaked)
    env.emitDoc("keydown", { key: "SecretChar", code: "KeyS" });
    env.emitDoc("click", {
      target: { nodeType: 1, tagName: "BUTTON", getAttribute: () => null },
    });
    await env.triggerFlush();
    const bKey = env.decodeCookieBatch();
    expect(bKey.modality).toBe("keyboard");
    expect(JSON.stringify(bKey)).not.toContain("SecretChar");

    // Mouse -> modality = mouse
    env.emitDoc("pointerdown", { pointerType: "mouse" });
    env.emitDoc("click", {
      target: { nodeType: 1, tagName: "BUTTON", getAttribute: () => null },
    });
    await env.triggerFlush();
    expect(env.decodeCookieBatch().modality).toBe("mouse");
  });

  it("16.8 decoder compatibility: decoder accepts genuine tracker payload", async () => {
    // Import the decoder to verify it accepts real tracker payloads
    const { decodeBehaviorPayload } =
      await import("../../src/behavior/decoder.js");

    const env = createMockEnvironment({
      config: { enabled: true, trackingId: "falvex_compat", sampleRate: 100 },
    });
    env.runTracker();

    // Generate some events
    env.emitDoc("click", {
      target: {
        tagName: "BUTTON",
        type: "",
        hasAttribute: () => false,
        getAttribute: () => null,
        closest: () => null,
      },
      isTrusted: true,
      clientX: 100,
      clientY: 200,
    });

    await env.triggerFlush();

    // Extract the real cookie value
    const rawCookie = env.cookieJar.get(BEHAVIOR_COOKIE_NAME);
    expect(rawCookie).toBeTruthy();

    // Verify the decoder accepts it
    const result = decodeBehaviorPayload(rawCookie!, { now: Date.now() });
    expect(result.outcome).toBe("valid");

    if (result.outcome === "valid") {
      expect(result.batch.version).toBe(BEHAVIOR_PROTOCOL_VERSION);
      expect(result.batch.trackingId).toBe("falvex_compat");
      expect(result.batch.sessionId).toBeTruthy();
      expect(result.batch.seq).toBeGreaterThan(0);
      expect(["mouse", "touch", "keyboard", "unknown"]).toContain(
        result.batch.modality,
      );
      expect(result.batch.sentAt).toBeTruthy();
      expect(Array.isArray(result.batch.events)).toBe(true);
      expect(result.batch.events.length).toBeGreaterThan(0);
    }
  });
});
