// FIRST, before anything that runs at module scope: the runtime APIs this
// bundle uses that the Android WebView floor predates (defect K01/K07 pair).
// `build.target` fixes syntax only — see the file's own header.
import "./polyfills";
import React from "react";
import ReactDOM from "react-dom/client";
// Initialise the shared react-i18next runtime (side-effect: detects the boot
// language + loads the 24 shared catalogs) before the React tree mounts, so the
// first render is already localized. Shared verbatim with desktop (MYND-485).
import { i18nReady } from "@myne/i18n";
// Install the mobile EditorHost into @myne/editor before any editor mounts.
import "./editor-host";
// Repoint Excalidraw's font loader to the self-hosted /excalidraw-assets/ base
// (boot side-effect, before any drawing chunk loads) — same as desktop main.tsx.
import "@myne/editor/drawing/excalidraw-asset-path";
import App from "./App";
import { initDeepLinks } from "./lib/deep-link";
import { initCaptures } from "./lib/captures";
import { initShareIntent } from "./lib/shareImport";
import { initReminderTaps } from "./lib/reminderTap";
// The shared token layer (myne-md/myne#478), the SAME sheet the desktop client
// loads, so a synced folder-group colour and a synced text highlight resolve to
// the same value here. This file used to carry its own copy of it, 105 tokens
// behind. FIRST, because the app-shell sheet below overrides two of its values
// and both later sheets read the rest.
import "@myne/client-core/tokens.css";
import "@myne/client-core/components.css";
import "./styles/tokens.css";
// The shared ornament layer (myne#394) — same sheet the desktop client loads, so
// a synced theme's ornament renders identically here. Draws nothing until a
// component declares a role and the active theme selects a primitive.
import "@myne/ornaments/ornaments.css";
import "./styles/mobile.css";

// Subscribe to the widget `myne://` deep links as early as possible so a
// cold launch from `myne://capture` latches its intent before the editor mounts.
void initDeepLinks();

// Subscribe to Apple Watch pending-capture staging (§9.18): seal any staged
// watch-dictated captures on boot + whenever the native receiver delivers one.
// Runs while the vault is locked (device-key based); the drain into notes
// happens later, on unlock, from EditorFlow.
void initCaptures();

// Subscribe to OS-share-sheet deliveries (SF3): a file shared into Myne from
// another app (Android ACTION_SEND) is sealed into the share-import staging
// queue here (device-key based, runs while the vault is locked); the drain into
// the attachment library happens later, on unlock, from EditorFlow.
void initShareIntent();

// Subscribe to reminder taps (MYND-619 task 7), as early as the deep links for
// the same reason: tapping a reminder on a locked phone cold-launches the app,
// so the identifier arrives long before anything can act on it. It is latched in
// memory, never written to disk, and consumed exactly once after unlock. A tap
// that lands before this runs is dropped — deliberately, because the only
// alternative to dropping is a queue, and a queue is a file.
void initReminderTaps();

// Mount AFTER the active language's catalog has settled, from a boot function
// rather than a top-level await: desktop expresses this wait with `await
// i18nReady`, but mobile's bundle has to parse on WebView 74-era engines, where
// top-level await is a syntax error (see `src/i18n/index.ts`). The wait itself is
// unchanged — the first painted frame is still in the user's language.
void (async () => {
  try {
    await i18nReady;
  } catch {
    // `i18nReady` never rejects by construction; if that ever changes, mounting
    // in English is the honest degradation rather than not mounting at all.
  }
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
})();
