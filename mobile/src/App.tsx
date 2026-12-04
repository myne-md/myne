import { useEffect, useState } from "react";
import { Gallery } from "./gallery/Gallery";
import { AppShell } from "./app/AppShell";
import { ScreenshotNotice } from "./components/ScreenshotNotice";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { PlatformProvider, type Platform } from "./formfactor/PlatformContext";
import { SizeClassProvider, isRegularSizeClass, useSizeClassObserver } from "./formfactor/SizeClassContext";
import { useSyncLifecycle } from "./lib/use-sync-lifecycle";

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
/**
 * `ignoreKeyboard` is the TABLET rule (owner, 2026-12-04). Tracking the visual
 * viewport on a phone keeps a focused field above the keyboard, and that is what
 * the rest of this comment describes. On an iPad it does the opposite: the
 * keyboard never resizes the layout viewport, so shrinking our container to
 * `visualViewport.height` leaves a strip of page below the app that nothing
 * paints (the owner's "alttan beyaz slot kalıyor") and translating by `offsetTop`
 * shifts the whole screen while a soft keyboard is docking. iPadOS already
 * scrolls the focused control into view inside the WebView, so the app keeps the
 * LAYOUT height there and lets the keyboard cover the bottom the way every iPad
 * app does.
 */
function useViewport(ignoreKeyboard = false): Viewport {
  const [vp, setVp] = useState<Viewport>(() => ({
    height: typeof window !== "undefined" ? window.innerHeight : 800,
    offsetTop: 0,
  }));
  useEffect(() => {
    const vv = window.visualViewport;
    if (ignoreKeyboard) {
      const fixed = () => setVp({ height: document.documentElement.clientHeight, offsetTop: 0 });
      fixed();
      window.addEventListener("resize", fixed);
      window.addEventListener("orientationchange", fixed);
      return () => {
        window.removeEventListener("resize", fixed);
        window.removeEventListener("orientationchange", fixed);
      };
    }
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
      setVp({ height: vv.height, offsetTop: vv.offsetTop });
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
  }, [ignoreKeyboard]);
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
  const sizeClass = useSizeClassObserver();
  const { height, offsetTop } = useViewport(isRegularSizeClass(sizeClass));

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
