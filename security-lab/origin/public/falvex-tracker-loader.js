// security-lab/origin/public/falvex-tracker-loader.js
// Lab fixture only — simulates how a real customer site integrates the
// FALVEX behavior tracker: a <meta name="falvex-tracking-id"> in <head> plus a
// tracking script served by the protected site.
//
// Design rules for this fixture:
// - Never hardcode a tracking id; read it from the page meta tag that the
//   lab origin keeps in sync with the currently provisioned server.
// - Never assume the tracker is on the same origin: an optional
//   <meta name="falvex-tracker-base" content="https://public.example"> (or
//   window.FALVEX_TRACKER_BASE) can point at the configured public endpoint.
//   Without it, resolve against the current document origin, never localhost.
// - Inject at most one tracker script per page, even if the loader is loaded
//   twice, and surface load failures without breaking the storefront.
// No production/frontend application code is involved.
(function () {
  "use strict";

  if (window.__FALVEX_TRACKER_LOADER__) return;
  window.__FALVEX_TRACKER_LOADER__ = { version: 1, injected: false, trackingId: null };

  var SCRIPT_PATH_PREFIX = "/_falvex/behavior/script/";
  var TRACKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

  function readMeta(name) {
    var el = document.querySelector('meta[name="' + name + '"]');
    if (!el) return "";
    return String(el.getAttribute("content") || "").trim();
  }

  function resolveTrackerUrl(trackingId) {
    var base =
      readMeta("falvex-tracker-base") ||
      (document.documentElement && document.documentElement.getAttribute("data-falvex-tracker-base")) ||
      (typeof window.FALVEX_TRACKER_BASE === "string" ? window.FALVEX_TRACKER_BASE : "");
    var relative = SCRIPT_PATH_PREFIX + encodeURIComponent(trackingId);
    if (base) {
      try {
        return new URL(relative, base).href;
      } catch (err) {
        // Fall through to the document-relative URL below.
      }
    }
    return relative;
  }

  function hasExistingTracker() {
    if (document.querySelector("script[data-falvex-tracker]")) return true;
    if (window.__FALVEX_BEHAVIOR_CONFIG__) return true;
    var scripts = document.querySelectorAll("script[src]");
    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].getAttribute("src") || "";
      if (src.indexOf(SCRIPT_PATH_PREFIX) !== -1) return true;
    }
    return false;
  }

  function reportError(reason) {
    window.__FALVEX_TRACKER_LOAD_ERROR__ = reason;
    try {
      document.dispatchEvent(
        new CustomEvent("falvex:tracker-error", { detail: { reason: String(reason) } }),
      );
    } catch (err) {
      // CustomEvent is unavailable in very old browsers; failure is non-fatal.
    }
  }

  var trackingId = readMeta("falvex-tracking-id");
  if (!trackingId) {
    // No tracking id configured for this page: stay silent, do not guess one.
    return;
  }
  if (!TRACKING_ID_PATTERN.test(trackingId)) {
    reportError("invalid_tracking_id");
    return;
  }
  if (hasExistingTracker()) return;

  var loaderState = window.__FALVEX_TRACKER_LOADER__;
  loaderState.injected = true;
  loaderState.trackingId = trackingId;

  var script = document.createElement("script");
  script.src = resolveTrackerUrl(trackingId);
  script.async = true;
  script.setAttribute("data-falvex-tracker", "1");
  script.setAttribute("data-falvex-tracking-id", trackingId);
  script.addEventListener("load", function () {
    script.setAttribute("data-falvex-tracker-loaded", "1");
    try {
      document.dispatchEvent(new CustomEvent("falvex:tracker-loaded"));
    } catch (err) {
      // Non-fatal.
    }
  });
  script.addEventListener("error", function () {
    script.setAttribute("data-falvex-tracker-error", "1");
    reportError("tracker_script_load_failed");
  });

  var target = document.head || document.documentElement;
  if (target) target.appendChild(script);
})();
