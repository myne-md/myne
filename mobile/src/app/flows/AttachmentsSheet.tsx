// Attachments library sheet (mobile) — lists the vault catalog (MYC1) with a
// decrypt thumbnail per row, and Insert / Rename / Delete actions. Reads through
// the shared `myne-core` attachments plugin; images are served by the in-app
// `attachment://` scheme (decrypt in RAM + re-sniff). Images/PDFs open the shared
// lightbox on tap; voice notes and MP4/WebM video get an inline play/pause tile
// (video shows a first-frame poster; no text-extraction).

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sheet, SheetHeader, Banner, Spinner, Button, Icon, LIST_TOP, SHEET_ACTIONS, SHEET_BODY, SHEET_LEAD, SHEET_TITLE } from "../../components";
import { ActionRow } from "./editor/sheets/ActionRow";
import { RowIconAction } from "../../components/RowIconAction";
import { catalogList, attachmentDelete, attachmentRename, attachmentSetFolders, attachmentUnusedList, attachmentCleanUnused, importFile, ATTACHMENT_ACCEPT, type CatalogEntry } from "../../lib/attachments";
import { attachmentSrc } from "../../lib/attachmentRef";
import { HAS_TAURI } from "../../lib/app-window";
import { formatBytes } from "../../lib/util";
import { usePrefs } from "../../lib/use-prefs";
import { registerDeliberateFolders } from "../../lib/prefs";
import { normalizeFolderPath } from "../../dialect/folderPath";
import { TranscriptSheet } from "./TranscriptSheet";
import { showAttachmentLightbox } from "@myne/editor/attachments/lightbox";
import { renderPdfFirstPage } from "@myne/editor/attachments/pdf-render";
import { tappable } from "../a11y/tappable";
import { folderMatchesScope } from "@myne/attachment-folder-scope";

const isImage = (t: string) => t.startsWith("image/");
/** PDFs render a first-page thumbnail (MYND-477) — parity with the desktop
 *  library — instead of the generic file glyph. */
const isPdf = (t: string) => t === "application/pdf";
/** Voice notes / audio (stored as `audio/wav`): an inline play/pause tile in the
 *  row rather than a lightbox — playback, not a focused visual preview. */
const isAudio = (t: string) => t.startsWith("audio/");
/** Video (MP4/WebM, myne#168): a first-frame poster + inline play/pause tile,
 *  mirroring {@link AudioTile}; the note's inline widget is the primary player,
 *  so no lightbox surface here (kept out of {@link previewKind}). */
const isVideo = (t: string) => t.startsWith("video/");
/** Which preview the shared lightbox can show for a content-type (else null).
 *  Audio is deliberately excluded here — it is handled by {@link AudioTile}. */
const previewKind = (t: string): "image" | "pdf" | null =>
  t === "application/pdf" ? "pdf" : t.startsWith("image/") ? "image" : null;
/** Open the shared image/PDF lightbox (same preview as tapping an embed in a note). */
const openPreview = (e: CatalogEntry) => {
  const kind = previewKind(e.content_type);
  if (kind) showAttachmentLightbox({ url: attachmentSrc(e.id), alt: e.filename, kind, id: e.id });
};

export function AttachmentsSheet({
  onClose,
  onInsert,
  onInsertText,
  onSavedNote,
  folders: vaultFolders,
  variant = "sheet",
}: {
  onClose: () => void;
  /** When provided, each row shows an "Insert" action that embeds the
   *  attachment into the open note. Omitted for the top-level library (browse /
   *  rename / delete only). */
  onInsert?: (id: string, filename: string) => void;
  /** When provided (in-editor context), a finished audio transcript shows an
   *  "Insert transcript into note" action that appends the TEXT to the open note
   *  (MYND-563). Distinct from `onInsert`, which embeds an attachment reference.
   *  Omitted for the top-level Files library, where there is no open note. */
  onInsertText?: (text: string) => void;
  /** When provided, a transcript saved as a note is handed back so the caller
   *  can open it. Present in both entry contexts: saving a transcript is an
   *  action the Files tab offers too, where no note is open. */
  onSavedNote?: (noteId: string) => void;
  /** The VAULT's folder paths (`EditorFlow`'s `moveFolderPaths`): the folders a
   *  note can live in, which is the set desktop files a library attachment into
   *  too. Before this the picker offered only folders the catalog already held a
   *  file in, so a folder could not be created or even named from the phone: the
   *  parity gap the owner hit on 2026-12-04 ("folder sistemi mobile hiç parity
   *  yazılmamış"). */
  folders?: readonly string[];
  /** `"sheet"` = floating modal (in-editor insert picker). `"page"` = full
   *  bottom-tab page (the top-level Files library). */
  variant?: "sheet" | "page";
  /** The page variant pays for the status bar only when NOTHING renders above it.
   *  Under the AppHeader that header already carries the clearance, and a second
   *  inset pushed the Files title a whole header-height down the page (owner,
   *  2026-11-27 round 3: "files gibi bazı yerlerde ... çözülüyor olsun her
   *  sayfada"). */
}) {
  const { t } = useTranslation();
  // Transcription visibility is gated on the pref (MYND-563; the backend
  // re-reads it host-side, so this only governs whether the action shows).
  const { prefs } = usePrefs();
  const [entries, setEntries] = useState<CatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The folder scope, `null` for every folder (myne-md/myne#1075). A SUBTREE:
  // a term folder holds week folders under it, and scoping to the term means
  // the term.
  const [scope, setScope] = useState<string | null>(null);
  /** The folder-scope dropdown's sheet (see `scopeChips`). */
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  // The row a sheet is open for, one at a time: rename, move, or the delete
  // confirmation. These were INLINE row states until 2026-12-04 (a text field
  // replacing the title, a `Segmented` folder strip inside the row), which the
  // owner rejected: "inline action değil move ve rename bottom sheet olarak
  // açılsın".
  const [renameTarget, setRenameTarget] = useState<CatalogEntry | null>(null);
  const [renameText, setRenameText] = useState("");
  const [moveTarget, setMoveTarget] = useState<CatalogEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CatalogEntry | null>(null);
  // The move sheet's "new folder" field, open on demand.
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderText, setNewFolderText] = useState("");
  // Clean-unused review: the unused entries being confirmed for erase, or null.
  const [cleanup, setCleanup] = useState<CatalogEntry[] | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Direct upload from the sheet/page (no longer paperclip-only).
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // The audio attachment whose transcript sheet is open, or null (myne-md/myne#886).
  const [transcriptFor, setTranscriptFor] = useState<CatalogEntry | null>(null);

  async function reviewUnused() {
    setError(null);
    setNote(null);
    if (!HAS_TAURI) {
      setNote(t("attachments.needsApp"));
      return;
    }
    try {
      const unused = await attachmentUnusedList();
      if (unused.length === 0) setNote(t("attachments.noUnused"));
      else setCleanup(unused);
    } catch {
      setError(t("attachments.scanError"));
    }
  }

  async function eraseUnused() {
    if (cleanup === null) return;
    setCleaning(true);
    try {
      const res = await attachmentCleanUnused(cleanup.map((e) => e.id));
      setCleanup(null);
      setNote(t("attachments.erasedToast", { count: res.deleted }));
      load();
    } catch {
      setError(t("attachments.eraseError"));
    } finally {
      setCleaning(false);
    }
  }

  const load = useCallback(() => {
    if (!HAS_TAURI) {
      setEntries([]);
      return;
    }
    setError(null);
    void catalogList()
      .then((e) => setEntries([...e].sort((a, b) => b.created_at - a.created_at)))
      .catch(() => setError(t("attachments.readError")));
  }, [t]);
  useEffect(() => load(), [load]);

  /** Import a picked file into the vault (MYA1) and refresh the catalog so the
   *  new attachment appears in-place — the user no longer has to go through the
   *  editor paperclip to add a file. */
  async function upload(file: File) {
    if (!HAS_TAURI) {
      setError(t("attachments.needAppPreview"));
      return;
    }
    setError(null);
    setNote(null);
    setUploading(true);
    try {
      await importFile(file);
      load();
    } catch (e) {
      const kind = (e as { kind?: string })?.kind;
      setError(
        kind === "Oversize"
          ? t("attachments.tooLarge")
          : kind === "UnsupportedType"
            ? t("attachments.unsupported")
            : t("attachments.addError"),
      );
    } finally {
      setUploading(false);
    }
  }

  async function remove(id: string) {
    try {
      if (HAS_TAURI) await attachmentDelete(id);
      setEntries((es) => (es ?? []).filter((e) => e.id !== id));
    } catch {
      setError(t("attachments.deleteError"));
    }
  }

  function openRename(entry: CatalogEntry) {
    setRenameTarget(entry);
    setRenameText(entry.filename);
  }

  async function commitRename() {
    const target = renameTarget;
    if (target === null) return;
    const name = renameText.trim();
    setRenameTarget(null);
    if (name === "" || name === target.filename) return;
    try {
      if (HAS_TAURI) await attachmentRename(target.id, name);
      setEntries((es) => (es ?? []).map((e) => (e.id === target.id ? { ...e, filename: name } : e)));
    } catch {
      setError(t("attachments.renameError"));
    }
  }

  async function moveTo(id: string, folder: string) {
    setMoveTarget(null);
    setNewFolderOpen(false);
    setNewFolderText("");
    try {
      if (HAS_TAURI) await attachmentSetFolders([{ id, folder }]);
      setEntries((es) => (es ?? []).map((e) => (e.id === id ? { ...e, folder } : e)));
    } catch {
      setError(t("attachments.folderMoveFailed"));
    }
  }

  /** File the open row into a folder typed here, creating it when it is new.
   *  A created folder is registered as a DELIBERATE vault folder, so it outlives
   *  the file being moved out of it again and shows in the notes tree: an
   *  attachment folder is a vault folder (`AttachmentsLibrary`'s `folderPaths`
   *  read the same set on desktop). */
  async function moveToNewFolder() {
    const target = moveTarget;
    if (target === null) return;
    const path = normalizeFolderPath(newFolderText.trim());
    if (path === null) {
      setError(t("notes.folderManagement.illegalSegment"));
      return;
    }
    if (HAS_TAURI) {
      // Best effort by the classifier's own rule: the move below is the action,
      // and a folder that fails to be remembered still holds the file.
      await registerDeliberateFolders({ add: [path] }).catch(() => "failed");
    }
    await moveTo(target.id, path);
  }

  /** Every folder the move sheet offers: the vault's own folders, then any
   *  folder the catalog holds a file in that the tree does not know (a folder a
   *  computer assigned before the tree saw it). */
  const folders = [
    ...new Set([
      ...(vaultFolders ?? []),
      ...(entries ?? []).map((e) => e.folder ?? "").filter((f) => f !== ""),
    ]),
  ].sort((a, b) => a.localeCompare(b));

  const totalUnusedBytes = (cleanup ?? []).reduce((s, e) => s + e.size, 0);

  // Shared bits between the modal (sheet) and the full-page (Files tab) render.
  // `Clean unused` is a text link in the sheet header, a ghost bordered button on
  // the Files page (where it sits beside the primary Upload).
  const cleanBtn = (style: React.CSSProperties) =>
    cleanup ? (
      <button onClick={() => setCleanup(null)} style={style}>{t("common.cancel")}</button>
    ) : (
      <button onClick={() => void reviewUnused()} style={style}>{t("attachments.library.cleanUnused")}</button>
    );

  const uploadInput = (
    <input
      ref={fileRef}
      type="file"
      accept={ATTACHMENT_ACCEPT}
      style={{ display: "none" }}
      onChange={(e) => {
        const f = e.target.files?.[0];
        if (f) void upload(f);
        e.target.value = "";
      }}
    />
  );

  // Upload affordance — a text link in the sheet header, a filled primary button
  // on the Files page. Hidden during the clean-unused review (nothing to upload).
  const uploadBtn = (kind: "link" | "primary") =>
    cleanup ? null : (
      <button
        onClick={() => fileRef.current?.click()}
        disabled={uploading}
        style={
          kind === "primary"
            ? { ...uploadPrimaryStyle, opacity: uploading ? 0.6 : 1 }
            : { ...actionLink, opacity: uploading ? 0.5 : 1 }
        }
      >
        {kind === "primary" && (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }}>
            <path d="M12 16V4M7 9l5-5 5 5M5 20h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        {uploading ? t("sync.join.submitting") : t("attachments.coverPicker.upload")}
      </button>
    );

  const banner = (
    <>
      {error && (
        <div style={{ marginTop: 10, flex: "none" }}>
          <Banner kind="danger">{error}</Banner>
        </div>
      )}
      {note && !error && (
        <div style={{ marginTop: 10, flex: "none", fontSize: 13, color: "var(--fg-3)", textAlign: "center" }}>{note}</div>
      )}
    </>
  );

  const cleanupPanel = cleanup && (
    <div style={{ marginTop: 12, flex: "none" }}>
      <div style={{ fontSize: 14, lineHeight: 1.5, color: "var(--fg-2)" }}>
        {t("attachments.unusedSummary", { count: cleanup.length, size: formatBytes(totalUnusedBytes) })}
      </div>
      <button
        onClick={() => void eraseUnused()}
        disabled={cleaning}
        style={{ marginTop: 12, width: "100%", height: 48, border: "none", borderRadius: 8, background: "var(--danger)", color: "#fff", fontFamily: "var(--font-sans)", fontSize: 15, fontWeight: 600, cursor: "pointer", opacity: cleaning ? 0.5 : 1 }}
      >
        {t("attachments.eraseCta", { count: cleanup.length })}
      </button>
    </div>
  );

  // The folder scope: ONE row with the current scope on it, opening a sheet of
  // folders.
  //
  // It was a `Segmented` carrying every folder as a segment (owner, 2026-12-05:
  // "burda bi problem var"). With a real vault that is a horizontal strip of
  // twelve chips whose labels wrap to two lines, whose heights then disagree, and
  // which spends the top third of the list before a single file — exactly the
  // shape the tag browser replaced with a dropdown (item 14). One control, one
  // line, and the same vocabulary: the scope value is the folder PATH, which is
  // also what a move sends.
  const scopeLabelText = scope === null ? t("attachments.folderAll") : scope.replace(/\/$/, "");
  const scopeChips = !cleanup && folders.length > 0 && (
    <>
      <div data-testid="files.folder-scope" style={{ flex: "none", paddingTop: "var(--space-2)", display: "flex" }}>
        <Button
          variant="secondary"
          full={false}
          data-testid="files.folder-scope-trigger"
          aria-haspopup="dialog"
          aria-expanded={scopeMenuOpen}
          aria-label={t("attachments.folderScope")}
          onClick={() => setScopeMenuOpen(true)}
          style={{ minHeight: 34, height: 34, padding: "0 10px", gap: 4, fontSize: 13, maxWidth: "100%" }}
        >
          <Icon name="folder" size={14} color="var(--fg-3)" />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{scopeLabelText}</span>
          <Icon name="chevron-down" size={14} color="var(--fg-3)" />
        </Button>
      </div>
      {/* Mounted only while open: `Sheet` paints its scrim on mount, so an
          always-rendered one would put a modal over the whole list (a browser
          caught this; jsdom cannot, because nothing intercepts a pointer there). */}
      {scopeMenuOpen && (
      <Sheet onClose={() => setScopeMenuOpen(false)} padded>
        <SheetHeader
          title={t("attachments.folderScope")}
          actionLabel={t("common.done")}
          onAction={() => setScopeMenuOpen(false)}
        />
        <ActionRow
          icon={scope === null ? "check" : "folder"}
          label={t("attachments.folderAll")}
          testId="files.folder-scope-all"
          onClick={() => {
            setScope(null);
            setScopeMenuOpen(false);
          }}
        />
        {folders.map((folder) => (
          <ActionRow
            key={folder}
            icon={scope === folder ? "check" : "folder"}
            label={folder.replace(/\/$/, "")}
            testId={`files.folder-scope-${folder}`}
            onClick={() => {
              setScope(folder);
              setScopeMenuOpen(false);
            }}
          />
        ))}
      </Sheet>
      )}
    </>
  );

  const listInner = (
    <>
        {scopeChips}
        {cleanup ? (
          cleanup.map((e) => (
            <div key={e.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 4px", borderTop: "1px solid var(--line-1)" }}>
              <div style={{ width: 36, height: 36, borderRadius: 8, background: "var(--bg-2)", flexShrink: 0, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" }}>
                {isImage(e.content_type) ? (
                  <img src={attachmentSrc(e.id)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                ) : isPdf(e.content_type) ? (
                  <PdfThumbnail id={e.id} size={36} glyphSize={18} />
                ) : (
                  <FileGlyph size={18} />
                )}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 15, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.filename}</div>
                <div style={{ fontSize: 12, color: "var(--fg-3)" }}>{formatBytes(e.size)}</div>
              </div>
            </div>
          ))
        ) : entries === null ? (
          <div style={{ display: "flex", justifyContent: "center", padding: 30 }}>
            <Spinner />
          </div>
        ) : entries.length === 0 ? (
          // No wash and no stretch: the message holds the middle of the pane the
          // list will occupy (owner, 2026-11-27 round 4), rather than sitting as
          // a caption under the header.
          <div style={{ // `height: 100%` (not `minHeight`) because the scroll container around it is a
          // block box with a definite height: a percentage resolves there and the
          // message truly holds the middle of the pane.
          height: "100%", display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center", padding: "30px 20px", color: "var(--fg-3)", fontSize: 14, lineHeight: 1.55 }}>
            {t("attachments.emptyState")}
          </div>
        ) : (
          entries
            .filter((e) => scope === null || folderMatchesScope(e.folder ?? "", scope))
            .map((e) => {
            // The row's activation depends on what the file IS: an image/PDF
            // opens the shared lightbox, an audio attachment opens its transcript
            // sheet (myne-md/myne#886: the row is the entry point, replacing the
            // permanent per-row Transcribe button), and video is inert (it plays
            // in its tile). An audio row stays tappable even with speech-to-text
            // off: the setting hides the Transcribe ACTION, and reading a
            // transcript that already exists needs no engine (the sheet decides
            // which of the two it is showing, after probing the cache).
            const rowActivate =
              isAudio(e.content_type)
                ? () => setTranscriptFor(e)
                : previewKind(e.content_type)
                  ? () => openPreview(e)
                  : undefined;
            return (
            <div key={e.id} style={{ borderTop: "1px solid var(--line-1)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 4px" }}>
              <div
                // Conditionally a control (myne#728, task 16): audio and video
                // tiles carry their own transport inside, so the thumbnail is
                // not a preview target for them and must not announce itself
                // as one. `tappable` returns null there and the div stays a
                // plain box.
                //
                // Labelled, unlike every row below, and this is the case the
                // helper's comment warns about in reverse: the tile's contents
                // are an `<img alt="">` or a glyph, so there IS no text to take
                // a name from.
                // Conditionally a control (myne#728, task 16), and only when the
                // lightbox can actually show the file: audio and video carry
                // their own transport inside the tile, and a generic file has no
                // preview at all, so neither may announce itself as one (a
                // "Preview invoice.zip" button that does nothing is worse than
                // no button). `tappable` returns null when `onActivate` is
                // absent, so the div stays a plain box.
                //
                // Labelled, unlike every row below, and this is the case the
                // helper's comment warns about in reverse: the tile's contents
                // are an `<img alt="">` or a glyph, so there IS no text to take
                // a name from.
                {...(tappable({
                  onActivate:
                    previewKind(e.content_type) === null ? undefined : () => openPreview(e),
                  label: t("attachments.library.previewNamed", { name: e.filename }),
                }) ?? {})}
                style={{ width: 44, height: 44, borderRadius: 8, background: "var(--bg-2)", flexShrink: 0, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", cursor: previewKind(e.content_type) ? "pointer" : "default" }}
              >
                {isImage(e.content_type) ? (
                  <img src={attachmentSrc(e.id)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                ) : isAudio(e.content_type) ? (
                  <AudioTile id={e.id} filename={e.filename} />
                ) : isVideo(e.content_type) ? (
                  <VideoTile id={e.id} filename={e.filename} />
                ) : isPdf(e.content_type) ? (
                  <PdfThumbnail id={e.id} size={44} glyphSize={20} />
                ) : (
                  <FileGlyph size={20} />
                )}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  {...(tappable({ onActivate: rowActivate }) ?? {})}
                  data-testid="files.row-open"
                  data-attachment-id={e.id}
                  style={{ cursor: rowActivate ? "pointer" : "default" }}
                >
                  <div style={{ fontSize: 15, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.filename}</div>
                  <div style={{ fontSize: 12, color: "var(--fg-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {formatBytes(e.size)}
                    {e.folder ? ` · ${e.folder.replace(/\/$/, "")}` : ""}
                  </div>
                </div>
              </div>
              <div
                data-testid={`files.row-actions.${e.id}`}
                style={{ display: "flex", gap: 0, flexShrink: 0 }}
              >
                {onInsert && (
                  <RowIconAction icon="file-plus" label={t("attachments.insert")} onClick={() => onInsert(e.id, e.filename)} />
                )}
                {/* Icons, not words (owner, 2026-12-04: "move rename delete yazı
                    olarak değil ikon olarak olsun"), and each opens its own bottom
                    sheet instead of editing the row in place. */}
                <RowIconAction icon="folder" label={t("attachments.move")} onClick={() => setMoveTarget(e)} testId={`files.row-move.${e.id}`} />
                <RowIconAction icon="edit" label={t("common.rename")} onClick={() => openRename(e)} testId={`files.row-rename.${e.id}`} />
                <RowIconAction icon="trash" label={t("attachments.deleteDialog.delete")} onClick={() => setDeleteTarget(e)} danger testId={`files.row-delete.${e.id}`} />
              </div>
            </div>
            </div>
            );
          })
        )}
    </>
  );

  const title = cleanup ? t("attachments.library.cleanUnused") : variant === "page" ? t("settings.shell.panels.files") : t("attachments.library.title");

  // The transcript reader is mounted in BOTH entry contexts (the full-screen
  // Files page and the in-editor insert sheet). Its own Sheet floats above this
  // one, so it is rendered here once rather than duplicated per branch.
  const transcriptSheet = transcriptFor !== null && (
    <TranscriptSheet
      attachmentId={transcriptFor.id}
      filename={transcriptFor.filename}
      transcriptionEnabled={prefs.transcription_enabled}
      onInsertText={onInsertText}
      onSavedNote={onSavedNote}
      onClose={() => setTranscriptFor(null)}
    />
  );

  // ── The row's three sheets: rename, move, delete-confirm ───────────────────
  // Rendered from BOTH entry contexts (the Files page and the in-editor insert
  // sheet), because the rows are the same rows.
  const moveFolders = moveTarget === null ? [] : folders;
  const rowSheets = (
    <>
      {renameTarget !== null && (
        <Sheet onClose={() => setRenameTarget(null)}>
          {() => (
            <>
              <div style={SHEET_TITLE}>{t("editor.attachment.rename.title")}</div>
              <input
                data-testid="files.rename-input"
                aria-label={t("editor.attachment.rename.title")}
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void commitRename(); }}
                autoFocus
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                style={{ marginTop: 14, width: "100%", height: 48, border: "1px solid var(--line-2)", borderRadius: 8, background: "var(--bg-1)", padding: "0 14px", fontFamily: "var(--font-sans)", fontSize: 16, color: "var(--fg-1)", outline: "none", boxSizing: "border-box" }}
              />
              <div style={{ ...SHEET_ACTIONS, flexDirection: "row" }}>
                <Button variant="primary" data-testid="files.rename-save" onClick={() => void commitRename()}>
                  {t("common.rename")}
                </Button>
                <Button variant="secondary" onClick={() => setRenameTarget(null)}>
                  {t("common.cancel")}
                </Button>
              </div>
            </>
          )}
        </Sheet>
      )}

      {moveTarget !== null && (
        <Sheet onClose={() => { setMoveTarget(null); setNewFolderOpen(false); setNewFolderText(""); }}>
          {() => (
            <>
              <div style={SHEET_TITLE}>{t("attachments.move")}</div>
              <div style={{ ...SHEET_BODY, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{moveTarget.filename}</div>
              <div
                data-testid="files.move-folders"
                style={{ marginTop: 14, maxHeight: "44vh", overflowY: "auto", border: "1px solid var(--line-1)", borderRadius: 10 }}
              >
                <FolderChoice
                  label={t("attachments.folderRoot")}
                  active={(moveTarget.folder ?? "") === ""}
                  onClick={() => void moveTo(moveTarget.id, "")}
                  testId="files.move-root"
                />
                {moveFolders.map((f) => (
                  <FolderChoice
                    key={f}
                    label={f.replace(/\/$/, "")}
                    active={moveTarget.folder === f}
                    onClick={() => void moveTo(moveTarget.id, f)}
                    testId={`files.move-folder.${f}`}
                  />
                ))}
              </div>
              {/* A folder that does not exist yet is created here, which is the
                  half of the desktop library the phone was missing: naming a
                  folder is how one comes into being, and the same name is what
                  the notes tree shows. */}
              {newFolderOpen ? (
                <div style={{ marginTop: 10 }}>
                  <input
                    data-testid="files.new-folder-input"
                    aria-label={t("common.newfolder")}
                    value={newFolderText}
                    onChange={(e) => setNewFolderText(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") void moveToNewFolder(); }}
                    placeholder={t("common.newfolder")}
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    style={{ width: "100%", height: 48, border: "1px solid var(--line-2)", borderRadius: 8, background: "var(--bg-1)", padding: "0 14px", fontFamily: "var(--font-sans)", fontSize: 16, color: "var(--fg-1)", outline: "none", boxSizing: "border-box" }}
                  />
                  <div style={{ ...SHEET_ACTIONS, flexDirection: "row" }}>
                    <Button variant="primary" data-testid="files.new-folder-save" onClick={() => void moveToNewFolder()}>
                      {t("common.newfolder")}
                    </Button>
                    <Button variant="secondary" onClick={() => { setNewFolderOpen(false); setNewFolderText(""); }}>
                      {t("common.cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <button
                  data-testid="files.new-folder"
                  onClick={() => setNewFolderOpen(true)}
                  style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10, width: "100%", height: 48, border: "none", background: "transparent", color: "var(--accent)", fontFamily: "var(--font-sans)", fontSize: 15, fontWeight: 600, cursor: "pointer", padding: "0 4px" }}
                >
                  <Icon name="folder-plus" size={18} />
                  {t("common.newfolder")}
                </button>
              )}
            </>
          )}
        </Sheet>
      )}

      {deleteTarget !== null && (
        <Sheet onClose={() => setDeleteTarget(null)}>
          {(close) => (
            <>
              <div style={SHEET_TITLE}>{t("attachments.deleteDialog.title")}</div>
              <div data-testid="files.delete-body" style={SHEET_LEAD}>
                {deleteTarget.filename}
              </div>
              <div style={SHEET_BODY}>{t("attachments.deleteDialog.confirmPrompt")}</div>
              <div style={SHEET_ACTIONS}>
                <Button
                  variant="danger"
                  data-testid="files.delete-confirm"
                  onClick={() => { const id = deleteTarget.id; setDeleteTarget(null); void remove(id); }}
                >
                  {t("attachments.deleteDialog.delete")}
                </Button>
                <Button variant="secondary" data-testid="files.delete-cancel" onClick={close}>
                  {t("common.cancel")}
                </Button>
              </div>
            </>
          )}
        </Sheet>
      )}
    </>
  );

  if (variant === "page") {
    return (
      <>
        {uploadInput}
        {/* Sits under the shared AppHeader (Files tab), so no safe-area top here. */}
        <div data-testid="files.page" style={{ flex: "none", paddingTop: LIST_TOP, paddingInline: 20 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)" }}>
            <h1 style={{ margin: 0, fontSize: 32, fontWeight: 700, letterSpacing: "-0.025em", color: "var(--fg-display)" }}>{title}</h1>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
              {cleanBtn(ghostBtnStyle)}
              {uploadBtn("primary")}
            </div>
          </div>
          {banner}
          {cleanupPanel}
        </div>
        <div style={{ overflowY: "auto", flex: 1, minHeight: 0, padding: "12px 20px 0" }}>{listInner}</div>
        {transcriptSheet}
        {rowSheets}
      </>
    );
  }

  return (
    <>
    <Sheet onClose={onClose} style={{ maxHeight: "82%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      {uploadInput}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flex: "none" }}>
        <span style={{ width: 90 }}>{uploadBtn("link")}</span>
        <span style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)" }}>{title}</span>
        <span style={{ width: 90, textAlign: "end" }}>{cleanBtn(actionLink)}</span>
      </div>
      {banner}
      {cleanupPanel}
      <div style={{ marginTop: 12, overflowY: "auto", flex: 1, minHeight: 0 }}>{listInner}</div>
    </Sheet>
    {transcriptSheet}
    {rowSheets}
    </>
  );
}

/** Inline play/pause tile for a voice note / audio attachment — the row thumbnail
 *  slot (44×44). Mirrors the desktop library's AudioThumbnail: a hidden `<audio>`
 *  streams the decrypted bytes from the in-app `attachment://` scheme (allowed by
 *  the CSP `media-src`), and playback is paused on unmount so the sound stops —
 *  and the decoded buffer is released — when the row scrolls out or the tab
 *  closes (playback-residue discipline). */
function AudioTile({ id, filename }: { id: string; filename: string }) {
  const { t } = useTranslation();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);

  // Stop playback when the tile unmounts (row scrolled away / Files tab closed).
  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.pause();
  }, []);

  const toggle = (ev: React.MouseEvent) => {
    // Don't let the tap bubble to the row (openPreview / rename) or select text.
    ev.preventDefault();
    ev.stopPropagation();
    const audio = audioRef.current;
    if (audio === null) return;
    if (audio.paused) {
      void audio.play();
      setPlaying(true);
    } else {
      audio.pause();
      setPlaying(false);
    }
  };

  return (
    <>
      <audio
        ref={audioRef}
        src={attachmentSrc(id)}
        preload="none"
        onEnded={() => setPlaying(false)}
        style={{ display: "none" }}
      />
      <button
        type="button"
        onClick={toggle}
        data-testid="files.audio-play"
        data-attachment-id={id}
        aria-label={playing ? t("attachments.pauseLabel", { filename }) : t("attachments.playLabel", { filename })}
        style={{ width: "100%", height: "100%", border: "none", background: "transparent", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0, color: "var(--accent)" }}
      >
        {playing ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="6" y="5" width="4" height="14" rx="1" />
            <rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
        ) : (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5v14l11-7z" />
          </svg>
        )}
      </button>
    </>
  );
}

/** First-frame poster + inline play/pause tile for a video attachment (MP4/WebM,
 *  myne#168) — the row thumbnail slot (44×44). Mirrors {@link AudioTile}: a
 *  `<video preload="metadata">` (served by the in-app `attachment://` scheme,
 *  allowed by the CSP `media-src`) paints the first frame as a poster and plays
 *  in place on tap; playback is paused on unmount so the decode buffer is released
 *  when the row scrolls out or the tab closes (playback-residue discipline). The
 *  note's inline widget is the primary player; an undecodable file (e.g. WebM
 *  under iOS WKWebView) simply shows no frame here and degrades to the file card
 *  in the note. */
function VideoTile({ id, filename }: { id: string; filename: string }) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);

  // Stop playback (release the decode buffer) when the tile unmounts.
  useEffect(() => {
    const video = videoRef.current;
    return () => video?.pause();
  }, []);

  const toggle = (ev: React.MouseEvent) => {
    // Don't let the tap bubble to the row (openPreview / rename) or select text.
    ev.preventDefault();
    ev.stopPropagation();
    const video = videoRef.current;
    if (video === null) return;
    if (video.paused) {
      void video.play();
      setPlaying(true);
    } else {
      video.pause();
      setPlaying(false);
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      data-testid="files.video-play"
      data-attachment-id={id}
      aria-label={playing ? t("attachments.pauseLabel", { filename }) : t("attachments.playLabel", { filename })}
      style={{ width: "100%", height: "100%", border: "none", background: "transparent", padding: 0, position: "relative", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}
    >
      <video
        ref={videoRef}
        src={attachmentSrc(id)}
        preload="metadata"
        playsInline
        onEnded={() => setPlaying(false)}
        style={{ width: "100%", height: "100%", objectFit: "cover" }}
      />
      {!playing && (
        <span
          aria-hidden="true"
          style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.28)", color: "#fff" }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5v14l11-7z" />
          </svg>
        </span>
      )}
    </button>
  );
}

/** The generic document glyph — the always-works fallback for non-image,
 *  non-audio files and for a PDF whose first page can't render. */
function FileGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M14 3v5h5M7 3h8l5 5v11a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" fill="none" stroke="var(--fg-3)" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

/** PDF tile: renders the decrypted first page to a canvas via the shared
 *  `renderPdfFirstPage()` (SYNC-5) and paints it as an `<img>` data URL — the
 *  same reusable render path the desktop library uses (MYND-477). Any failure
 *  (pdf.js absent, parse error, unmount abort) falls back to {@link FileGlyph};
 *  `renderPdfFirstPage` rejects rather than throwing, so the catch is the
 *  mandatory fallback. The render is aborted on unmount (row scrolled away). */
function PdfThumbnail({ id, size, glyphSize }: { id: string; size: number; glyphSize: number }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    void renderPdfFirstPage({ url: attachmentSrc(id), width: size, signal: controller.signal })
      .then((canvas) => {
        if (!cancelled) setSrc(canvas.toDataURL("image/png"));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [id, size]);

  // Until the first page resolves (or on any failure), show the generic glyph —
  // it doubles as the loading placeholder and the terminal fallback.
  if (failed || src === null) return <FileGlyph size={glyphSize} />;
  return <img src={src} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />;
}

const actionLink: React.CSSProperties = { border: "none", background: "transparent", color: "var(--accent)", fontSize: 14, fontWeight: 600, cursor: "pointer", padding: 0 };

// Files-page primary Upload button (filled accent) + ghost bordered Clean-unused.
const uploadPrimaryStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 6, height: 36, border: "none", borderRadius: 10,
  background: "var(--accent)", color: "var(--accent-on)", padding: "0 14px",
  fontFamily: "var(--font-sans)", fontSize: 14, fontWeight: 600, cursor: "pointer",
};
const ghostBtnStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", height: 36, border: "1px solid var(--line-2)",
  borderRadius: 10, background: "transparent", color: "var(--fg-2)", padding: "0 14px",
  fontFamily: "var(--font-sans)", fontSize: 14, fontWeight: 600, cursor: "pointer",
};

/** One row action: a glyph button (no label), 34px square inside a 44px touch
 *  target, so four of them still fit beside a filename on a 390pt phone. The
 *  label is the accessible name only. */

/** One folder in the move sheet's list: name + the tick on the row's current
 *  folder. A row rather than a `Segmented`, because the list is as long as the
 *  vault's folder tree and a horizontal strip of chips cuts it off. */
function FolderChoice({
  label,
  active,
  onClick,
  testId,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-pressed={active}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        width: "100%",
        minHeight: 48,
        border: "none",
        borderTop: "1px solid var(--line-1)",
        background: active ? "var(--accent-soft)" : "transparent",
        color: active ? "var(--accent)" : "var(--fg-1)",
        fontFamily: "var(--font-sans)",
        fontSize: 15,
        fontWeight: active ? 600 : 400,
        cursor: "pointer",
        padding: "0 14px",
        textAlign: "start",
      }}
    >
      <Icon name="folder" size={16} />
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      {active && <Icon name="check" size={16} />}
    </button>
  );
}
