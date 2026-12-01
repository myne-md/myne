// `<CoverPicker>` — pick a cover image for a cards-view note (Saved Views
// follow-on). A desktop modal carve-out (ModalShell, same as TemplatesManager)
// with THREE entry paths in one surface:
//   1. an image grid of the vault's existing attachments (`catalogList`, filtered
//      to `image/*`) — click a tile to choose it;
//   2. "Upload" — the native file picker → `attachment_import` → choose;
//   3. drag-drop a file anywhere on the modal body → import → choose.
//
// The component is presentation + import only: it hands the chosen attachment
// `{ id, filename }` to `onPick`; the caller (PaneView's ViewHost) writes the
// note's frontmatter via `setNoteCover`. `onRemove` (when a cover already exists)
// clears it.
//
// Reuses the attachment epic's pieces verbatim: `AttachmentThumbnail` for the
// image render (`attachment://` decrypt), `importMany` for the import IPC,
// `kindOf` for the image filter. No new capability, no new IPC.

import {
  useCallback,
  useEffect,
  useState,
  type CSSProperties,
  type DragEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { pickFiles } from "../../platform/filePicker";
import { ModalShell } from "../primitives/ModalShell";
import { Button } from "../primitives/Button";
import { AttachmentThumbnail } from "./AttachmentThumbnail";
import { useWarmAttachmentRefs } from "./useWarmAttachmentRefs";
import { kindOf } from "./format";
import { catalogList, type CatalogEntry } from "../../lib/attachments";
import {
  compressionNoticeMessage,
  importMany,
  summarizeCompressedAttachments,
  type ImportSource,
} from "../../editor/attachments/insert";
import { showAttachmentToast } from "../../editor/attachments/toast";

/** The minimal attachment shape the caller needs to write a cover reference. */
export interface CoverChoice {
  id: string;
  filename: string;
}

export interface CoverPickerProps {
  open: boolean;
  /** Whether the note already has a cover (enables the "Remove cover" action). */
  hasCover: boolean;
  onClose: () => void;
  /** Chosen attachment → caller writes the note's cover frontmatter. */
  onPick: (choice: CoverChoice) => void;
  /** Clear the note's cover (only meaningful when `hasCover`). */
  onRemove: () => void;
}

/** The dialog's actions, pinned to the bottom edge: as a band across the top they
 *  sat above a grid that scrolled under them, and the row an eye needs to leave
 *  was the one that moved away. */
const FOOTER_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "var(--space-3) var(--space-5)",
  borderTop: "1px solid var(--line-1)",
  flex: "0 0 auto",
};

const BODY_STYLE: CSSProperties = {
  flex: "1 1 auto",
  minHeight: 0,
  overflowY: "auto",
  padding: "var(--space-4) var(--space-5)",
};

const GRID_STYLE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))",
  gap: "var(--space-3)",
};

const TILE_STYLE: CSSProperties = {
  display: "block",
  width: "100%",
  aspectRatio: "1 / 1",
  padding: 0,
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-2)",
  overflow: "hidden",
  background: "var(--paper-2)",
  cursor: "pointer",
};

const STATE_STYLE: CSSProperties = {
  textAlign: "center",
  color: "var(--fg-3)",
  fontSize: "var(--text-sm)",
  lineHeight: 1.6,
  padding: "12vh var(--space-5) 0",
};

const DROP_HINT_STYLE: CSSProperties = {
  ...STATE_STYLE,
  border: "1px dashed var(--accent)",
  borderRadius: "var(--radius-2)",
  padding: "var(--space-5)",
  margin: "var(--space-4)",
  color: "var(--accent)",
};

/** Read a dropped/selected File into the `{kind:"bytes"}` import source. */
async function fileToSource(file: File): Promise<ImportSource> {
  const buf = new Uint8Array(await file.arrayBuffer());
  return { kind: "bytes", bytes: Array.from(buf), filename: file.name || null };
}

function firstOk(
  outcomes: Awaited<ReturnType<typeof importMany>>,
): CoverChoice | null {
  for (const o of outcomes) {
    if (o.ok) return { id: o.attachment.id, filename: o.attachment.filename };
  }
  return null;
}

/**
 * Announce ingest-time compression, if any of these imports was compressed.
 *
 * A cover image goes through the same shared-core import as a pasted one, so it
 * is downscaled and re-encoded on the same terms — and the original bytes are
 * not kept. `decisions.md` 2026-07-30 makes a notice at import the thing that
 * stands in for a consent gate, which means it is owed on every route that
 * imports, not only the ones inside the editor. Reuses the editor's attachment
 * toast rather than introducing a second notice surface with its own wording.
 */
function discloseCompression(outcomes: Awaited<ReturnType<typeof importMany>>): void {
  const summary = summarizeCompressedAttachments(
    outcomes.flatMap((o) => (o.ok ? [o.attachment] : [])),
  );
  if (summary !== null) showAttachmentToast(compressionNoticeMessage(summary));
}

export function CoverPicker({
  open,
  hasCover,
  onClose,
  onPick,
  onRemove,
}: CoverPickerProps) {
  const { t } = useTranslation();
  // `null` = loading; `[]` = loaded-but-empty.
  const [images, setImages] = useState<CatalogEntry[] | null>(null);
  // #263: a surface that renders thumbnails warms the ids it renders. No-op on
  // desktop.
  //
  // `windowed` (myne#388). "Scoped to the images actually listed, never the
  // whole catalog" was a distinction without a difference here: the list IS
  // `catalogList()` filtered to images, i.e. every image in the vault, which on
  // a photo-heavy vault is the largest of the three sets.
  const { warmKey, observeItem } = useWarmAttachmentRefs(
    (images ?? []).map((i) => i.id),
    { windowed: true },
  );
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setImages(null);
    void catalogList()
      .then((entries) =>
        setImages(entries.filter((e) => kindOf(e.content_type) === "image")),
      )
      .catch(() => setImages([]));
  }, [open]);

  const handleUpload = useCallback(async () => {
    setBusy(true);
    try {
      // Through the picker seam, not `dialog.open` (phase3-web-client task 76):
      // the result is an opaque handle rather than a path, so this compiles for
      // a browser instead of handing a filename to something expecting a path.
      const selected = await pickFiles({ multiple: false });
      if (selected === null || selected.length === 0) return; // cancelled
      const sources: ImportSource[] = selected.map((file) => ({ kind: "picked", file }));
      const outcomes = await importMany(sources);
      discloseCompression(outcomes);
      const choice = firstOk(outcomes);
      if (choice !== null) onPick(choice);
    } catch {
      /* picker / import failure surfaces via backend tracing */
    } finally {
      setBusy(false);
    }
  }, [onPick]);

  const handleDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length === 0) return;
      setBusy(true);
      try {
        const sources = await Promise.all(files.map(fileToSource));
        const outcomes = await importMany(sources);
        discloseCompression(outcomes);
        const choice = firstOk(outcomes);
        if (choice !== null) onPick(choice);
      } catch {
        /* import failure surfaces via backend tracing */
      } finally {
        setBusy(false);
      }
    },
    [onPick],
  );

  return (
    <ModalShell
      open={open}
      title={t("attachments.coverPicker.title")}
      onClose={onClose}
      labelId="cover-picker-title"
      width={560}
      height={560}
      closeLabel={t("common.close")}
      // The card's inset belongs to the grid alone, so the footer's band reaches
      // the card's edge instead of stopping at a padded body.
      bodyBleed
    >
      <div
        data-testid="cover-picker.modal"
        style={BODY_STYLE}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => void handleDrop(e)}
      >
        {dragging ? (
          <div style={DROP_HINT_STYLE}>{t("attachments.coverPicker.dropHint")}</div>
        ) : images === null ? (
          <div style={STATE_STYLE}>{t("common.loading")}</div>
        ) : images.length === 0 ? (
          <div style={STATE_STYLE} data-testid="cover-picker.empty">
            {t("attachments.coverPicker.empty")}
          </div>
        ) : (
          <div style={GRID_STYLE}>
            {images.map((img) => (
              <button
                // #263: the key changes on this tile's own cold→warm
                // transition, so a tile that rendered before its blob URL
                // existed remounts once it does — and a scroll does not remount
                // the rest of the grid. Without the warm this grid was identical
                // blank boxes on web, with the filename only as a `title` — the
                // user picked a cover blind.
                key={warmKey(img.id)}
                ref={observeItem(img.id)}
                type="button"
                data-testid="cover-picker.image"
                data-att-id={img.id}
                title={img.filename}
                style={TILE_STYLE}
                disabled={busy}
                onClick={() => onPick({ id: img.id, filename: img.filename })}
              >
                <AttachmentThumbnail
                  id={img.id}
                  contentType={img.content_type}
                  filename={img.filename}
                  size={120}
                />
              </button>
            ))}
          </div>
        )}
      </div>

      <div style={FOOTER_STYLE} data-testid="cover-picker.actions">
        {/* Remove sits left of the picker's own action: destructive first, the
            way every confirm pair in this app reads. */}
        {hasCover && (
          <Button variant="secondary" data-testid="cover-picker.remove" onClick={onRemove}>
            {t("attachments.coverPicker.removeCover")}
          </Button>
        )}
        <Button
          variant="primary"
          icon="file-plus"
          data-testid="cover-picker.upload"
          disabled={busy}
          onClick={() => void handleUpload()}
        >
          {t("attachments.coverPicker.upload")}
        </Button>
      </div>
    </ModalShell>
  );
}
