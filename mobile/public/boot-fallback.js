// The boot fallback, loaded as a CLASSIC script (not a module) so it survives
// the one failure it exists for: a main bundle the engine cannot parse.
//
// Why it is a separate file and not an inline snippet: the app's CSP is
// `script-src 'self'` with no `'unsafe-inline'`, so an inline handler would be
// blocked on exactly the devices that need it. A same-origin classic script is
// allowed.
//
// A parse failure fires no `unhandledrejection` and never reaches any code in
// the app, so there are two independent signals:
//   1. a capture-phase `error` event on the module <script> element, which
//      arrives as soon as the engine refuses the file;
//   2. a timeout, because a bundle that fails to PARSE can also fail to fire
//      that event on some engines (the WebView 74 case fires it, but the timer
//      costs nothing and covers the rest).
// Lives in `public/`, so it is served at /boot-fallback.js and copied verbatim
// into dist by the build.
(function () {
  "use strict";

  var shown = false;
  var BOOT_TIMEOUT_MS = 8000;

  function panel() {
    return document.getElementById("boot-fallback");
  }

  function reveal(detail) {
    if (shown) return;
    var el = panel();
    if (!el) return;
    shown = true;
    el.hidden = false;
    // Keep the technical detail out of the user's face but in the DOM: a
    // maintainer reading a screenshot or a DOM dump wants it.
    var why = document.getElementById("boot-fallback-detail");
    if (why && detail) why.textContent = detail;
  }

  function mounted() {
    var root = document.getElementById("root");
    return !!root && root.childElementCount > 0;
  }

  // 1. A <script> that fails to load or parse. `error` does not bubble, hence
  //    the capture phase.
  window.addEventListener(
    "error",
    function (e) {
      var t = e && e.target;
      if (t && t.tagName === "SCRIPT") reveal("script failed: " + (t.src || "inline"));
    },
    true,
  );

  // 2. Nothing mounted. `DOMContentLoaded` is not enough: the module is fetched
  //    after parsing, so the timer starts from `load`, and `load` itself waits
  //    for the module, which may never settle on a parse failure. Start the
  //    clock immediately instead and re-arm once the DOM is ready.
  var startedAt = Date.now();
  function check() {
    if (mounted()) return "done";
    if (Date.now() - startedAt >= BOOT_TIMEOUT_MS) reveal("no UI mounted within " + BOOT_TIMEOUT_MS + "ms");
    return "waiting";
  }
  var timer = setInterval(function () {
    if (check() !== "waiting") clearInterval(timer);
  }, 500);

  // The retry is a reload, and nothing else: the state that failed is a bundle
  // the engine will cache consistently, so a second attempt only helps when the
  // first failure was a transient read.
  document.addEventListener("click", function (e) {
    var t = e && e.target;
    if (t && t.id === "boot-fallback-retry") location.reload();
  });
})();
