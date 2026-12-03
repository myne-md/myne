// Android's hardware and gesture Back, for the app's own navigation (K04).
//
// ── Why this is not `onBackButtonPress` ────────────────────────────────────
// `@tauri-apps/api/app` exports exactly this wrapper, and this tree may not call
// it: `scripts/check-platform-seam.mjs` allows `@tauri-apps/*` only under
// `mobile/src/platform/`, and that seam has no `app` module. So the two lines the
// wrapper is made of are spelled here against the seam's own primitives instead:
// a plugin listener channel (`Channel`) and `invoke`. The wire names below
// (`plugin:app|register_listener`, `back-button`, `channelId`) are tauri's, not
// this file's — they are the same three strings the JS wrapper hardcodes.
//
// ── What registering takes over ────────────────────────────────────────────
// With no listener registered, tauri's Android activity answers Back with
// `webView.canGoBack() ? goBack() : finish()`, which knows nothing about a stage
// machine living in JS: every WebView-internal screen is invisible to it, so Back
// finishes the activity. Registering a handler REPLACES that decision and delivers
// a `back-button` message instead, which is what lets the app answer.
//
// The other half of the bargain is that nothing else closes the activity any more,
// so the root of the stage machine has to (`finishActivity`). That is
// `plugin:app|exit`, which the Android side answers with `finishAffinity()` — the
// platform's own "leave this screen" — not a process kill.
//
// The three grants this needs are in `mobile/src-tauri/capabilities/default.json`:
// `core:app:allow-register-listener`, `core:app:allow-remove-listener` and
// `core:app:allow-exit`.
//
// ── `canGoBack` is handed to the caller, not acted on here ─────────────────
// A true `canGoBack` means a surface pushed a WebView history entry and owns a
// `popstate` handler for it (`AiReviewFlow` is the one such surface). That entry
// is a screen's own back affordance, so the decision belongs to the caller, which
// delegates before consulting the stage machine.

import { Channel, invoke } from "../platform/core";

/** Payload tauri's `AppPlugin` sends: whether the WebView has history to pop. */
type BackButtonPayload = { canGoBack: boolean };

/**
 * Take over Android's Back. Returns the unsubscribe, which restores the stock
 * behaviour (tauri's own `canGoBack() ? goBack() : finish()`).
 */
export async function listenBackButton(
  onBack: (canGoBack: boolean) => void,
): Promise<() => Promise<void>> {
  const handler = new Channel<BackButtonPayload>(({ canGoBack }) => onBack(canGoBack));
  await invoke("plugin:app|register_listener", { event: "back-button", handler });
  return () => invoke("plugin:app|remove_listener", { event: "back-button", channelId: handler.id });
}

/** Leave the app from a back root. `finishAffinity()` on the Android side. */
export function finishActivity(): void {
  void invoke("plugin:app|exit", { code: 0 }).catch(() => {});
}
