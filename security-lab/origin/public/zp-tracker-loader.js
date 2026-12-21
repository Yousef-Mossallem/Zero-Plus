// security-lab/origin/public/zp-tracker-loader.js
// Lab fixture only — simulates how a real customer site integrates the
// Zero Plus behavior tracker: a <meta name="zp-tracking-id"> in <head> plus a
// same-origin <script src="/_zp/behavior/script/{trackingId}">.
// No production/frontend application code is involved.
(function () {
  var meta = document.querySelector('meta[name="zp-tracking-id"]');
  if (!meta) return;
  var trackingId = meta.getAttribute("content");
  if (!trackingId) return;

  var s = document.createElement("script");
  s.src = "/_zp/behavior/script/" + encodeURIComponent(trackingId);
  s.async = false;
  s.setAttribute("data-zp-tracker", "1");
  s.setAttribute("data-zp-tracking-id", trackingId);
  document.head.appendChild(s);
})();
