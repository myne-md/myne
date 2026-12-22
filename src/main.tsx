// i18n MUST initialise before any other module body runs, so module-level
// `i18n.t(...)` calls (command catalogs, error maps) resolve against loaded
// resources rather than returning raw keys. Keep this import first.
//
// `i18nReady` is awaited below rather than being a top-level await inside the
// i18n module itself: mobile's bundle has to parse on WebView 74-era engines,
// where top-level await is a syntax error, so the wait is expressed by the
// CLIENT that wants the ordering. Desktop can still use one, and does.
import { i18nReady } from "./i18n";
// Install the desktop EditorHost into @myne/editor before any editor mounts.
import "./editor-host";
// Repoint Excalidraw's font loader to the self-hosted /excalidraw-assets/ base
// before any lazy drawing chunk loads (drawing-notes SF1, MYND-498).
import "@myne/editor/drawing/excalidraw-asset-path";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { RootErrorBoundary } from "./components/RootErrorBoundary";
import { initThemeDeepLinks } from "./lib/themeDeepLink";
import { initOpenFileDeepLinks } from "./plain/openFileDeepLink";
import { installGlobalFailureHandlers } from "./lib/global-failure";
import { installPointerFocusRelease } from "./lib/pointer-focus";
// The shared token layer (myne-md/myne#478), one source for every design token,
// consumed by all three clients. FIRST, because the app-shell sheet below and
// the ornament sheet after it both read the values it supplies.
import "@myne/client-core/tokens.css";
import "@myne/client-core/components.css";
import "./styles/tokens.css";
// The ornament layer (myne#394). After the token sheet, because every rule in it
// reads tokens the theme supplies. Drawing nothing until a component declares a
// role AND the active theme selects a primitive, so importing it costs an
// unthemed session nothing.
import "@myne/ornaments/ornaments.css";

// MYND-567: subscribe to `myne://` URLs at module scope — BEFORE React mounts,
// so a cold launch from a theme-install link cannot race the subscription. The
// URL lands in the module's latch; `ThemeInstallDialog` (mounted by `Editor`,
// i.e. only past unlock) drains it. Deliberately here rather than in a
// component effect: StrictMode double-invokes effects, and this must subscribe
// exactly once.
void initThemeDeepLinks();

// myne-md/myne#788 task 12: `myne://open-file` links, subscribed at module
// scope for the same cold-launch reason. The handler gate-checks and resolves
// host-side before anything is latched, so a link that arrives while the gate
// is off (or before `App` mounts) is either dropped or safely parked.
void initOpenFileDeepLinks();

// Failures outside React render — a rejected seam call, a Worker error, a throw
// in an event handler — reach nothing but the console otherwise (task 114). On
// the web client that is the whole observable surface for those, and its user
// cannot read a devtools panel back to a maintainer. Installed at module scope,
// before mount, so a failure during the first render is caught too.
//
// It records a BOUNDED code and notifies; it does not render, navigate or
// swallow. Force-navigating on the first stray rejection would throw away work
// over a failure the app had already recovered from.
installGlobalFailureHandlers();
installPointerFocusRelease();

// The ordering guarantee the i18n module used to give transitively: the first
// painted frame is in the user's language, not in English-then-switched.
await i18nReady;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>,
);
