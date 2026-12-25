/**
 * gateway/src/behavior/client/tracker.source.js
 * ==================================================================
 * FALVEX - Browser Behavior Telemetry Tracker
 * ------------------------------------------------------------------
 * Lightweight, privacy-preserving, fail-closed browser tracker aligned
 * with gateway/src/behavior/contract.ts (Step 37) and settings.ts (Step 36).
 *
 * Privacy guarantees:
 *   - Never reads input/textarea/select values, visible text, innerText,
 *     outerText, aria-label, title, placeholder, keyboard keys, or URL
 *     query strings / fragments.
 *   - Respects Do Not Track, Global Privacy Control, and requireConsent
 *     (fail-closed).
 *   - All execution boundaries are isolated so host pages never break.
 * ==================================================================
 */
(function (win, doc) {
  "use strict";

  // Step 37 protocol constants (must match gateway/src/behavior/contract.ts)
  var COOKIE_NAME = "__falvex_tid";
  var HEADER_NAME = "x-falvex-tracking-id";
  var PROTOCOL_VERSION = 1;
  var MAX_PAYLOAD_BYTES = 65536;
  var MAX_EVENTS_PER_BATCH = 100;
  var MAX_PATH_LENGTH = 512;
  var MAX_ELEMENT_LABEL_LENGTH = 200;
  var MAX_TRACKING_ID_LENGTH = 64;
  var MAX_SESSION_ID_LENGTH = 128;
  var MAX_DWELL_MS = 86400000;
  var MAX_SCROLL_DEPTH = 100;

  // Conservative RFC 6265 cookie limit (accounting for attributes overhead)
  var MAX_COOKIE_KV_BYTES = 3800;
  var MAX_ENCODE_ATTEMPTS = 4;
  var COOKIE_MAX_AGE_SEC = 300;

  // Collection tuning bounds
  var MOUSE_THROTTLE_MS = 250;
  var MAX_MOUSE_SAMPLES_PER_PAGE = 50;
  var SCROLL_THROTTLE_MS = 200;
  var INACTIVITY_MS = 30000;
  var RAGE_CLICK_WINDOW_MS = 1000;
  var RAGE_CLICK_THRESHOLD = 3;
  var TOUCH_GHOST_MS = 800;
  var FLUSH_INTERVAL_MS = 5000;

  var TRACKING_ID_RE = /^[A-Za-z0-9_-]+$/;
  var ALLOWED_TAGS = {
    button: true,
    a: true,
    summary: true,
    label: true,
  };
  var ALLOWED_INPUT_TYPES = {
    submit: true,
    button: true,
    reset: true,
    checkbox: true,
    radio: true,
  };
  var ALLOWED_ROLES = {
    button: true,
    link: true,
    menuitem: true,
    tab: true,
    checkbox: true,
    radio: true,
    switch: true,
  };

  var INIT_SYM =
    typeof Symbol === "function" && Symbol.for
      ? Symbol.for("falvex.behavior.tracker.active")
      : "__falvexBehaviorActive";

  if (!win || !doc) return;

  // ------------------------------------------------------------------
  // Helpers (safe against broken/restricted host environments)
  // ------------------------------------------------------------------

  function safeNow() {
    return Date.now();
  }

  function safeIso(ts) {
    try {
      return new Date(ts || safeNow()).toISOString();
    } catch (_) {
      return "1970-01-01T00:00:00.000Z";
    }
  }

  function utf8ByteLength(str) {
    try {
      if (typeof TextEncoder === "function") {
        return new TextEncoder().encode(str).length;
      }
    } catch (_) {
      // fall through
    }
    var bytes = 0;
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  function randomId(len) {
    var chars =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
    var out = "";
    try {
      if (win.crypto && typeof win.crypto.getRandomValues === "function") {
        var arr = new Uint8Array(len);
        win.crypto.getRandomValues(arr);
        for (var i = 0; i < len; i++) {
          out += chars.charAt(arr[i] % chars.length);
        }
        return out;
      }
    } catch (_) {
      // fall back
    }
    for (var j = 0; j < len; j++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  function safeStorageGet(storageName, key) {
    try {
      var st = win[storageName];
      if (!st || typeof st.getItem !== "function") return null;
      return st.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function safeStorageSet(storageName, key, value) {
    try {
      var st = win[storageName];
      if (!st || typeof st.setItem !== "function") return false;
      st.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  }

  function safeStorageRemove(storageName, key) {
    try {
      var st = win[storageName];
      if (!st || typeof st.removeItem !== "function") return false;
      st.removeItem(key);
      return true;
    } catch (_) {
      return false;
    }
  }

  function sanitizePath(raw) {
    try {
      var p = typeof raw === "string" ? raw : "/";
      var qIdx = p.indexOf("?");
      if (qIdx !== -1) p = p.slice(0, qIdx);
      var hIdx = p.indexOf("#");
      if (hIdx !== -1) p = p.slice(0, hIdx);
      p = p.replace(/[\u0000-\u001f\u007f\s]+/g, "");
      if (!p || p.charAt(0) !== "/") p = "/" + p;
      p = p.replace(/\/{2,}/g, "/");
      if (p.length > MAX_PATH_LENGTH) {
        p = p.slice(0, MAX_PATH_LENGTH);
      }
      return p || "/";
    } catch (_) {
      return "/";
    }
  }

  function currentPath() {
    try {
      return sanitizePath(
        win.location && win.location.pathname ? win.location.pathname : "/",
      );
    } catch (_) {
      return "/";
    }
  }

  function isPathExcluded(path, excludedPaths) {
    if (!excludedPaths || !excludedPaths.length) return false;
    for (var i = 0; i < excludedPaths.length; i++) {
      var ex = excludedPaths[i];
      if (typeof ex !== "string" || !ex) continue;
      if (ex === "/") {
        if (path === "/") return true;
        continue;
      }
      var norm = ex.charAt(ex.length - 1) === "/" ? ex.slice(0, -1) : ex;
      if (path === norm || path.indexOf(norm + "/") === 0) {
        return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------------
  // Privacy & Consent Gates (Fail Closed)
  // ------------------------------------------------------------------

  function isOptedOutByBrowser() {
    try {
      var nav = win.navigator || {};
      if (nav.doNotTrack === "1" || nav.doNotTrack === "yes") return true;
      if (win.doNotTrack === "1") return true;
      if (nav.msDoNotTrack === "1") return true;
      if (nav.globalPrivacyControl === true) return true;
    } catch (_) {
      return true;
    }
    return false;
  }

  function hasRequiredConsent(cfg, requireConsent) {
    if (!requireConsent) return true;
    try {
      if (cfg.consentGranted === true) return true;
      if (win.__FALVEX_BEHAVIOR_CONSENT__ === true) return true;
    } catch (_) {
      return false;
    }
    return false;
  }

  // ------------------------------------------------------------------
  // Configuration Parsing (Fail Closed)
  // ------------------------------------------------------------------

  function parseConfig() {
    var raw = null;
    try {
      raw = win.__FALVEX_BEHAVIOR_CONFIG__;
    } catch (_) {
      return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

    var enabled = raw.enabled === true || raw.enableBehaviorTracking === true;
    if (!enabled) return null;

    var trackingId =
      typeof raw.trackingId === "string" ? raw.trackingId.trim() : "";
    if (
      !trackingId ||
      trackingId.length > MAX_TRACKING_ID_LENGTH ||
      !TRACKING_ID_RE.test(trackingId)
    ) {
      return null;
    }

    var rawRate =
      typeof raw.sampleRate === "number"
        ? raw.sampleRate
        : raw.behaviorSampleRate;
    var sampleRate =
      typeof rawRate === "number" &&
      isFinite(rawRate) &&
      rawRate >= 0 &&
      rawRate <= 100
        ? rawRate
        : 0;

    var rawExcluded = Array.isArray(raw.excludedPaths)
      ? raw.excludedPaths
      : Array.isArray(raw.behaviorExcludedPaths)
        ? raw.behaviorExcludedPaths
        : [];
    var excludedPaths = [];
    for (var i = 0; i < rawExcluded.length && excludedPaths.length < 100; i++) {
      var entry = rawExcluded[i];
      if (typeof entry !== "string") continue;
      var trimmed = entry.trim();
      if (
        trimmed.length > 0 &&
        trimmed.length <= 200 &&
        /^\/[^?#\s]*$/.test(trimmed)
      ) {
        excludedPaths.push(trimmed);
      }
    }

    var collectMouse =
      raw.collectMouse === true || raw.behaviorCollectMouse === true;
    var requireConsent =
      raw.requireConsent === true || raw.behaviorRequireConsent === true;
    var useBeacon =
      typeof raw.useBeacon === "boolean"
        ? raw.useBeacon
        : typeof raw.behaviorUseBeacon === "boolean"
          ? raw.behaviorUseBeacon
          : true;

    // Gateway-injected same-origin ingestion path. Only an absolute path is
    // accepted, so the tracker can never be redirected off-origin.
    var submissionEndpoint =
      typeof raw.submissionEndpoint === "string" ? raw.submissionEndpoint : "";
    if (!/^\/[^?#\s]*$/.test(submissionEndpoint)) {
      submissionEndpoint = "";
    }

    return {
      raw: raw,
      trackingId: trackingId,
      sampleRate: sampleRate,
      excludedPaths: excludedPaths,
      collectMouse: collectMouse,
      requireConsent: requireConsent,
      useBeacon: useBeacon,
      submissionEndpoint: submissionEndpoint,
    };
  }

  // ------------------------------------------------------------------
  // Cookie Helpers (Single Behavior Cookie Only)
  // ------------------------------------------------------------------

  function readBehaviorCookie() {
    try {
      var rawCookie = doc.cookie;
      if (!rawCookie || typeof rawCookie !== "string") return null;
      var parts = rawCookie.split(";");
      var target = COOKIE_NAME + "=";
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i].replace(/^\s+/, "");
        if (part.indexOf(target) === 0) {
          return part.slice(target.length);
        }
      }
    } catch (_) {
      // ignore
    }
    return null;
  }

  function isHttpsOrigin() {
    try {
      return !!(win.location && win.location.protocol === "https:");
    } catch (_) {
      return false;
    }
  }

  function deleteBehaviorCookie() {
    try {
      var attrs = "; Path=/; Max-Age=0; SameSite=Lax";
      if (isHttpsOrigin()) attrs += "; Secure";
      doc.cookie = COOKIE_NAME + "=" + attrs;
    } catch (_) {
      // ignore
    }
  }

  function writeBehaviorCookie(encodedValue) {
    try {
      var kvPair = COOKIE_NAME + "=" + encodedValue;
      if (utf8ByteLength(kvPair) > MAX_COOKIE_KV_BYTES) {
        return false;
      }
      var attrs = "; Path=/; Max-Age=" + COOKIE_MAX_AGE_SEC + "; SameSite=Lax";
      if (isHttpsOrigin()) attrs += "; Secure";
      doc.cookie = kvPair + attrs;
      return true;
    } catch (_) {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Compression (Standard gzip + base64url via CompressionStream)
  // ------------------------------------------------------------------

  function bytesToBase64Url(bytes) {
    var binary = "";
    for (var i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return win
      .btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  function compressGzipBase64Url(jsonStr) {
    try {
      if (
        typeof CompressionStream !== "function" ||
        typeof TextEncoder !== "function" ||
        typeof win.btoa !== "function"
      ) {
        return Promise.resolve(null);
      }

      var inputBytes = new TextEncoder().encode(jsonStr);
      if (inputBytes.length > MAX_PAYLOAD_BYTES) {
        return Promise.resolve(null);
      }

      var cs = new CompressionStream("gzip");
      var writer = cs.writable.getWriter();
      var writePromise = writer.write(inputBytes).then(function () {
        return writer.close();
      });

      var reader = cs.readable.getReader();
      var chunks = [];
      var totalLen = 0;

      function readAll() {
        return reader.read().then(function (result) {
          if (result.done) {
            var out = new Uint8Array(totalLen);
            var offset = 0;
            for (var i = 0; i < chunks.length; i++) {
              out.set(chunks[i], offset);
              offset += chunks[i].length;
            }
            return bytesToBase64Url(out);
          }
          if (result.value) {
            chunks.push(result.value);
            totalLen += result.value.length;
          }
          return readAll();
        });
      }

      return Promise.all([writePromise, readAll()]).then(
        function (results) {
          return results[1];
        },
        function () {
          return null;
        },
      );
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  // ------------------------------------------------------------------
  // Stop / Cleanup Gates & Guards
  // ------------------------------------------------------------------

  if (win[INIT_SYM]) return;

  if (isOptedOutByBrowser()) return;

  var cfg = parseConfig();
  if (!cfg) return;

  if (!hasRequiredConsent(cfg.raw, cfg.requireConsent)) return;

  var trackingKeyPrefix = "__falvex_" + cfg.trackingId;
  var stopStorageKey = trackingKeyPrefix + "_stopped";
  if (safeStorageGet("sessionStorage", stopStorageKey) === "1") {
    return;
  }

  // ------------------------------------------------------------------
  // Sampling Decision (Once Per Visitor, Isolated by trackingId)
  // ------------------------------------------------------------------

  var sampleStorageKey = trackingKeyPrefix + "_sample";
  var isSampled = false;
  var storedSampleRaw = safeStorageGet("localStorage", sampleStorageKey);

  if (storedSampleRaw !== null) {
    try {
      var parsedSample = JSON.parse(storedSampleRaw);
      if (parsedSample && typeof parsedSample.sampled === "boolean") {
        isSampled = parsedSample.sampled;
      } else {
        isSampled = Math.random() * 100 < cfg.sampleRate;
        safeStorageSet(
          "localStorage",
          sampleStorageKey,
          JSON.stringify({ sampled: isSampled }),
        );
      }
    } catch (_) {
      isSampled = Math.random() * 100 < cfg.sampleRate;
      safeStorageSet(
        "localStorage",
        sampleStorageKey,
        JSON.stringify({ sampled: isSampled }),
      );
    }
  } else {
    isSampled = cfg.sampleRate > 0 && Math.random() * 100 < cfg.sampleRate;
    safeStorageSet(
      "localStorage",
      sampleStorageKey,
      JSON.stringify({ sampled: isSampled }),
    );
  }

  if (!isSampled) return;

  // ------------------------------------------------------------------
  // Implicit Acknowledgment (Inspect & clear prior batch BEFORE new writes)
  // ------------------------------------------------------------------

  var priorCookie = readBehaviorCookie();
  if (priorCookie !== null) {
    deleteBehaviorCookie();
  }

  // ------------------------------------------------------------------
  // Session & Sequence State
  // ------------------------------------------------------------------

  var sessionStorageKey = trackingKeyPrefix + "_session";
  var sessionId = safeStorageGet("sessionStorage", sessionStorageKey);
  if (
    !sessionId ||
    typeof sessionId !== "string" ||
    sessionId.length > MAX_SESSION_ID_LENGTH
  ) {
    sessionId = randomId(24);
    safeStorageSet("sessionStorage", sessionStorageKey, sessionId);
  }

  var seqStorageKey = trackingKeyPrefix + "_seq";
  function nextBatchSeq() {
    var rawSeq = safeStorageGet("localStorage", seqStorageKey);
    var current = 0;
    if (rawSeq !== null && /^\d+$/.test(rawSeq)) {
      var parsed = Number(rawSeq);
      if (isFinite(parsed) && parsed >= 0 && parsed < Number.MAX_SAFE_INTEGER) {
        current = parsed;
      }
    }
    var next = current + 1;
    safeStorageSet("localStorage", seqStorageKey, String(next));
    return next;
  }

  // Mark active after all privacy/sampling gates pass
  try {
    Object.defineProperty(win, INIT_SYM, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch (_) {
    win[INIT_SYM] = true;
  }

  // ------------------------------------------------------------------
  // Mutable Runtime State (Bounded)
  // ------------------------------------------------------------------

  var stopped = false;
  var activePath = currentPath();
  var activeExcluded = isPathExcluded(activePath, cfg.excludedPaths);
  var eventBuffer = [];
  var inputModality = "unknown";
  var lastTouchAt = 0;
  var lastMouseSampleAt = 0;
  var mouseSamplesThisPage = 0;
  var maxScrollDepth = 0;
  var scrollTimer = null;
  var inactivityTimer = null;
  var flushTimer = null;
  var longPauseEmittedForSpell = false;
  var visibleAccumulatedMs = 0;
  var visibleStartedAt = doc.visibilityState === "hidden" ? 0 : safeNow();
  var flushInFlight = false;

  // Rage-click in-memory reference (no selector, no DOM persistence)
  var lastClickTargetRef = null;
  var lastClickTimes = [];

  var cleanupFns = [];

  // ------------------------------------------------------------------
  // Event Queue (Bounded & Validated)
  // ------------------------------------------------------------------

  function isValidEvent(ev) {
    if (!ev || typeof ev !== "object") return false;
    if (
      ev.type !== "page_view" &&
      ev.type !== "transition" &&
      ev.type !== "click" &&
      ev.type !== "scroll" &&
      ev.type !== "session_heartbeat"
    ) {
      return false;
    }
    if (!ev.data || typeof ev.data.path !== "string" || !ev.data.path) {
      return false;
    }
    return true;
  }

  function trimBufferForCapacity() {
    while (eventBuffer.length >= MAX_EVENTS_PER_BATCH) {
      var dropIdx = -1;
      for (var i = 0; i < eventBuffer.length; i++) {
        var t = eventBuffer[i].type;
        if (t === "scroll" || t === "session_heartbeat") {
          dropIdx = i;
          break;
        }
      }
      if (dropIdx === -1) dropIdx = 0;
      eventBuffer.splice(dropIdx, 1);
    }
  }

  function pushEvent(type, data) {
    if (stopped || isOptedOutByBrowser()) return;
    if (!data || typeof data.path !== "string") return;
    if (isPathExcluded(data.path, cfg.excludedPaths)) return;

    var ev = {
      type: type,
      timestamp: safeIso(safeNow()),
      data: data,
    };

    if (!isValidEvent(ev)) return;
    trimBufferForCapacity();
    eventBuffer.push(ev);
  }

  // ------------------------------------------------------------------
  // Dwell Time & Inactivity Helpers
  // ------------------------------------------------------------------

  function getCurrentVisibleDwellMs() {
    var total = visibleAccumulatedMs;
    if (visibleStartedAt > 0 && doc.visibilityState !== "hidden") {
      var delta = safeNow() - visibleStartedAt;
      if (delta > 0) total += delta;
    }
    if (total < 0) return 0;
    if (total > MAX_DWELL_MS) return MAX_DWELL_MS;
    return Math.round(total);
  }

  function resetPageTrackingState(newPath) {
    activePath = newPath;
    activeExcluded = isPathExcluded(newPath, cfg.excludedPaths);
    maxScrollDepth = 0;
    mouseSamplesThisPage = 0;
    visibleAccumulatedMs = 0;
    visibleStartedAt = doc.visibilityState === "hidden" ? 0 : safeNow();
    lastClickTargetRef = null;
    lastClickTimes = [];
    if (scrollTimer !== null) {
      win.clearTimeout(scrollTimer);
      scrollTimer = null;
    }
  }

  function scheduleInactivityTimer() {
    if (stopped || activeExcluded || doc.visibilityState === "hidden") return;
    if (inactivityTimer !== null) {
      win.clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    inactivityTimer = win.setTimeout(function () {
      inactivityTimer = null;
      if (
        stopped ||
        activeExcluded ||
        doc.visibilityState === "hidden" ||
        longPauseEmittedForSpell
      ) {
        return;
      }
      longPauseEmittedForSpell = true;
      pushEvent("session_heartbeat", {
        path: activePath,
        longPause: true,
      });
    }, INACTIVITY_MS);
  }

  function notePermittedActivity() {
    if (stopped || activeExcluded) return;
    longPauseEmittedForSpell = false;
    scheduleInactivityTimer();
  }

  // ------------------------------------------------------------------
  // Generic Element Labeling (Privacy-Safe Allowlist Only)
  // ------------------------------------------------------------------

  function resolveSafeElementLabel(target) {
    try {
      var node = target;
      var depth = 0;
      while (node && depth < 4) {
        if (node.nodeType === 1 && typeof node.tagName === "string") {
          var tag = node.tagName.toLowerCase();
          var roleAttr =
            typeof node.getAttribute === "function"
              ? node.getAttribute("role")
              : null;
          var role =
            typeof roleAttr === "string" && ALLOWED_ROLES[roleAttr]
              ? roleAttr
              : null;

          if (tag === "input") {
            var inputType =
              typeof node.getAttribute === "function"
                ? (node.getAttribute("type") || "").toLowerCase()
                : "";
            if (ALLOWED_INPUT_TYPES[inputType]) {
              return { node: node, label: "input:" + inputType };
            }
          } else if (ALLOWED_TAGS[tag]) {
            var lbl = role ? tag + "[role=" + role + "]" : tag;
            if (lbl.length > MAX_ELEMENT_LABEL_LENGTH) {
              lbl = lbl.slice(0, MAX_ELEMENT_LABEL_LENGTH);
            }
            return { node: node, label: lbl };
          } else if (role) {
            var roleLabel = tag + "[role=" + role + "]";
            if (roleLabel.length > MAX_ELEMENT_LABEL_LENGTH) {
              roleLabel = roleLabel.slice(0, MAX_ELEMENT_LABEL_LENGTH);
            }
            return { node: node, label: roleLabel };
          }
        }
        node = node.parentNode;
        depth++;
      }
    } catch (_) {
      // ignore
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Batch Serialization, Bounded Cookie Writing & Flush
  // ------------------------------------------------------------------

  function buildCandidateEventsForTrim(sourceEvents) {
    var copy = sourceEvents.slice();
    // Drop lowest-priority events first
    for (var i = 0; i < copy.length; i++) {
      if (copy[i].type === "scroll" || copy[i].type === "session_heartbeat") {
        copy.splice(i, 1);
        return copy;
      }
    }
    copy.shift();
    return copy;
  }

  // ------------------------------------------------------------------
  // Explicit batch submission (complements the cookie transport)
  // ------------------------------------------------------------------
  // The cookie can only ever carry ONE batch at a time: a later flush
  // overwrites it, and a batch written on page exit is lost when no further
  // same-origin request is made. Every batch therefore also goes to the
  // Gateway's existing ingestion endpoint, which the Gateway already injects
  // into this config as `submissionEndpoint`.
  //
  // A string body makes sendBeacon use `text/plain;charset=UTF-8`, which
  // avoids a CORS preflight and matches the Gateway's content-type gate.
  // The batch keeps the SAME `seq`, and the Gateway's dedup key is derived
  // from (serverId, visitorId, seq), so a batch that reaches the Gateway by
  // both transports is aggregated exactly once.
  function submitBatch(encoded) {
    if (!cfg.useBeacon || !cfg.submissionEndpoint) return false;
    try {
      var nav = win.navigator;
      if (!nav || typeof nav.sendBeacon !== "function") return false;
      return nav.sendBeacon(cfg.submissionEndpoint, encoded) === true;
    } catch (_) {
      return false;
    }
  }

  function flushBatch() {
    if (stopped || flushInFlight || eventBuffer.length === 0) {
      return Promise.resolve(false);
    }
    if (isOptedOutByBrowser()) {
      stopAllTracking();
      return Promise.resolve(false);
    }

    flushInFlight = true;
    var snapshot = eventBuffer.splice(0, MAX_EVENTS_PER_BATCH);
    var batchSeq = nextBatchSeq();

    var candidate = snapshot;
    var attempt = 0;

    function tryEncodeAndStore() {
      if (stopped || candidate.length === 0) {
        flushInFlight = false;
        return Promise.resolve(false);
      }

      var payload = {
        version: PROTOCOL_VERSION,
        trackingId: cfg.trackingId,
        sessionId: sessionId,
        seq: batchSeq,
        modality: inputModality,
        sentAt: safeIso(safeNow()),
        events: candidate,
      };

      var jsonStr;
      try {
        jsonStr = JSON.stringify(payload);
      } catch (_) {
        flushInFlight = false;
        return Promise.resolve(false);
      }

      return compressGzipBase64Url(jsonStr).then(function (encoded) {
        if (stopped || !encoded) {
          flushInFlight = false;
          return false;
        }

        if (
          utf8ByteLength(COOKIE_NAME + "=" + encoded) <= MAX_COOKIE_KV_BYTES
        ) {
          // Prefer explicit submission. It delivers this batch independently,
          // so it cannot be overwritten by a later flush and cannot be lost
          // when the visitor leaves without another same-origin request.
          // The cookie remains the fallback for browsers without sendBeacon
          // and for an explicitly disabled beacon policy.
          if (submitBatch(encoded)) {
            flushInFlight = false;
            return true;
          }

          var wrote = writeBehaviorCookie(encoded);
          flushInFlight = false;
          return wrote;
        }

        attempt++;
        if (attempt >= MAX_ENCODE_ATTEMPTS || candidate.length <= 1) {
          flushInFlight = false;
          return false;
        }

        candidate = buildCandidateEventsForTrim(candidate);
        return tryEncodeAndStore();
      });
    }

    return tryEncodeAndStore().then(
      function (ok) {
        return ok;
      },
      function () {
        flushInFlight = false;
        return false;
      },
    );
  }

  // ------------------------------------------------------------------
  // Event Listeners (Bounded, Passive, Privacy-Safe)
  // ------------------------------------------------------------------

  function addSafeListener(target, type, handler, opts) {
    try {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, handler, opts);
      cleanupFns.push(function () {
        try {
          target.removeEventListener(type, handler, opts);
        } catch (_) {
          // ignore
        }
      });
    } catch (_) {
      // ignore
    }
  }

  // 1) Input modality & sampled mouse / touch / keyboard metadata
  addSafeListener(
    doc,
    "pointerdown",
    function (e) {
      try {
        if (!e || stopped) return;
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          inputModality = "touch";
          lastTouchAt = safeNow();
        } else if (e.pointerType === "mouse") {
          inputModality = "mouse";
        }
        notePermittedActivity();
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  addSafeListener(
    doc,
    "touchstart",
    function () {
      try {
        if (stopped) return;
        inputModality = "touch";
        lastTouchAt = safeNow();
        notePermittedActivity();
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  addSafeListener(
    doc,
    "mousemove",
    function () {
      try {
        if (stopped || activeExcluded) return;
        var now = safeNow();
        if (now - lastTouchAt < TOUCH_GHOST_MS) return;
        inputModality = "mouse";
        notePermittedActivity();

        if (!cfg.collectMouse) return;
        if (mouseSamplesThisPage >= MAX_MOUSE_SAMPLES_PER_PAGE) return;
        if (now - lastMouseSampleAt < MOUSE_THROTTLE_MS) return;
        lastMouseSampleAt = now;
        mouseSamplesThisPage++;
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  addSafeListener(
    doc,
    "keydown",
    function (e) {
      try {
        if (stopped) return;
        if (e && e.isComposing) return;
        // Metadata-only: never access e.key, e.code, or target.value
        inputModality = "keyboard";
        notePermittedActivity();
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  // 2) Generic click & rage-click detection
  addSafeListener(
    doc,
    "click",
    function (e) {
      try {
        if (stopped || activeExcluded || !e) return;
        notePermittedActivity();

        var resolved = resolveSafeElementLabel(e.target);
        if (!resolved) return;

        var now = safeNow();
        if (lastClickTargetRef === resolved.node) {
          var recent = [];
          for (var i = 0; i < lastClickTimes.length; i++) {
            if (now - lastClickTimes[i] <= RAGE_CLICK_WINDOW_MS) {
              recent.push(lastClickTimes[i]);
            }
          }
          recent.push(now);
          lastClickTimes = recent;
        } else {
          lastClickTargetRef = resolved.node;
          lastClickTimes = [now];
        }

        var isRage = lastClickTimes.length >= RAGE_CLICK_THRESHOLD;
        var clickData = {
          path: activePath,
          elementLabel: resolved.label,
        };
        if (isRage) clickData.rageClick = true;

        pushEvent("click", clickData);
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  // 3) Throttled scroll depth (0..100, monotonic per page)
  function measureScrollDepth() {
    try {
      if (stopped || activeExcluded) return;
      var root = doc.documentElement || doc.body;
      if (!root) return;
      var scrollHeight = Math.max(
        root.scrollHeight || 0,
        doc.body ? doc.body.scrollHeight || 0 : 0,
      );
      var innerHeight = win.innerHeight || root.clientHeight || 0;
      var scrollY =
        typeof win.scrollY === "number"
          ? win.scrollY
          : typeof win.pageYOffset === "number"
            ? win.pageYOffset
            : root.scrollTop || 0;

      if (scrollHeight <= innerHeight || scrollHeight <= 0) return;
      var pct = Math.round(((scrollY + innerHeight) / scrollHeight) * 100);
      if (pct < 0) pct = 0;
      if (pct > MAX_SCROLL_DEPTH) pct = MAX_SCROLL_DEPTH;

      if (pct > maxScrollDepth) {
        maxScrollDepth = pct;
        pushEvent("scroll", {
          path: activePath,
          scrollDepth: maxScrollDepth,
        });
      }
    } catch (_) {
      // ignore
    }
  }

  addSafeListener(
    win,
    "scroll",
    function () {
      try {
        if (stopped || activeExcluded) return;
        notePermittedActivity();
        if (scrollTimer !== null) return;
        scrollTimer = win.setTimeout(function () {
          scrollTimer = null;
          measureScrollDepth();
        }, SCROLL_THROTTLE_MS);
      } catch (_) {
        // ignore
      }
    },
    { passive: true },
  );

  // 4) Page dwell & SPA navigation
  function handlePathChange() {
    try {
      if (stopped) return;
      var nextPath = currentPath();
      if (nextPath === activePath) return;

      var prevPath = activePath;
      var prevExcluded = activeExcluded;
      var dwellMs = getCurrentVisibleDwellMs();

      if (!prevExcluded && dwellMs > 0) {
        pushEvent("session_heartbeat", {
          path: prevPath,
          dwellMs: dwellMs,
          isExit: true,
        });
      }

      resetPageTrackingState(nextPath);

      if (!activeExcluded) {
        if (!prevExcluded) {
          pushEvent("transition", {
            path: nextPath,
            referrerPath: prevPath,
          });
        }
        pushEvent("page_view", {
          path: nextPath,
        });
        scheduleInactivityTimer();
      }
    } catch (_) {
      // ignore
    }
  }

  try {
    if (win.history && typeof win.history.pushState === "function") {
      var origPushState = win.history.pushState;
      win.history.pushState = function () {
        var ret = origPushState.apply(this, arguments);
        try {
          handlePathChange();
        } catch (_) {
          // ignore
        }
        return ret;
      };
      cleanupFns.push(function () {
        try {
          win.history.pushState = origPushState;
        } catch (_) {
          // ignore
        }
      });
    }

    if (win.history && typeof win.history.replaceState === "function") {
      var origReplaceState = win.history.replaceState;
      win.history.replaceState = function () {
        var ret = origReplaceState.apply(this, arguments);
        try {
          handlePathChange();
        } catch (_) {
          // ignore
        }
        return ret;
      };
      cleanupFns.push(function () {
        try {
          win.history.replaceState = origReplaceState;
        } catch (_) {
          // ignore
        }
      });
    }
  } catch (_) {
    // ignore
  }

  addSafeListener(win, "popstate", handlePathChange, false);

  addSafeListener(
    doc,
    "visibilitychange",
    function () {
      try {
        if (stopped) return;
        if (doc.visibilityState === "hidden") {
          if (visibleStartedAt > 0) {
            visibleAccumulatedMs += Math.max(0, safeNow() - visibleStartedAt);
            visibleStartedAt = 0;
          }
          if (inactivityTimer !== null) {
            win.clearTimeout(inactivityTimer);
            inactivityTimer = null;
          }
          var dwell = getCurrentVisibleDwellMs();
          if (!activeExcluded && dwell > 0) {
            pushEvent("session_heartbeat", {
              path: activePath,
              dwellMs: dwell,
            });
          }
          void flushBatch();
        } else {
          visibleStartedAt = safeNow();
          scheduleInactivityTimer();
        }
      } catch (_) {
        // ignore
      }
    },
    false,
  );

  addSafeListener(
    win,
    "pagehide",
    function () {
      try {
        if (stopped) return;
        var dwell = getCurrentVisibleDwellMs();
        if (!activeExcluded && dwell > 0) {
          pushEvent("session_heartbeat", {
            path: activePath,
            dwellMs: dwell,
            isExit: true,
          });
        }
        void flushBatch();
      } catch (_) {
        // ignore
      }
    },
    false,
  );

  // ------------------------------------------------------------------
  // Same-Origin Fetch & XHR Header Injection (x-falvex-tracking-id)
  // ------------------------------------------------------------------

  function isSameOriginHttpUrl(rawUrl) {
    try {
      if (!win.location || !win.location.origin) return false;
      var parsed = new URL(String(rawUrl), win.location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      return parsed.origin === win.location.origin;
    } catch (_) {
      return false;
    }
  }

  var FETCH_SYM =
    typeof Symbol === "function" && Symbol.for
      ? Symbol.for("falvex.behavior.fetch.wrapped")
      : "__falvexFetchWrapped";

  try {
    if (typeof win.fetch === "function" && !win.fetch[FETCH_SYM]) {
      var origFetch = win.fetch;
      var wrappedFetch = function (input, init) {
        if (stopped || isOptedOutByBrowser()) {
          return origFetch.apply(this, arguments);
        }
        try {
          var targetUrl =
            typeof input === "string"
              ? input
              : input && typeof input.url === "string"
                ? input.url
                : String(input);

          if (!isSameOriginHttpUrl(targetUrl)) {
            return origFetch.apply(this, arguments);
          }

          var mergedHeaders = new Headers(
            (init && init.headers) ||
              (input && typeof input === "object" && input.headers
                ? input.headers
                : undefined),
          );
          if (!mergedHeaders.has(HEADER_NAME)) {
            mergedHeaders.set(HEADER_NAME, cfg.trackingId);
          }

          if (
            input &&
            typeof input === "object" &&
            typeof Request === "function" &&
            input instanceof Request
          ) {
            var reqInit = init ? Object.assign({}, init) : {};
            reqInit.headers = mergedHeaders;
            var nextReq = new Request(input, reqInit);
            return origFetch.call(this, nextReq);
          }

          var nextInit = init ? Object.assign({}, init) : {};
          nextInit.headers = mergedHeaders;
          return origFetch.call(this, input, nextInit);
        } catch (_) {
          return origFetch.apply(this, arguments);
        }
      };

      try {
        Object.defineProperty(wrappedFetch, FETCH_SYM, {
          value: true,
          enumerable: false,
        });
      } catch (_) {
        wrappedFetch[FETCH_SYM] = true;
      }

      win.fetch = wrappedFetch;
      cleanupFns.push(function () {
        try {
          win.fetch = origFetch;
        } catch (_) {
          // ignore
        }
      });
    }
  } catch (_) {
    // ignore
  }

  var XHR_SYM =
    typeof Symbol === "function" && Symbol.for
      ? Symbol.for("falvex.behavior.xhr.wrapped")
      : "__falvexXhrWrapped";

  try {
    if (
      typeof win.XMLHttpRequest === "function" &&
      win.XMLHttpRequest.prototype &&
      !win.XMLHttpRequest.prototype[XHR_SYM]
    ) {
      var xhrProto = win.XMLHttpRequest.prototype;
      var origOpen = xhrProto.open;
      var origSend = xhrProto.send;
      var xhrUrls = typeof WeakMap === "function" ? new WeakMap() : null;

      xhrProto.open = function (_method, url) {
        try {
          if (xhrUrls) xhrUrls.set(this, url);
        } catch (_) {
          // ignore
        }
        return origOpen.apply(this, arguments);
      };

      xhrProto.send = function () {
        if (!stopped && !isOptedOutByBrowser()) {
          try {
            var url = xhrUrls ? xhrUrls.get(this) : null;
            if (url && isSameOriginHttpUrl(url)) {
              this.setRequestHeader(HEADER_NAME, cfg.trackingId);
            }
          } catch (_) {
            // ignore
          }
        }
        return origSend.apply(this, arguments);
      };

      try {
        Object.defineProperty(xhrProto, XHR_SYM, {
          value: true,
          enumerable: false,
        });
      } catch (_) {
        xhrProto[XHR_SYM] = true;
      }

      cleanupFns.push(function () {
        try {
          xhrProto.open = origOpen;
          xhrProto.send = origSend;
          delete xhrProto[XHR_SYM];
        } catch (_) {
          // ignore
        }
      });
    }
  } catch (_) {
    // ignore
  }

  // ------------------------------------------------------------------
  // Stop / Disable Operation (Idempotent)
  // ------------------------------------------------------------------

  function stopAllTracking() {
    if (stopped) return;
    stopped = true;
    safeStorageSet("sessionStorage", stopStorageKey, "1");
    safeStorageRemove("localStorage", sampleStorageKey);
    safeStorageRemove("localStorage", seqStorageKey);
    safeStorageRemove("sessionStorage", sessionStorageKey);
    deleteBehaviorCookie();

    eventBuffer.length = 0;
    lastClickTargetRef = null;
    lastClickTimes = [];

    if (scrollTimer !== null) {
      win.clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    if (inactivityTimer !== null) {
      win.clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    if (flushTimer !== null) {
      win.clearInterval(flushTimer);
      flushTimer = null;
    }

    for (var i = 0; i < cleanupFns.length; i++) {
      try {
        cleanupFns[i]();
      } catch (_) {
        // ignore
      }
    }
    cleanupFns.length = 0;

    try {
      delete win[INIT_SYM];
    } catch (_) {
      win[INIT_SYM] = false;
    }
  }

  // ------------------------------------------------------------------
  // Initial Page View & Periodic Flush Timer
  // ------------------------------------------------------------------

  if (!activeExcluded) {
    pushEvent("page_view", {
      path: activePath,
      isEntry: true,
    });
    scheduleInactivityTimer();
  }

  flushTimer = win.setInterval(function () {
    void flushBatch();
  }, FLUSH_INTERVAL_MS);
})(
  typeof window !== "undefined" ? window : null,
  typeof document !== "undefined" ? document : null,
);
