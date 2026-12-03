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
  // Set the moment anything has mounted. A booted app is not a failed boot, so
  // this latches `reveal` shut as well: once there is a UI, this panel must never
  // cover it again — not on the slow-boot path below, and not when a LATER lazy
  // chunk fails to parse, which fires the same capture-phase `error`.
  var booted = false;
  var BOOT_TIMEOUT_MS = 8000;

  function panel() {
    return document.getElementById("boot-fallback");
  }

  // Show or hide the panel. Both properties, deliberately: `hidden` is the flag
  // a reader and an accessibility tool look for, and `display` is the one that
  // actually works here. The panel carries its layout INLINE (`display: flex`),
  // because a boot that failed never loads the stylesheet that could do it — and
  // an author-origin `display` beats the UA stylesheet's `[hidden] { display:
  // none }`. This client ships no `!important` override of that rule (`src/styles/
  // tokens.css`, which does, is the desktop shell's and never reaches this
  // bundle), so `hidden` alone is INERT: the panel would sit over the app from
  // first paint. The same reason `reveal` latches on `booted` rather than on
  // this attribute.
  function setVisible(visible) {
    var el = panel();
    if (!el) return false;
    el.hidden = !visible;
    el.style.display = visible ? "flex" : "none";
    return true;
  }

  function reveal(detail) {
    if (shown || booted) return;
    if (!setVisible(true)) return;
    shown = true;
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

  // Hidden from the first possible moment, explicitly rather than through the
  // attribute: see `setVisible`. The panel is parsed before this script runs, so
  // without this a cold launch paints "could not start" over a boot that is
  // still going.
  setVisible(false);

  // 2. Nothing mounted. `DOMContentLoaded` is not enough: the module is fetched
  //    after parsing, so the timer starts from `load`, and `load` itself waits
  //    for the module, which may never settle on a parse failure. Start the
  //    clock immediately instead and re-arm once the DOM is ready.
  var startedAt = Date.now();
  function check() {
    if (mounted()) {
      // A SLOW boot is not a FAILED one, and the timer cannot tell them apart
      // until the mount happens. On a slow device it fires first and reveals the
      // panel; mounting afterwards has to take that back, or a working app is
      // reported as "could not start" for the rest of the session, over the UI
      // the user is using. Returning "done" is what stops the interval.
      booted = true;
      shown = false;
      setVisible(false);
      return "done";
    }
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
