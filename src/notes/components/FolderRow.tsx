// `<FolderRow>` — a single folder row in the sidebar tree (folder icon + name,
// with the disclosure chevron right-aligned at the row's trailing edge),
// indented by depth. Supports: click-to-collapse,
// right-click context menu, inline rename, and being a drag-drop target.
// Empty deliberate folders render dimmed with an "empty" hint and no
// disclosure. Token-bound per `colors_and_type.css`; matched to the MYND-144
// Penpot frames.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { FolderNode } from "../folderTree";
import { labelColorVar } from "../decorations";
import { FolderGlyph } from "./FolderGlyph";
import { Icon } from "../../components/primitives/Icon";
import { NEUTRAL_PRESS_BG, usePressSurface } from "../../components/primitives/pressSurface";
import { FOLDER_DRAG_MIME, dragZone, insertionLineStyle } from "./reorderDnd";

const INDENT_PER_LEVEL = 18;
// Left inset of a top-level folder icon. Kept small so the folder glyph sits
// close to the sidebar edge (just past the section eyebrow) rather than looking
// indented, and so its center (BASE_PADDING_LEFT + iconSize/2 = 8 + 8.5 = 16.5)
// lines up with the descending indent rail (`TreeRails.RAIL_X0`).
// Re-exported so note rows can start in the same column as sibling folders
// (MYND-622) instead of carrying their own, smaller base offset.
export const BASE_PADDING_LEFT = 8;

const rowBaseStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  height: 30,
  paddingInlineEnd: 12,
  cursor: "pointer",
  borderRadius: "var(--radius-2)",
  marginInlineStart: 4,
  marginInlineEnd: 4,
  // Matches NoteRow: a 3px bottom gap so an active/hover folder row never butts
  // its background against an adjacent row's, keeping the interleaved tree of
  // folder + note pills uniform.
  marginBottom: 3,
  userSelect: "none",
  fontFamily: "var(--font-sans)",
  boxSizing: "border-box",
};

const nameStyle: CSSProperties = {
  fontSize: "var(--text-sm)",
  // Matched to the note-row title weight (`NoteRow.titleStyle`, 500) so a
  // folder heading and a note heading read at the same size — the folder icon
  // (enlarged below) carries the container's visual weight instead of bolder
  // text.
  fontWeight: "var(--weight-medium)",
  color: "var(--fg-2)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

// A non-empty folder's name GROWS to fill the row so the trailing cluster
// (folder-note affordance + the disclosure chevron) is pushed to the right edge
// — the chevron sits right-most. Kept off `emptyNameStyle` so an empty folder's
// dimmed name + "empty" hint stay packed next to each other on the left.
const nameGrowStyle: CSSProperties = {
  ...nameStyle,
  flex: 1,
  minWidth: 0,
};

const emptyNameStyle: CSSProperties = {
  ...nameStyle,
  fontWeight: "var(--weight-medium)",
  fontStyle: "italic",
  color: "var(--fg-3)",
  // myne#283: an italic glyph's right side bearing extends past the inline box
  // the browser measures, and `overflow: hidden` clips whatever overhangs. It
  // shows only on the LAST character — nothing follows it to absorb the
  // overhang — and only for glyphs that have one, which is why `Projects`
  // clipped its `s` while `Inbox` looked fine. A couple of pixels of trailing
  // padding gives the overhang somewhere to land inside the clip box. Dropping
  // the italic would also fix it, but the italic is carrying the "empty"
  // meaning, so the padding is the cheaper answer.
  paddingInlineEnd: 2,
  // …and the second, independent contributor: without a shrink floor the
  // dimmed name and the "empty" hint compete for width in a narrow sidebar
  // under the default `flex-shrink: 1`, and the name is the one that gives.
  // The hint is the shorter, more expendable of the two, so it yields instead.
  minWidth: 0,
};

const emptyHintStyle: CSSProperties = {
  fontSize: "var(--text-xs)",
  color: "var(--line-3)",
  marginInlineStart: 4,
  // myne#283: the hint gives way before the folder's own name does. It is the
  // decoration; the name is the content.
  flexShrink: 1,
  minWidth: 0,
  whiteSpace: "nowrap",
  overflow: "hidden",
};

const renameInputStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-sm)",
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
  background: "var(--paper)",
  border: "1px solid var(--accent)",
  borderRadius: "var(--radius-1)",
  padding: "1px 4px",
  outline: "none",
};

/** Trailing folder-note affordance (MYND-370). When the folder HAS an index
 *  note it's an icon-only "open the folder note" button; with NO index it reads
 *  "+ folder note" (revealed on hover) to create one. Subtle `fg-3` ink; both
 *  stop click-propagation so they never toggle collapse. */
const indexAffordanceBaseStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "var(--space-1)",
  marginInlineStart: "auto",
  flexShrink: 0,
  padding: "1px 5px",
  border: 0,
  borderRadius: "var(--radius-1)",
  background: "transparent",
  color: "var(--fg-3)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-xs)",
  fontWeight: "var(--weight-medium)",
  cursor: "pointer",
};

// Single right-pointing chevron that rotates 90° to point down when the folder
// is expanded — the disclosure motion. The rotation lives on an HTML <span>
// wrapper (not the <svg>) so transform-origin is a reliable 50% 50% — applying
// `transform` directly to an SVG element makes the rotation pivot ambiguous
// across engines. Token-bound transition; reduced-motion is honored globally
// (tokens.css zeroes transition-duration).
function Chevron({ collapsed }: { collapsed: boolean }) {
  return (
    <span
      style={{
        display: "inline-flex",
        flexShrink: 0,
        transform: collapsed ? "rotate(0deg)" : "rotate(90deg)",
        transformOrigin: "50% 50%",
        transition: "transform var(--duration-base) var(--ease-standard)",
      }}
    >
      <svg
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ color: "var(--fg-3)", display: "block" }}
        aria-hidden="true"
      >
        <path d="m9 18 6-6-6-6" />
      </svg>
    </span>
  );
}

const folderGlyphSvgStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  color: "var(--fg-3)",
  transition: "opacity var(--duration-base) var(--ease-standard)",
};

function FolderIconGlyph({
  open,
  style,
}: {
  open: boolean;
  style: CSSProperties;
}) {
  return (
    <svg
      width={17}
      height={17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      aria-hidden="true"
    >
      {open ? (
        <path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H21a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2" />
      ) : (
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      )}
    </svg>
  );
}

// Open/closed folder glyphs stacked and cross-faded on `open` so the icon
// transitions smoothly rather than snapping (an SVG path swap can't tween).
function FolderIcon({ open, colorSlot }: { open: boolean; colorSlot?: string }) {
  const tint = colorSlot ? labelColorVar(colorSlot) : undefined;
  return (
    <span
      style={{ position: "relative", width: 17, height: 17, flexShrink: 0 }}
      aria-hidden="true"
    >
      <FolderIconGlyph
        open={false}
        style={{
          ...folderGlyphSvgStyle,
          opacity: open ? 0 : 1,
          ...(tint ? { color: tint } : {}),
        }}
      />
      <FolderIconGlyph
        open={true}
        style={{
          ...folderGlyphSvgStyle,
          opacity: open ? 1 : 0,
          ...(tint ? { color: tint } : {}),
        }}
      />
    </span>
  );
}

export type FolderRowProps = {
  node: FolderNode;
  depth: number;
  /** Where this folder sits in the tree, for assistive technology
   *  (myne-md/myne#728). The sidebar tree is FLATTENED for virtualization, so
   *  there are no `role="group"` containers to express nesting and ARIA's
   *  substitute is these three. Absent in an isolated render, where the
   *  attributes are omitted rather than guessed. */
  hierarchy?: { level: number; posInSet: number; setSize: number };
  collapsed: boolean;
  empty: boolean;
  /** Active drag-drop target highlight (a note is being dragged onto it). */
  dropTarget?: boolean;
  /** Inline-rename mode (edit the last path segment). */
  renaming?: boolean;
  /** What is currently being dragged — gates note-move vs folder-reorder. */
  dragKind?: "note" | "folder" | null;
  /** Folder-reorder insertion edge when this row is the reorder target. */
  reorderPlace?: "above" | "below" | null;
  onToggle: (key: string) => void;
  onContextMenu?: (
    node: FolderNode,
    position: { x: number; y: number },
  ) => void;
  /** Drag entered/left this folder row (key, or null on leave). */
  onDragTarget?: (key: string | null) => void;
  /** A note (or notes) dropped onto this folder. */
  onDropNote?: (folderPath: string) => void;
  /** OS files dropped onto this folder (MYND-629) — markdown becomes notes
   *  filed here; the handler owns filtering and the result summary. */
  onDropFiles?: (folderPath: string, files: File[]) => void;
  /** This folder row started being dragged (folder reorder). */
  onDragStartFolder?: (e: ReactDragEvent, node: FolderNode) => void;
  /** The TREE owns hover for this row (owner report, 2026-12-07), exactly as
   *  `NoteRow` documents: a verdict here outranks the row's own pointer state,
   *  so a `mouseleave` that never arrived cannot leave a folder with the hover
   *  fill on, and a row the pointer is not over cannot claim it. */
  hovered?: boolean;
  /** A folder is hovering over this row at `place` (reorder indicator). */
  onFolderReorderOver?: (node: FolderNode, place: "above" | "below") => void;
  /** A folder drag left this row. */
  onFolderReorderLeave?: (key: string) => void;
  /** A dragged folder was dropped relative to this row (reorder). */
  onFolderReorderDrop?: (node: FolderNode, place: "above" | "below") => void;
  /** myne#281: a folder dropped INTO this one (the middle-half zone). The second
   *  argument is the source path read back from the `dataTransfer`, which survives
   *  a `dragend` that cleared the drag's ref. */
  onDropFolderInto?: (node: FolderNode, draggedPath: string | null) => void;
  /** Any drag originating from this row ended (cleanup transient UI). */
  onDragEnd?: () => void;
  /** Commit an inline rename to `newName` (last-segment name). */
  onCommitRename?: (node: FolderNode, newName: string) => void;
  onCancelRename?: () => void;
  /** Color-label slot (MYND-184) — renders a small dot after the folder icon.
   *  Undefined when the folder has no color. */
  colorSlot?: string;
  /** Custom folder-icon glyph name (MYND-185) — replaces the default folder
   *  icon. Undefined when the folder uses the default glyph. */
  iconName?: string;
  /** Open this folder's index note (MYND-370) — wired only when the folder HAS
   *  an index (`node.indexNoteId !== null`). Same open path as a note-row click. */
  onOpenIndexNote?: (noteId: string) => void;
  /** Create a new index note for this folder (MYND-370) — wired only when the
   *  folder has NO index note. Mints + opens the note. */
  onCreateFolderNote?: (folderPath: string) => void;
  /** Double-click activation (MYND-370): open this folder's index note, or create
   *  one if the folder has none. The folder note is hidden from the tree, so the
   *  double-click on the folder row is its primary open gesture. */
  onActivate?: (node: FolderNode) => void;
};

export function FolderRow({
  node,
  depth,
  hierarchy,
  collapsed,
  empty,
  dropTarget = false,
  renaming = false,
  dragKind = null,
  reorderPlace = null,
  onToggle,
  onContextMenu,
  onDragTarget,
  onDropNote,
  onDropFiles,
  onDragStartFolder,
  onFolderReorderOver,
  onFolderReorderLeave,
  onFolderReorderDrop,
  onDropFolderInto,
  onDragEnd,
  onCommitRename,
  onCancelRename,
  colorSlot,
  iconName,
  onOpenIndexNote,
  onCreateFolderNote,
  onActivate,
  hovered,
}: FolderRowProps) {
  const { t } = useTranslation();
  const [hovering, setHovering] = useState(false);
  // The tree's verdict when it has one; see `hovered` in the props above.
  const hoverPaint = hovered ?? hovering;
  const { pressed, handlers } = usePressSurface();
  const inputRef = useRef<HTMLInputElement>(null);
  const paddingLeft = BASE_PADDING_LEFT + depth * INDENT_PER_LEVEL;
  const expanded = !collapsed && !empty;

  useEffect(() => {
    if (renaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [renaming]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const v = inputRef.current?.value.trim() ?? "";
      if (v.length > 0 && v !== node.name) onCommitRename?.(node, v);
      else onCancelRename?.();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancelRename?.();
    }
  };

  // A LONGHAND, for the same reason `NoteRow`'s fills are: the shorthand resets
  // `background-image`, and React skips style keys that did not change, so a
  // hover over a coloured folder would clear the wash below and leave it cleared
  // (owner, 2026-12-01).
  const backgroundColor = dropTarget
    ? "var(--accent-soft)"
    : pressed
      ? NEUTRAL_PRESS_BG
      : hoverPaint
        ? "var(--bg-3)"
        : "transparent";

  // A coloured folder washes its row the same way a coloured note does
  // (`NoteRow`'s `colorWash`, owner 2026-11-10). It used to tint only the glyph,
  // so the same colour meant "this row is marked" on a note and "this icon is
  // drawn in red" on a folder. A gradient layer rather than the `background`, so
  // the hover / press / drop-target fills below do not erase it.
  const colorWash = colorSlot
    ? (() => {
        const wash = `color-mix(in srgb, ${labelColorVar(colorSlot)} 22%, transparent)`;
        return { backgroundImage: `linear-gradient(${wash}, ${wash})` };
      })()
    : {};

  return (
    <div
      style={{
        ...rowBaseStyle,
        position: "relative",
        paddingInlineStart: paddingLeft,
        backgroundColor,
        ...colorWash,
        boxShadow: dropTarget ? "inset 0 0 0 1px var(--accent)" : undefined,
      }}
      draggable={!renaming}
      {...handlers}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onClick={() => {
        if (!empty && !renaming) onToggle(node.key);
      }}
      onDoubleClick={() => {
        // Double-click opens (or creates) the folder note — its primary gesture
        // now that the note is hidden from the tree (MYND-370). Single-click still
        // toggles disclosure; the two clicks of a double-click net to no fold
        // change.
        if (!renaming) onActivate?.(node);
      }}
      onContextMenu={(e) => {
        if (renaming) return;
        e.preventDefault();
        onContextMenu?.(node, { x: e.clientX, y: e.clientY });
      }}
      onDragStart={(e) => onDragStartFolder?.(e, node)}
      onDragEnd={onDragEnd}
      onDragOver={(e) => {
        // MYND-629: files dragged in from the OS. `dragKind` is null (no
        // in-app drag started), and the payload is only inspectable as
        // `types` during dragover — `files` is empty until drop, by spec.
        if (dragKind === null && e.dataTransfer.types.includes("Files")) {
          if (!onDropFiles) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          onDragTarget?.(node.key);
          return;
        }
        if (dragKind === "folder") {
          // myne#281 — a folder drag gets the SAME three zones a note drag has.
          // It used to get two edges and no middle, so a folder could only ever
          // be reordered among its siblings and the tree could not be re-nested
          // at all. The asymmetry read as a bug because the gesture is the one
          // the tree already teaches for notes.
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const zone = dragZone(e);
          if (zone === "into" && onDropFolderInto) {
            onDragTarget?.(node.key);
            onFolderReorderLeave?.(node.key);
          } else if (onFolderReorderOver) {
            onFolderReorderOver(node, zone === "into" ? "below" : zone);
            onDragTarget?.(null);
          }
        } else if (onDropNote) {
          // Note drag → 3-zone: top/bottom quarter reorders the note as a
          // sibling of this folder (insertion line); the middle half moves it
          // INTO the folder (row highlight). MYND-183 Task 6b.
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const zone = dragZone(e);
          if (zone === "into") {
            onDragTarget?.(node.key);
            onFolderReorderLeave?.(node.key);
          } else {
            onFolderReorderOver?.(node, zone);
            onDragTarget?.(null);
          }
        }
      }}
      onDragLeave={() => {
        onFolderReorderLeave?.(node.key);
        onDragTarget?.(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (dragKind === null && e.dataTransfer.files.length > 0) {
          onDragTarget?.(null);
          onDropFiles?.(node.path, Array.from(e.dataTransfer.files));
          return;
        }
        // The payload, not the drag state: a long drag over a virtualized list can
        // have fired `dragend` already, and the data survives that.
        const draggedPath = e.dataTransfer.getData(FOLDER_DRAG_MIME) || null;
        if (dragKind === "folder" || draggedPath !== null) {
          const zone = dragZone(e);
          onDragTarget?.(null);
          if (zone === "into" && onDropFolderInto) onDropFolderInto(node, draggedPath);
          else onFolderReorderDrop?.(node, zone === "into" ? "below" : zone);
          return;
        }
        const zone = dragZone(e);
        onDragTarget?.(null);
        if (zone === "into") onDropNote?.(node.path);
        else onFolderReorderDrop?.(node, zone);
      }}
      role="treeitem"
      aria-expanded={empty ? undefined : expanded}
      aria-level={hierarchy?.level}
      aria-posinset={hierarchy?.posInSet}
      aria-setsize={hierarchy?.setSize}
      // Roving tabindex (myne-md/myne#728): a folder row is focusable, so
      // arrow navigation inside the tree can land on it and Left/Right can
      // collapse or expand it. Never 0: the note rows own the list's single
      // Tab stop, and the tree container owns it when no row does.
      tabIndex={-1}
      data-testid="notes.folder-row"
      data-folder-path={node.path}
      // The toggle is keyed by `node.key`, not by the path (a folded key), and
      // the tree's keyboard handler needs the value the toggle wants rather
      // than a value it would have to re-derive.
      data-folder-key={node.key}
      data-folder-empty={empty ? "true" : undefined}
      title={node.path}
    >
      {reorderPlace && (
        <div style={insertionLineStyle(reorderPlace)} aria-hidden="true" />
      )}
      {/* MYND-627: a colour tints the row's OWN icon rather than adding a
          separate dot beside it. The dot cost a fixed slice of horizontal
          width on every coloured row -- painful in a narrow sidebar and worse
          on mobile -- to say something the icon that is already there can say
          for free. The title text stays in the ink ramp either way, so the
          PRODUCT.md rule that colour never tints prose still holds. */}
      {/* `data-color-slot` stays the machine-readable marker for the row's
          colour even though the paint moved from a dot onto the icon — E2E and
          the component tests locate colour by it. */}
      <span data-color-slot={colorSlot} style={{ display: "inline-flex", flexShrink: 0 }}>
        {iconName ? (
          <FolderGlyph
            name={iconName}
            size={17}
            style={{ color: colorSlot ? labelColorVar(colorSlot) : "var(--fg-3)" }}
          />
        ) : (
          <FolderIcon open={expanded} colorSlot={colorSlot} />
        )}
      </span>
      {renaming ? (
        <input
          ref={inputRef}
          type="text"
          defaultValue={node.name}
          style={renameInputStyle}
          onKeyDown={onKeyDown}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => {
            const v = inputRef.current?.value.trim() ?? "";
            if (v.length > 0 && v !== node.name) onCommitRename?.(node, v);
            else onCancelRename?.();
          }}
        />
      ) : (
        <>
          <span style={empty ? emptyNameStyle : nameGrowStyle}>
            <bdi>{node.name}</bdi>
          </span>
          {empty && (
            <span style={emptyHintStyle}>{t("notes.folderRow.empty")}</span>
          )}
          {node.indexNoteId !== null ? (
            onOpenIndexNote && (
              <button
                type="button"
                style={indexAffordanceBaseStyle}
                data-testid="notes.folder-index-affordance"
                data-folder-path={node.path}
                title={t("notes.folderRow.openFolderNote")}
                aria-label={t("notes.folderRow.openFolderNote")}
                onClick={(e) => {
                  // Never toggle collapse — opening the index note is its own
                  // action (MYND-370).
                  e.stopPropagation();
                  onOpenIndexNote(node.indexNoteId as string);
                }}
              >
                <Icon name="book-open" size={13} />
              </button>
            )
          ) : (
            onCreateFolderNote &&
            hoverPaint && (
              <button
                type="button"
                style={indexAffordanceBaseStyle}
                data-testid="notes.folder-index-affordance"
                data-folder-path={node.path}
                title={t("notes.folderRow.createFolderNote")}
                aria-label={t("notes.folderRow.createFolderNote")}
                onClick={(e) => {
                  e.stopPropagation();
                  onCreateFolderNote(node.path);
                }}
              >
                {/* Icon only (MYND-622). This used to carry a "folder note"
                    text label, which meant every folder the pointer crossed
                    grew a word — noisy on a tree you are scanning rather than
                    reading, and inconsistent with the has-a-folder-note state
                    next door, which is already icon-only. The `title` +
                    `aria-label` still name the action on dwell and to a screen
                    reader, so nothing is lost but the constant flicker. */}
                <Icon name="book-open" size={13} />
              </button>
            )
          )}
        </>
      )}
      {/* Disclosure chevron, right-most: the grown name (or the rename input's
          own `flex:1`) pushes it — and the folder-note affordance — to the far
          right. Empty folders don't disclose, so they show none. */}
      {!empty && <Chevron collapsed={collapsed} />}
    </div>
  );
}
