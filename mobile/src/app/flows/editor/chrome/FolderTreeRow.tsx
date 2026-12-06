import { FolderGlyph } from "../../../../components";
import { isRtl } from "../../../../lib/util";
import { labelColorVar } from "@myne/decorations";
import { useHold, type HoldDrag } from "./useHold";
import { tappable } from "../../../a11y/tappable";

/** A folder header row in the inline notes tree (MYND-480): tap toggles the
 *  subtree; a ~480ms long-press (that doesn't drift into a scroll) opens the
 *  folder action sheet — the same hold gesture as `NoteRow`. Renders a
 *  desktop-assigned custom icon (`icon`) in place of the default folder glyph
 *  and a trailing color dot (`color`) when set (MYND-516). */
export function FolderTreeRow({
  name,
  count,
  collapsed,
  indentPx,
  icon,
  color,
  onToggle,
  onHold,
  reorderKey,
  drag,
  dragging = false,
}: {
  name: string;
  count: number;
  collapsed: boolean;
  indentPx: number;
  /** Custom folder icon glyph name (`prefs.folder_icons[path]`), else default. */
  icon?: string;
  /** Color-label slot (`prefs.item_colors[path]`) → the row's wash plus a
   *  tinted glyph, else none (desktop parity). */
  color?: string;
  onToggle: () => void;
  onHold: () => void;
  /** The row's identity for the tree's drag (`data-reorder-key`). */
  reorderKey?: string;
  /** The drag phase of the same press, when the tree is the manual-order surface. */
  drag?: HoldDrag;
  /** True while this row is the one lifted off the list. */
  dragging?: boolean;
}) {
  const { handlers, consumeHeldClick } = useHold(onHold, drag);
  // The chevron is a ROTATION, not a mirror (`components/Icon.tsx` excludes
  // rotate-carrying glyphs from the shared `[data-flip]`), so RTL is handled
  // here: the glyph points right, collapsed is `0deg` in LTR and a half turn
  // `180deg` in RTL, and expanded stays `90deg` (down) in both.
  const rtl = isRtl();
  const chevronRotation = collapsed ? (rtl ? 180 : 0) : 90;
  // Same wash as a coloured note row, and the glyph carries the colour too, so
  // a coloured folder reads the way it does on a computer (desktop's
  // `FolderRow.colorWash`). The wash is a layer, so a future hover/press fill
  // does not erase it.
  const colorWash = color
    ? (() => {
        const wash = `color-mix(in srgb, ${labelColorVar(color)} 22%, transparent)`;
        return { backgroundImage: `linear-gradient(${wash}, ${wash})` };
      })()
    : {};
  const glyphColor = color ? labelColorVar(color) : "var(--fg-2)";
  return (
    <div
      data-testid="notes.folder-row"
      data-folder-path={name}
      data-reorder-key={reorderKey}
      data-dragging={dragging ? "true" : undefined}
      // Expose the fold state so a flow spec can assert a RESTORED expand set
      // after a remount (MYND-561) — the chevron's rotation is a CSS transform,
      // which Playwright can't read as state.
      data-collapsed={collapsed ? "true" : "false"}
      data-color-slot={color}
      // A real control (myne#728, task 16), and `expanded` is the state a
      // screen reader has no other way to learn: the chevron's direction is a
      // CSS transform, which the accessibility tree cannot see any more than
      // Playwright can.
      {...tappable({
        onActivate: () => {
          if (consumeHeldClick()) return; // this click was the long-press tail
          onToggle();
        },
        expanded: !collapsed,
      })}
      {...handlers}
      style={{ position: "relative", display: "flex", alignItems: "center", gap: 8, padding: "11px 20px", paddingInlineStart: indentPx, cursor: "pointer", ...colorWash }}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" style={{ flexShrink: 0, transform: `rotate(${chevronRotation}deg)`, transition: "transform var(--duration-fast) var(--ease-standard)" }}>
        <path d="M8 5l8 7-8 7" fill="none" stroke="var(--fg-3)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {icon ? (
        <span data-testid="notes.folder-glyph" data-icon-name={icon} style={{ display: "flex", flexShrink: 0, color: glyphColor }}>
          <FolderGlyph name={icon} size={18} />
        </span>
      ) : (
        <svg width="18" height="18" viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" fill="none" stroke={glyphColor} strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      )}
      <div style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</div>
      <span style={{ width: 30, textAlign: "center", fontSize: 13, color: "var(--fg-3)", flexShrink: 0 }}>{count}</span>
    </div>
  );
}
