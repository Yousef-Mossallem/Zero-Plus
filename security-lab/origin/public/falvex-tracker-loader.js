// security-lab/origin/public/zp-tracker-loader.js
// Lab fixture only — simulates how a real customer site integrates the
// Zero Plus behavior tracker: a <meta name="zp-tracking-id"> in <head> plus a
// tracking script served by the protected site.
//
// Design rules for this fixture:
// - Never hardcode a tracking id; read it from the page meta tag that the
//   lab origin keeps in sync with the currently provisioned server.
// - Never assume the tracker is on the same origin: an optional
//   <meta name="zp-tracker-base" content="https://public.example"> (or
//   window.ZP_TRACKER_BASE) can point at the configured public endpoint.
//   Without it, resolve against the current document origin, never localhost.
// - Inject at most one tracker script per page, even if the loader is loaded
//   twice, and surface load failures without breaking the storefront.
// No production/frontend application code is involved.
(function () {
  "use strict";

  if (window.__ZP_TRACKER_LOADER__) return;
  window.__ZP_TRACKER_LOADER__ = { version: 1, injected: false, trackingId: null };

  var SCRIPT_PATH_PREFIX = "/_zp/behavior/script/";
  var TRACKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

  function readMeta(name) {
    var el = document.querySelector('meta[name="' + name + '"]');
    if (!el) return "";
    return String(el.getAttribute("content") || "").trim();
  }

  function resolveTrackerUrl(trackingId) {
    var base =
      readMeta("zp-tracker-base") ||
      (document.documentElement && document.documentElement.getAttribute("data-zp-tracker-base")) ||
      (typeof window.ZP_TRACKER_BASE === "string" ? window.ZP_TRACKER_BASE : "");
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
    if (document.querySelector("script[data-zp-tracker]")) return true;
    if (window.__ZP_BEHAVIOR_CONFIG__) return true;
    var scripts = document.querySelectorAll("script[src]");
    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].getAttribute("src") || "";
      if (src.indexOf(SCRIPT_PATH_PREFIX) !== -1) return true;
    }
    return false;
  }

  function reportError(reason) {
    window.__ZP_TRACKER_LOAD_ERROR__ = reason;
    try {
      document.dispatchEvent(
        new CustomEvent("zp:tracker-error", { detail: { reason: String(reason) } }),
      );
    } catch (err) {
      // CustomEvent is unavailable in very old browsers; failure is non-fatal.
    }
  }

  var trackingId = readMeta("zp-tracking-id");
  if (!trackingId) {
    // No tracking id configured for this page: stay silent, do not guess one.
    return;
  }
  if (!TRACKING_ID_PATTERN.test(trackingId)) {
    reportError("invalid_tracking_id");
    return;
  }
  if (hasExistingTracker()) return;

  var loaderState = window.__ZP_TRACKER_LOADER__;
  loaderState.injected = true;
  loaderState.trackingId = trackingId;

  var script = document.createElement("script");
  script.src = resolveTrackerUrl(trackingId);
  script.async = true;
  script.setAttribute("data-zp-tracker", "1");
  script.setAttribute("data-zp-tracking-id", trackingId);
  script.addEventListener("load", function () {
    script.setAttribute("data-zp-tracker-loaded", "1");
    try {
      document.dispatchEvent(new CustomEvent("zp:tracker-loaded"));
    } catch (err) {
      // Non-fatal.
    }
  });
  script.addEventListener("error", function () {
    script.setAttribute("data-zp-tracker-error", "1");
    reportError("tracker_script_load_failed");
  });

  var target = document.head || document.documentElement;
  if (target) target.appendChild(script);
})();
