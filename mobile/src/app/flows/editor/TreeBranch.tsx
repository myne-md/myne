// The notes tree's expand / collapse transition (owner, 2026-12-04: opening and
// closing a folder was "çok instant", with nothing between the two states).
//
// # Why this is a fade and a slide, and NOT a height animation
//
// The obvious implementation — wrap the subtree, animate its height, clip the
// overflow — breaks the tree's sticky folder headers. `position: sticky` resolves
// against the nearest scrolling box, and an `overflow: hidden` wrapper (which a
// height animation needs) becomes exactly that: the headers would stick to the
// animating branch instead of to the list, and nested headers stop stacking. That
// sticky behaviour is a deliberate fix (see `renderTree`'s comment), so the
// animation gives way to it rather than the other way round.
//
// What is left is honest: a mounted branch fades and slides in from above, and an
// unmounting branch fades out before it leaves. The rows below move on the same
// frame the branch mounts, which is the price of keeping sticky headers; the fade
// is what stops that move from reading as a jump. Reduced motion collapses both
// durations to 0 through `motionDurationMs`, and the branch still unmounts.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motionDurationMs, motionEasing } from "@myne/client-core/motion";

const ENTER_MS = 180;
const EXIT_MS = 120;

export function TreeBranch({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(expanded);

  // Expanding mounts immediately; collapsing keeps the branch for the exit
  // animation and then drops it.
  useEffect(() => {
    if (expanded) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const el = ref.current;
    const exitMs = motionDurationMs("--duration-base") === 0 ? 0 : EXIT_MS;
    if (el === null || typeof el.animate !== "function" || exitMs === 0) {
      setMounted(false);
      return;
    }
    const anim = el.animate(
      [
        { opacity: 1, transform: "translateY(0)" },
        { opacity: 0, transform: "translateY(-4px)" },
      ],
      { duration: exitMs, easing: motionEasing("--ease-standard"), fill: "forwards" },
    );
    anim.onfinish = () => setMounted(false);
    return () => anim.cancel();
  }, [expanded, mounted]);

  // The enter animation runs on the paint that mounts the branch.
  useLayoutEffect(() => {
    if (!expanded || !mounted) return;
    const el = ref.current;
    const enterMs = motionDurationMs("--duration-base") === 0 ? 0 : ENTER_MS;
    if (el === null || typeof el.animate !== "function" || enterMs === 0) return;
    el.animate(
      [
        { opacity: 0, transform: "translateY(-6px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration: enterMs, easing: motionEasing("--ease-emphasized"), fill: "backwards" },
    );
  }, [expanded, mounted]);

  if (!mounted) return null;
  return <div ref={ref}>{children}</div>;
}
