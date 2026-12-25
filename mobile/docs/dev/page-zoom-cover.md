# Page-zoom cover inventory (mobile client)

> Scope: every screen and surface the mobile client can render, and the layers that
> keep page zoom off on each. Companion to `scripts/check-mobile-page-zoom.mjs`
> (page-zoom policy + native switch) and `scripts/check-mobile-focus-zoom.mjs`
> (16px focus-zoom floor). Keep both guards green when a screen or control is added.

## 1. Why one document covers every screen

The mobile UI is one React bundle rendered into one `mobile/index.html`, inside one
Tauri webview window (`app.windows` in `src-tauri/tauri.conf.json` declares only
`main`; there is no second window, iframe or per-screen document anywhere under
`mobile/src`). Every screen — boot, onboarding, lock, the vault app — is a stage
of the same document.

That means the layers below are document-wide: a new screen added later inherits
all of them without any per-screen work. Nothing in the codebase applies zoom or
sets a different viewport per screen; `grep` for `viewport`/`maximum-scale` outside
`index.html` finds only comments.

## 2. The layers (all document-wide)

| # | Layer | Where | What it stops |
| - | ----- | ----- | ------------- |
| 1 | Viewport meta `width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover` | `mobile/index.html` | Engines that honour scale limits (Android WebView): fit, floor and cap. iOS ignores meta limits for user gestures since iOS 10, so this is not the iOS stop. |
| 2 | Root `touch-action: manipulation` on `html, body, #root` | `mobile/src/styles/mobile.css` | Double-tap zoom and the legacy tap delay; panning/scrolling stay. |
| 3 | 16px floor on `<input>/<textarea>/<select>` (`font-size: max(16px, 1em)`) plus every sized control declared >= 16px | `mobile/src/styles/mobile.css`; gate `scripts/check-mobile-focus-zoom.mjs` | iOS focus zoom (WebKit zooms the page when a focused control computes under 16px, and the zoom outlives the keyboard). |
| 4 | `isPageZoomed(vv.scale)` viewport guard | `mobile/src/App.tsx` + `mobile/src/lib/viewport.ts` | Reflowing the app into a zoomed rectangle if a host reports a non-unit scale for any reason. |
| 5 | Native WKWebView switch: `setZoomEnabled:NO`, `setBouncesZoom:NO`, `[1,1]` zoom-range clamp, `zoomScale` reset to 1 | `mobile/src-tauri/src/ios_chrome.rs` `disable_wkwebview_zoom` | The real iOS pinch zoom: WKScrollView honours `_zoomEnabledByClient` across every WebKit transaction, and the [1,1] range leaves no scale to pinch to even if a transaction turned the switch back on. |
| 6 | Applied to every WKWebView: class-level `didMoveToWindow` override, `with_webview` on `main` at `.setup()`, and `on_page_load` re-arm | `ios_chrome.rs` (`install_did_move_to_window_override`, `install_page_zoom_guard`, `reapply_page_zoom_guard`) + `lib.rs` `.setup()` / `.on_page_load()` | The current webview and any future one (hidden PDF render, a plugin webview), from startup and after every document load. |

Layers 5-6 are what the owner's device needs: the target is **no page zoom on any
screen**, except the surfaces in section 4 that own a two-finger gesture.

## 3. Screen inventory (all inside the single `main` webview)

### A. Boot and system shells

| Screen | Entry point |
| ------ | ----------- |
| Seed-build provisioning placeholder (`seed-build.provisioning`) | `App.tsx` (`seedBuild` builds only) |
| Boot probe / stage `null` spinner | `AppShell.tsx` `StageSwitch` |
| Fail-closed error screens (corrupted vault, IO error) | `components/FailClosedError` via `ErrorBoundary` |
| Screenshot-blocked banner (global) | `components/ScreenshotNotice.tsx` |
| Toast host (global) | `components/ToastHost.tsx` |
| Gallery (`?gallery`, design board, dev only) | `gallery/Gallery.tsx` (same document) |

### B. Onboarding (stage machine + `IdentityFlow` overlay)

| Screen | Entry point |
| ------ | ----------- |
| Welcome landing | stage `welcome` — `flows/WelcomeFlow.tsx` |
| Identity gate / create identity | `flows/IdentityFlow.tsx` (overlay) |
| Save identity phrase (24-word reveal) | `IdentityFlow` step |
| Confirm identity phrase (4-word type-back) | `IdentityFlow` step |
| Join fork / join (invite code, phrase field, name, device password) | `IdentityFlow` join arm |
| Accept invite | `IdentityFlow` accept arm |
| Register server / join server | `IdentityFlow` server arms |
| Identity home (account number) | `IdentityFlow` home step |
| Create vault (password, confirm, rules) | stage `create-vault` — `flows/CreateVaultFlow.tsx` |
| Reveal vault recovery phrase / confirm words | `CreateVaultFlow.tsx` |
| Restore-from-backup entry | stage `restore-backup` — `flows/RestoreBackupFlow.tsx` |
| Picker empty-state create path | stage `picker` — `flows/PickerFlow.tsx` |

### C. Lock and unlock (stage `unlock` and `recover`)

| Screen | Entry point |
| ------ | ----------- |
| Unlock vault (password) | stage `unlock` — `flows/UnlockFlow.tsx` |
| Unlock vault with identity phrase | `UnlockFlow` + `components/MemberUnlockBlock.tsx` / `IdentityPhraseField.tsx` |
| Quick-unlock PIN | `UnlockFlow` member PIN arm (`PinPad`) |
| Suspicion banner / wrong-password states | `UnlockFlow` |
| Recovery phrase entry (grid) | stage `recover` — `flows/RecoverFlow.tsx` |
| Reset password | `RecoverFlow.tsx` |
| Delete vault and start over (confirm) | `UnlockFlow.tsx` |

### D. Vault app (stage `editor` and its sheets)

| Screen | Entry point |
| ------ | ----------- |
| Notes workspace / home list | `flows/EditorFlow.tsx` |
| Note editor (CodeMirror) + chrome (top bar, graph tab) | `flows/EditorFlow.tsx`, `flows/editor/**` |
| Calendar (month / week / day) | `flows/CalendarSurface.tsx` |
| Graph (`WikiGraph`) | `components/WikiGraph.tsx` |
| Attachments sheet + image lightbox + text/PDF preview | `flows/AttachmentsSheet.tsx` |
| Markdown render, mermaid viewer | `components/MarkdownView.tsx` |
| AI chat / history / review / scope / transcript | `flows/AiChatFlow.tsx`, `AiHistorySheet.tsx`, `AiReviewFlow.tsx`, `AiScopeSheet.tsx`, `TranscriptSheet.tsx` |
| Settings and its sub-sheets | `flows/SettingsSheet.tsx` |
| Sync enrollment / status sheets | `flows/SettingsSheet.tsx`, `components/SyncEnrollPanel.tsx` |
| Snapshots, templates, tag browser, memory, view editor | `SnapshotsSheet.tsx`, `TemplatesSheet.tsx`, `TagBrowserSheet.tsx`, `MemorySection.tsx`, `ViewEditorSheet.tsx` |
| Event composer, photo note, recording, picker | `EventComposerSheet.tsx`, `PhotoNoteSheet.tsx`, `RecordingSheet.tsx`, `flows/PickerFlow.tsx` |
| Pending approval wait | stage `pending-approval` — `flows/ApprovalWaitFlow.tsx` |
| Share import toast | `flows/ShareImportToast.tsx` |
| iPad workspace shell | `ipad/**` |

### E. Outside the webview (no page zoom exists)

Home/lock-screen widgets (`MyneWidgets`), watch app + complications (`MyneWatch*`)
are SwiftUI; the share extension (`ios-share/ShareExtension`) and QR scan use
UIKit/AVFoundation. None hosts a WKWebView.

## 4. Allowed in-surface two-finger gestures (do not block)

These handlers read touch/pointer events only; they never touch UIScrollView zoom,
so the native guard does not affect them and a page zoom is still impossible:

- `CalendarSurface.tsx`: two-finger vertical pinch changes the hour-axis height
  (`touch-action: pan-y` on its scroll box).
- `WikiGraph.tsx`: pan/pinch zoom of the graph canvas.
- `AttachmentsSheet.tsx`: image lightbox pinch.
- `MarkdownView.tsx`: mermaid viewer pinch.

## 5. Verification

Guards (must stay green):

```bash
node scripts/check-mobile-page-zoom.mjs
node scripts/check-mobile-focus-zoom.mjs
pnpm exec vitest run tests/scripts/mobilePageZoom.test.ts
```

On the running app (device or simulator), `zoomEnabled` must read `0`,
`bouncesZoom` `0`, `zoomScale` `1`, and `minimumZoomScale`/`maximumZoomScale` `1`
on the WKScrollView of the `main` webview — on every screen (Welcome, confirm
phrase, Unlock, Notes, ...). On the simulator:

```bash
PID=$(pgrep -f 'Myne.app/Myne' | head -1)
lldb -b -p "$PID" \
  -o 'expr -l objc++ -O -- (id)[[(id)[(id)[(id)[(UIApplication *)UIApplication sharedApplication] windows][0] rootViewController] view] recursiveDescription]' \
  -o 'detach' -o 'quit'   # find the WKScrollView address, then:
lldb -b -p "$PID" \
  -o 'expr -l objc++ -O -- (id)[(id)0x<WKScrollView> valueForKey:@"zoomEnabled"]' \
  -o 'expr -l objc++ -O -- (id)[(id)0x<WKScrollView> valueForKey:@"zoomScale"]' \
  -o 'detach' -o 'quit'
```

Measured so far (iPhone 17 Pro simulator, iOS 26.5, debug + release; iPhone Duo
simulator, iOS 27.2): `0 / 0 / 1 / 1 / 1` on Welcome, on the confirm-phrase
step with a field focused, on Unlock after relaunch, and on the seeded Notes
word screen; a synthetic Option-drag pinch there leaves the screenshot unchanged.
Device checklist: pinch on Welcome, Unlock, Notes; focus each text field; the
same LLDB values must read on the phone build.
