import { useEffect, useRef, useState } from "react";
import { Gallery } from "./gallery/Gallery";
import { AppShell } from "./app/AppShell";
import { ScreenshotNotice } from "./components/ScreenshotNotice";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { PlatformProvider, type Platform } from "./formfactor/PlatformContext";
import { SizeClassProvider, useSizeClassObserver } from "./formfactor/SizeClassContext";
import { useSyncLifecycle } from "./lib/use-sync-lifecycle";
import { fitHeight, KEYBOARD_INSET_PROPERTY } from "./lib/viewport";
import { hasTauriHost } from "./lib/app-window";
import { listen } from "./platform/event";

/**
 * Track the VISUAL viewport so the app fills *exactly* the space above the
 * on-screen keyboard. Two symptoms this fixes on iOS WKWebView:
 *
 *   1. Header drifting behind the status bar. When a textarea autofocuses,
 *      WKWebView scrolls its internal scroll view to reveal the caret, sliding
 *      our position:fixed body up — the visual viewport's `offsetTop` becomes
 *      positive while our container stays pinned at document-top, so the header
 *      ends up above the visible area (under the notch/status bar).
 *   2. A dead gap under the footer. Binding height alone to `visualViewport`
 *      isn't enough if the container top no longer aligns with the visible top.
 *
 * Binding BOTH `height` and a `translateY(offsetTop)` makes the container follow
 * the visible viewport precisely: footer sits right on the keyboard, header
 * stays under the notch. `scroll` events matter as much as `resize` because the
 * offset changes as the caret moves.
 */
interface Viewport {
  height: number;
  offsetTop: number;
}
function useViewport(): Viewport {
  const [vp, setVp] = useState<Viewport>(() => ({
    height: typeof window !== "undefined" ? window.innerHeight : 800,
    offsetTop: 0,
  }));
  /**
   * The IME inset the Android bridge reports, in CSS px (`tauri-plugin-ime-inset`).
   *
   * It is NOT read from `visualViewport`: under edge-to-edge the window is never
   * resized for the keyboard, so `visualViewport.height` keeps reporting the full
   * screen and the bottom chrome is laid out under the keys. The Kotlin side reads
   * `WindowInsetsCompat.Type.ime()` and emits the app-global `ime-inset` event on
   * every CHANGE; this is the only consumer.
   *
   * A ref as well as state, because the listener is registered ONCE and `update`
   * must read the value that just arrived rather than the one captured at mount.
   */
  const [imeInset, setImeInset] = useState(0);
  const imeInsetRef = useRef(0);
  useEffect(() => {
    // Only inside a Tauri host: the design gallery and browser dev have no such
    // event, and asking the host from either would throw at the seam.
    if (!hasTauriHost()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<number>("ime-inset", (event) => {
      const next = typeof event.payload === "number" && Number.isFinite(event.payload) ? event.payload : 0;
      imeInsetRef.current = next;
      document.documentElement.style.setProperty(KEYBOARD_INSET_PROPERTY, `${next}px`);
      setImeInset(next);
    })
      .then((stop) => {
        // The effect may already have been torn down when the promise resolves.
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {
        // No event API on this host, or a refused registration: the container
        // then does exactly what it did before the bridge existed.
      });
    return () => {
      cancelled = true;
      unlisten?.();
      document.documentElement.style.removeProperty(KEYBOARD_INSET_PROPERTY);
    };
    // Registered ONCE: the handler reads the ref, so it never needs re-subscribing.
  }, []);
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => {
      if (!vv) {
        setVp({ height: window.innerHeight, offsetTop: 0 });
        return;
      }
      // While the page is PINCH-ZOOMED the visual viewport reports the zoomed
      // window, not a keyboard resize. Tracking it would reflow the whole app
      // into the zoomed rectangle — text would stay the same size and the user
      // would see a smaller layout instead of a magnified one. So while
      // `scale > 1` the container keeps the LAYOUT height and no top offset, and
      // the pinch pans the page as the platform intends (defect K07: zoom is the
      // only text-enlargement path this client has, since the type scale is
      // px-only and the viewport no longer blocks scaling).
      if (vv.scale > 1) {
        setVp({ height: document.documentElement.clientHeight, offsetTop: 0 });
        return;
      }
      // One clamp for both platforms: WKWebView already shrinks `vv.height` for its
      // keyboard (so the `min` changes nothing there), and Android's WebView does
      // not (so the `min` is the fix). Never subtract the inset twice.
      setVp({
        height: fitHeight(vv.height, window.innerHeight, imeInsetRef.current),
        offsetTop: vv.offsetTop,
      });
    };
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
    // `imeInset` is a dependency so the container re-fits the moment the keyboard
    // reports a new inset; the listener above is registered once and reads the ref.
  }, [imeInset]);
  return vp;
}

/**
 * Two entry points:
 *   - default: the real, wired app (AppShell — Stage machine + functional flows
 *     backed by the mirrored Tauri vault/notes/prefs backend).
 *   - `?gallery`: the static design gallery — every screen in its device frame
 *     with formfactor/theme toggles, for pixel-faithful design review.
 *
 * The real app fills the viewport; on a wide desktop preview (`pnpm tauri dev`)
 * it's centred at phone width.
 */
function detectPlatform(): Platform {
  if (typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)) return "android";
  return "ios";
}

export default function App() {
  const showGallery =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("gallery");
  const { height, offsetTop } = useViewport();
  const sizeClass = useSizeClassObserver();

  // Background/foreground → sync scheduler suspend/resume (SYNC-37/38). Gallery
  // previews skip it (no Tauri backend; the hook's invokes would just no-op).
  useSyncLifecycle(!showGallery);

  // Real app only: pin the document so iOS can't scroll the whole page up when
  // the keyboard opens (the gallery board keeps its free scroll — class absent).
  useEffect(() => {
    if (showGallery) return;
    const html = document.documentElement;
    html.classList.add("app-locked");
    return () => html.classList.remove("app-locked");
  }, [showGallery]);

  if (showGallery) return <Gallery />;

  return (
    <div
      data-size-class={sizeClass}
      style={{
        height,
        width: "100%",
        position: "relative",
        overflow: "hidden",
        background: "var(--bg-1)",
        // Landscape-tablet safe areas (rounded corners / camera housings).
        // Resolves to 0 wherever it doesn't apply. The old phone cage
        // (maxWidth 480) moved into <PhoneColumn> around the single-column
        // flows (AppShell) — the editor is adaptive (SizeClassContext).
        paddingInlineStart: "env(safe-area-inset-left, 0px)",
        paddingInlineEnd: "env(safe-area-inset-right, 0px)",
        // Follow the visible viewport's top edge — see useViewport(). Keeps the
        // header under the notch and the footer glued to the keyboard when iOS
        // scrolls the layout viewport on input focus.
        transform: offsetTop ? `translateY(${offsetTop}px)` : undefined,
      }}
    >
      <PlatformProvider platform={detectPlatform()}>
        <SizeClassProvider sizeClass={sizeClass}>
          <ErrorBoundary>
            <AppShell />
          </ErrorBoundary>
          {/* Global screenshot-blocked banner (MYND-476) — overlays every stage. */}
          <ScreenshotNotice />
        </SizeClassProvider>
      </PlatformProvider>
    </div>
  );
}
