// Attachments library sheet (mobile) — lists the vault catalog (MYC1) with a
// decrypt thumbnail per row, and Insert / Rename / Delete actions. Reads through
// the shared `myne-core` attachments plugin; images are served by the in-app
// `attachment://` scheme (decrypt in RAM + re-sniff). Images/PDFs open the shared
// lightbox on tap; voice notes and MP4/WebM video get an inline play/pause tile
// (video shows a first-frame poster; no text-extraction).

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sheet, SheetHeader, Banner, Spinner, Button, Icon, LIST_TOP, SHEET_ACTIONS, SHEET_BODY, SHEET_FIELD, SHEET_LEAD, SHEET_TITLE } from "../../components";
import { ActionRow } from "./editor/sheets/ActionRow";
import { RowIconAction } from "../../components/RowIconAction";
import { catalogList, attachmentDelete, attachmentRename, attachmentSetFolders, attachmentUnusedList, attachmentCleanUnused, importFile, ATTACHMENT_ACCEPT, type CatalogEntry } from "../../lib/attachments";
import { attachmentSrc } from "../../lib/attachmentRef";
import { HAS_TAURI } from "../../lib/app-window";
import { formatBytes } from "../../lib/util";
import { usePrefs } from "../../lib/use-prefs";
import { mutateAttachmentFolders, registerAttachmentFolders } from "../../lib/prefs";
import { useHold } from "./editor/chrome/useHold";
import { normalizeFolderPath } from "../../dialect/folderPath";
import { TranscriptSheet } from "./TranscriptSheet";
import { showAttachmentLightbox } from "@myne/editor/attachments/lightbox";
import { renderPdfFirstPage } from "@myne/editor/attachments/pdf-render";
import { tappable } from "../a11y/tappable";
import {
  attachmentFolderAncestors,
  attachmentFolderPath,
  attachmentFolderTail,
  buildAttachmentFolderTree,
  canonicalAttachmentFolder,
  findAttachmentFolder,
  type AttachmentFolderNode,
} from "@myne/attachment-folder-tree";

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
  // The folder the view is OPEN IN, `""` for the root. The attachment tree is
  // navigated, not filtered (owner, 2026-12-06: attachments get their own folder
  // tree, independent of the note tree). A tap on a folder card goes in and the
  // breadcrumb walks back out; the list shows one folder at a time, which is what
  // the desktop library does and what makes a nested tree legible on a phone.
  const [folderPath, setFolderPath] = useState("");
  /** The ids held in selection mode, empty when the view is not selecting. */
  const [selection, setSelection] = useState<Set<string>>(new Set());
  /** The folder whose own action sheet is open (rename / delete). */
  const [folderMenu, setFolderMenu] = useState<AttachmentFolderNode | null>(null);
  const [folderDeleteTarget, setFolderDeleteTarget] = useState<AttachmentFolderNode | null>(null);
  /** The open folder-name prompt: creating one at the folder the view is in, or
   *  renaming one. One piece of state because it is one sheet. */
  const [folderPrompt, setFolderPrompt] = useState<
    { mode: "create" | "rename"; path: string; text: string } | null
  >(null);
  // The row a sheet is open for, one at a time: rename, move, or the delete
  // confirmation. These were INLINE row states until 2026-12-04 (a text field
  // replacing the title, a `Segmented` folder strip inside the row), which the
  // owner rejected: "inline action değil move ve rename bottom sheet olarak
  // açılsın".
  const [renameTarget, setRenameTarget] = useState<CatalogEntry | null>(null);
  const [renameText, setRenameText] = useState("");
  const [moveTargets, setMoveTargets] = useState<CatalogEntry[] | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<CatalogEntry[] | null>(null);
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

  /** File one row or the whole selection into `folder`. One command for both,
   *  because a batch that fails validation writes nothing: a move either lands
   *  for every row or for none, which is what a multi-select wants. */
  async function moveInto(folder: string) {
    const targets = moveTargets;
    setMoveTargets(null);
    setNewFolderOpen(false);
    setNewFolderText("");
    if (targets === null || targets.length === 0) return;
    const ids = targets.map((e) => e.id);
    try {
      if (HAS_TAURI) {
        await attachmentSetFolders(ids.map((id) => ({ id, folder })));
      }
      const moved = new Set(ids);
      setEntries((es) => (es ?? []).map((e) => (moved.has(e.id) ? { ...e, folder } : e)));
      setSelection(new Set());
    } catch {
      setError(t("attachments.folderMoveFailed"));
    }
  }

  /** Create a folder inside `parent` and return its canonical path, or null when
   *  the name is not a legal segment.
   *
   *  The folder is registered in the ATTACHMENT folder set, never in the note
   *  folders: the two trees are separate, so filing a PDF under `Travel/` must not
   *  add a `Travel` to the sidebar. Best effort by the classifier's own rule —
   *  the caller's own act (the move, the navigation) is what the user asked for,
   *  and a folder that fails to be remembered still holds the file. */
  async function createFolder(parent: string, rawName: string): Promise<string | null> {
    const segment = normalizeFolderPath(rawName.trim());
    if (segment === null) {
      setError(t("notes.folderManagement.illegalSegment"));
      return null;
    }
    const path = attachmentFolderPath(parent, segment.replace(/^\/+|\/+$/g, ""));
    if (HAS_TAURI) {
      await registerAttachmentFolders({ add: [path] }).catch(() => "failed");
    }
    return path;
  }

  /** The header's create-folder field: make the folder and go into it, so the
   *  next upload lands inside it without a second trip through the picker. */
  async function commitCreateFolder() {
    const draft = folderPrompt;
    setFolderPrompt(null);
    if (draft === null) return;
    const path = await createFolder(folderPath, draft.text);
    if (path === null) return;
    setFolderPath(path);
  }

  /** The move sheet's "new folder": create it at the folder being moved INTO.
   *  Named folders are what the previous version of this sheet got wrong for the
   *  attachments view — it registered a NOTE folder, which put an attachment tree
   *  entry in the notes sidebar and could not be seen here at all. */
  async function moveToNewFolder() {
    const targets = moveTargets;
    if (targets === null) return;
    const path = await createFolder(folderPath, newFolderText);
    if (path === null) return;
    setNewFolderText("");
    setNewFolderOpen(false);
    setMoveTargets(targets);
    await moveInto(path);
  }

  /** Rename a folder: every entry under it has its path rewritten in one batch,
   *  and the empty-folder set re-roots its own entry in the same act. Two halves
   *  rather than a delete plus a create, because as two acts a rename can
   *  half-apply and strand every file in it. */
  async function commitFolderRename() {
    const draft = folderPrompt;
    setFolderPrompt(null);
    if (draft === null) return;
    const target = folderNodes.find((n) => n.path === draft.path) ?? null;
    if (target === null) return;
    const segment = normalizeFolderPath(draft.text.trim());
    if (segment === null) {
      setError(t("notes.folderManagement.illegalSegment"));
      return;
    }
    const name = segment.replace(/^\/+|\/+$/g, "");
    const parent = target.path.slice(0, target.path.length - target.name.length - 1);
    const to = attachmentFolderPath(parent, name);
    if (to === target.path) return;
    const moved = (entries ?? []).flatMap((e) => {
      const tail = attachmentFolderTail(e.folder ?? "", target.path);
      return tail === null ? [] : [{ entry: e, tail }];
    });
    try {
      if (HAS_TAURI) {
        if (moved.length > 0) {
          await attachmentSetFolders(
            moved.map(({ entry, tail }) => ({
              id: entry.id,
              folder: tail === "" ? to : attachmentFolderPath(to, tail),
            })),
          );
        }
        await mutateAttachmentFolders({ renamePrefix: [{ from: target.path, to }] });
      }
      // Case-insensitive for the same reason the batch is: `travel/2024/` and
      // `Travel/` are one folder, and a display-spelling compare would leave the
      // in-memory rows on the old path after the write moved them.
      const rename = (folder: string): string => {
        const tail = attachmentFolderTail(folder, target.path);
        return tail === null ? folder : tail === "" ? to : attachmentFolderPath(to, tail);
      };
      setEntries((es) => (es ?? []).map((e) => ({ ...e, folder: rename(e.folder ?? "") })));
      // The open folder followed the rename, so the view does not jump to the root
      // under the user.
      setFolderPath((current) => rename(current));
    } catch {
      setError(t("attachments.folderMoveFailed"));
    }
  }

  /** Delete an EMPTY folder. A folder holding anything is refused rather than
   *  cascading: deleting files is a separate act with its own confirmation, and a
   *  folder row that silently erased eight attachments is the kind of thing a
   *  person only does once. */
  async function commitFolderDelete() {
    const target = folderDeleteTarget;
    setFolderDeleteTarget(null);
    if (target === null) return;
    try {
      if (HAS_TAURI) await mutateAttachmentFolders({ removePrefix: [target.path] });
      setFolderMenu(null);
      setFolderPath((current) =>
        current === target.path || current.startsWith(target.path) ? "" : current,
      );
    } catch {
      setError(t("attachments.deleteError"));
    }
  }

  // The attachment tree: every folder an entry names, plus every folder prefs
  // keeps alive while it is empty. Nothing else records folders, so this is the
  // whole truth about what exists.
  const tree = buildAttachmentFolderTree(entries ?? [], prefs.deliberate_attachment_folders ?? []);
  const here = findAttachmentFolder(tree, folderPath);
  /** The folder the view is open in, `""` at the root. A path nothing creates any
   *  more (its last file moved out) falls back to the root rather than showing a
   *  folder that is not there. */
  const openFolder = here?.path ?? "";
  const childFolders = here?.children ?? tree;
  /** The rows this folder holds: its own files, not its subtree. */
  const visibleEntries = (entries ?? []).filter(
    (e) => canonicalAttachmentFolder(e.folder ?? "").toLowerCase() === openFolder.toLowerCase(),
  );
  /** Every node in tree order. A prompt opend from a card addresses its folder by
   *  PATH, so the commit looks it up here rather than holding the node in state. */
  const folderNodes = (() => {
    const out: AttachmentFolderNode[] = [];
    const walk = (nodes: readonly AttachmentFolderNode[]) => {
      for (const node of nodes) {
        out.push(node);
        walk(node.children);
      }
    };
    walk(tree);
    return out;
  })();
  /** What the move sheet offers: full paths, because a leaf name alone is
   *  ambiguous once two folders share one. */
  const folders = folderNodes.map((n) => n.path);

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
  const uploadBtn = (kind: "link" | "icon") =>
    cleanup ? null : (
      <button
        onClick={() => fileRef.current?.click()}
        disabled={uploading}
        aria-label={t("attachments.coverPicker.upload")}
        data-testid="files.upload"
        style={
          kind === "icon"
            ? { ...ghostBtnStyle, width: 40, padding: 0, display: "flex", alignItems: "center", justifyContent: "center", opacity: uploading ? 0.5 : 1 }
            : { ...actionLink, opacity: uploading ? 0.5 : 1 }
        }
      >
        {kind === "icon" && (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }} aria-hidden>
            <path d="M12 16V4M7 9l5-5 5 5M5 20h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        {kind === "link" ? (uploading ? t("sync.join.submitting") : t("attachments.coverPicker.upload")) : null}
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

  // Where the view is, as a breadcrumb that walks back out. It replaces the
  // folder-scope dropdown: the dropdown FILTERED a flat list, which meant a folder
  // and the file inside it were both on screen at once and the tree's shape was
  // invisible. A folder is now a place you go into, and the crumb is the way back
  // (desktop's attachments library shows the same trail).
  const crumb = !cleanup && openFolder !== "" && (
    <div
      data-testid="files.breadcrumb"
      style={{ flex: "none", paddingTop: "var(--space-2)", display: "flex", alignItems: "center", minWidth: 0 }}
    >
      {/* Raw buttons, like the desktop crumb: a trail is inline text, and `<Button>`
          is the sheet's big action shape. The folder card below the breadcrumb is a
          raw button for the same reason (it carries the name and count itself).
          Recorded in `scripts/primitive-adoption.json` by `--record`. */}
      <button
        data-testid="files.breadcrumb-back"
        aria-label={t("common.back")}
        onClick={() => {
          const chain = attachmentFolderAncestors(openFolder);
          setFolderPath(chain.length > 1 ? chain[chain.length - 2]! : "");
          setSelection(new Set());
        }}
        style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, border: "none", background: "transparent", color: "var(--fg-2)", cursor: "pointer", flexShrink: 0, padding: 0 }}
      >
        <Icon name="chevron-left" size={20} />
      </button>
      {attachmentFolderAncestors(openFolder).map((path, i, chain) => {
        const last = i === chain.length - 1;
        return (
          <span key={path} style={{ display: "flex", alignItems: "center", minWidth: 0 }}>
            <button
              data-testid={`files.breadcrumb.${path}`}
              onClick={() => { setFolderPath(path); setSelection(new Set()); }}
              aria-current={last ? "location" : undefined}
              style={{
                border: "none",
                background: "transparent",
                padding: "0 4px",
                fontFamily: "var(--font-sans)",
                fontSize: "var(--m-text-secondary)",
                fontWeight: last ? "var(--weight-semibold)" : "var(--weight-regular)",
                color: last ? "var(--fg-1)" : "var(--fg-3)",
                cursor: "pointer",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: 140,
              }}
            >
              {path.replace(/\/$/, "").split("/").pop()}
            </button>
            {!last && <Icon name="chevron-right" size={14} color="var(--fg-3)" />}
          </span>
        );
      })}
    </div>
  );

  // Folder cards, above the files: the folders inside wherever the view is open.
  // A grid card rather than a row, because a folder is a destination and not a
  // file: it holds nothing of its own here and its count is the subtree's. A tap
  // goes in, a hold opens its own sheet (rename / delete), so the two acts a
  // folder has are the two gestures the list already uses.
  const folderCard = (node: AttachmentFolderNode) => (
    <FolderCard
      key={node.path}
      node={node}
      onOpen={() => { setFolderPath(node.path); setSelection(new Set()); }}
      onHold={() => setFolderMenu(node)}
      countLabel={t("attachments.folderCount", { count: node.totalCount })}
    />
  );

  const listInner = (
    <>
        {crumb}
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
        ) : (
          <>
            {childFolders.length > 0 && (
              <div
                data-testid="files.folders"
                // `paddingBottom` is the space before the first file row's hairline:
                // without it the last card sits ON the rule.
                style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "var(--space-2)", paddingTop: "var(--space-2)", paddingBottom: "var(--space-3)" }}
              >
                {childFolders.map(folderCard)}
              </div>
            )}
            {visibleEntries.length === 0 && childFolders.length === 0 && (
              // No wash and no stretch: the message holds the middle of the pane
              // the list will occupy (owner, 2026-11-27 round 4), rather than
              // sitting as a caption under the header.
              <div style={{ // `height: 100%` (not `minHeight`) because the scroll container around it is a
              // block box with a definite height: a percentage resolves there and the
              // message truly holds the middle of the pane.
              height: "100%", display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center", padding: "30px 20px", color: "var(--fg-3)", fontSize: 14, lineHeight: 1.55 }}>
                {openFolder === "" ? t("attachments.emptyState") : t("attachments.folderEmpty")}
              </div>
            )}
            {visibleEntries.map((e) => (
              <FileRow
                key={e.id}
                entry={e}
                selecting={selection.size > 0}
                selected={selection.has(e.id)}
                onToggle={() =>
                  setSelection((current) => {
                    const next = new Set(current);
                    if (next.has(e.id)) next.delete(e.id);
                    else next.add(e.id);
                    return next;
                  })
                }
                onActivate={
                  isAudio(e.content_type)
                    ? () => setTranscriptFor(e)
                    : previewKind(e.content_type)
                      ? () => openPreview(e)
                      : undefined
                }
                actions={!selection.size ? (
                  <>
                    {onInsert && (
                      <RowIconAction icon="file-plus" label={t("attachments.insert")} onClick={() => onInsert(e.id, e.filename)} />
                    )}
                    {/* Icons, not words (owner, 2026-12-04: "move rename delete
                        yazı olarak değil ikon olarak olsun"), and each opens its
                        own bottom sheet instead of editing the row in place. A
                        move or a delete of SEVERAL rows is the selection bar's. */}
                    <RowIconAction icon="folder" label={t("attachments.move")} onClick={() => setMoveTargets([e])} testId={`files.row-move.${e.id}`} />
                    <RowIconAction icon="edit" label={t("common.rename")} onClick={() => openRename(e)} testId={`files.row-rename.${e.id}`} />
                    <RowIconAction icon="trash" label={t("attachments.deleteDialog.delete")} onClick={() => setDeleteTargets([e])} danger testId={`files.row-delete.${e.id}`} />
                  </>
                ) : null}
              />
            ))}
          </>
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
  // The move sheet serves one row and the whole selection: one act, one sheet.
  const moveTitle =
    moveTargets !== null && moveTargets.length > 1
      ? t("attachments.moveCount", { count: moveTargets.length })
      : (moveTargets?.[0]?.filename ?? "");
  const moveCurrentFolder =
    moveTargets !== null && moveTargets.length === 1 ? canonicalAttachmentFolder(moveTargets[0]!.folder ?? "") : null;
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
                style={SHEET_FIELD}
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

      {moveTargets !== null && (
        <Sheet onClose={() => { setMoveTargets(null); setNewFolderOpen(false); setNewFolderText(""); }}>
          {() => (
            <>
              <div style={SHEET_TITLE}>{t("attachments.move")}</div>
              <div style={{ ...SHEET_BODY, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{moveTitle}</div>
              <div
                data-testid="files.move-folders"
                style={{ marginTop: 14, maxHeight: "44vh", overflowY: "auto", border: "1px solid var(--line-1)", borderRadius: "var(--radius-3)" }}
              >
                <FolderChoice
                  label={t("attachments.folderRoot")}
                  active={moveCurrentFolder === ""}
                  onClick={() => void moveInto("")}
                  testId="files.move-root"
                />
                {folders.map((f) => (
                  <FolderChoice
                    key={f}
                    label={f.replace(/\/$/, "")}
                    active={moveCurrentFolder !== null && moveCurrentFolder.toLowerCase() === f.toLowerCase()}
                    onClick={() => void moveInto(f)}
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
                    style={{ ...SHEET_FIELD, marginTop: 0 }}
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
                  style={{ marginTop: "var(--space-3)", display: "flex", alignItems: "center", gap: 10, width: "100%", height: 48, border: "none", background: "transparent", color: "var(--accent)", fontFamily: "var(--font-sans)", fontSize: "var(--m-text-secondary)", fontWeight: "var(--weight-semibold)", cursor: "pointer", padding: "0 4px" }}
                >
                  <Icon name="folder-plus" size={18} />
                  {t("common.newfolder")}
                </button>
              )}
            </>
          )}
        </Sheet>
      )}

      {deleteTargets !== null && (
        <Sheet onClose={() => setDeleteTargets(null)}>
          {(close) => (
            <>
              <div style={SHEET_TITLE}>{t("attachments.deleteDialog.title")}</div>
              <div data-testid="files.delete-body" style={SHEET_LEAD}>
                {deleteTargets.length === 1
                  ? deleteTargets[0]!.filename
                  : t("attachments.deleteCount", { count: deleteTargets.length })}
              </div>
              <div style={SHEET_BODY}>{t("attachments.deleteDialog.confirmPrompt")}</div>
              <div style={SHEET_ACTIONS}>
                <Button
                  variant="danger"
                  data-testid="files.delete-confirm"
                  onClick={() => {
                    const ids = deleteTargets.map((e) => e.id);
                    setDeleteTargets(null);
                    setSelection(new Set());
                    for (const id of ids) void remove(id);
                  }}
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

      {/* A folder's own two acts, behind the hold. Delete is offered only for an
          empty folder: a folder holding anything is refused here rather than
          cascading, because deleting eight attachments is a separate act with its
          own confirmation. */}
      {folderMenu !== null && (
        <Sheet onClose={() => setFolderMenu(null)} padded>
          <SheetHeader
            title={folderMenu.path.replace(/\/$/, "")}
            actionLabel={t("common.done")}
            onAction={() => setFolderMenu(null)}
          />
          <ActionRow
            icon="edit"
            label={t("common.rename")}
            testId="files.folder-rename"
            onClick={() => {
              setFolderPrompt({ mode: "rename", path: folderMenu.path, text: folderMenu.name });
              setFolderMenu(null);
            }}
          />
          <ActionRow
            icon="trash"
            label={
              folderMenu.totalCount === 0 && folderMenu.children.length === 0
                ? t("attachments.folderDelete")
                : t("attachments.folderDeleteNotEmpty")
            }
            disabled={folderMenu.totalCount > 0 || folderMenu.children.length > 0}
            testId="files.folder-delete"
            onClick={() => {
              setFolderDeleteTarget(folderMenu);
              setFolderMenu(null);
            }}
          />
        </Sheet>
      )}

      {/* Creating and renaming a folder are ONE sheet: the same title row, one text
          field, the same pair of actions, and the only differences are the words and
          which handler runs. Two hand-written copies is how the phone ended up with
          three sizes of the same prompt. */}
      {folderPrompt !== null && (
        <FolderPromptSheet
          prompt={folderPrompt}
          text={folderPrompt.text}
          onChange={(next: string) => setFolderPrompt({ ...folderPrompt, text: next })}
          onConfirm={() =>
            folderPrompt.mode === "create" ? void commitCreateFolder() : void commitFolderRename()
          }
          onCancel={() => setFolderPrompt(null)}
        />
      )}

      {folderDeleteTarget !== null && (
        <Sheet onClose={() => setFolderDeleteTarget(null)}>
          {(close) => (
            <>
              <div style={SHEET_TITLE}>{t("attachments.folderDelete")}</div>
              <div data-testid="files.folder-delete-body" style={SHEET_LEAD}>
                {folderDeleteTarget.path.replace(/\/$/, "")}
              </div>
              <div style={SHEET_BODY}>{t("attachments.folderDeletePrompt")}</div>
              <div style={SHEET_ACTIONS}>
                <Button variant="danger" data-testid="files.folder-delete-confirm" onClick={() => void commitFolderDelete()}>
                  {t("attachments.deleteDialog.delete")}
                </Button>
                <Button variant="secondary" onClick={close}>
                  {t("common.cancel")}
                </Button>
              </div>
            </>
          )}
        </Sheet>
      )}

    </>
  );

  // What selection mode adds to the bottom of the pane, in the Files page and the
  // in-editor sheet alike. It replaces the row's own icon actions while it is up,
  // so the same two acts (move, delete) are reachable for one row and for eight.
  const selectionBar =
    selection.size === 0 || cleanup !== null ? null : (
      <div
        data-testid="files.selection-bar"
        style={{ flex: "none", display: "flex", alignItems: "center", gap: "var(--space-2)", padding: "var(--space-3) 20px", borderTop: "1px solid var(--line-1)", background: "var(--bg-1)" }}
      >
        <span style={{ flex: 1, minWidth: 0, fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
          {t("attachments.selectedCount", { count: selection.size })}
        </span>
        <Button
          variant="secondary"
          full={false}
          data-testid="files.selection-move"
          onClick={() => setMoveTargets((entries ?? []).filter((e) => selection.has(e.id)))}
        >
          {t("attachments.move")}
        </Button>
        <Button
          variant="secondary"
          full={false}
          data-testid="files.selection-delete"
          onClick={() => setDeleteTargets((entries ?? []).filter((e) => selection.has(e.id)))}
        >
          {t("attachments.deleteDialog.delete")}
        </Button>
        <RowIconAction icon="x" label={t("common.cancel")} onClick={() => setSelection(new Set())} testId="files.selection-clear" />
      </div>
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
              {/* Icon-only, the two things a files list is FOR: a folder is
                  created at the folder the view is open in, and an upload lands
                  there too. Clean unused keeps its words because it is a
                  maintenance act, not a daily one. */}
              {!cleanup && (
                <button
                  data-testid="files.create-folder"
                  aria-label={t("common.newfolder")}
                  onClick={() => setFolderPrompt({ mode: "create", path: folderPath, text: "" })}
                  disabled={!HAS_TAURI}
                  style={{ ...ghostBtnStyle, width: 40, padding: 0, display: "flex", alignItems: "center", justifyContent: "center", opacity: HAS_TAURI ? 1 : 0.5 }}
                >
                  <Icon name="folder-plus" size={18} />
                </button>
              )}
              {uploadBtn("icon")}
            </div>
          </div>
          {banner}
          {cleanupPanel}
        </div>
        <div style={{ overflowY: "auto", flex: 1, minHeight: 0, padding: "12px 20px 0" }}>{listInner}</div>
        {selectionBar}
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
/**
 * One file row. It is a component rather than an inline map entry because the
 * hold gesture is a hook: holding a row is how selection starts (the note list's
 * gesture, `useHold`, rather than a separate "select" mode button, which would be
 * a control nobody taps before tapping a row), and a tap inside selection mode
 * toggles instead of opening.
 */
function FileRow({
  entry,
  selecting,
  selected,
  onToggle,
  onActivate,
  actions,
}: {
  entry: CatalogEntry;
  selecting: boolean;
  selected: boolean;
  onToggle: () => void;
  onActivate?: (() => void) | undefined;
  actions: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { handlers, consumeHeldClick } = useHold(onToggle);
  const activate = selecting ? onToggle : onActivate;
  return (
    <div
      data-testid="files.row"
      data-attachment-id={entry.id}
      data-selected={selected ? "true" : undefined}
      style={{ borderTop: "1px solid var(--line-1)", background: selected ? "var(--bg-2)" : "transparent" }}
      {...handlers}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 4px" }}>
        <div
          // Conditionally a control (myne#728, task 16), and only when the
          // lightbox can actually show the file: audio and video carry their own
          // transport inside the tile, and a generic file has no preview at all,
          // so none of them may announce itself as one. Labelled, because the
          // tile's contents are an image with an empty alt or a glyph, so there
          // is no text to take a name from.
          {...(tappable({
            onActivate: previewKind(entry.content_type) === null ? undefined : () => openPreview(entry),
            label: t("attachments.library.previewNamed", { name: entry.filename }),
          }) ?? {})}
          style={{ width: 44, height: 44, borderRadius: 8, background: "var(--bg-2)", flexShrink: 0, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", cursor: previewKind(entry.content_type) ? "pointer" : "default" }}
        >
          {isImage(entry.content_type) ? (
            <img src={attachmentSrc(entry.id)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          ) : isAudio(entry.content_type) ? (
            <AudioTile id={entry.id} filename={entry.filename} />
          ) : isVideo(entry.content_type) ? (
            <VideoTile id={entry.id} filename={entry.filename} />
          ) : isPdf(entry.content_type) ? (
            <PdfThumbnail id={entry.id} size={44} glyphSize={20} />
          ) : (
            <FileGlyph size={20} />
          )}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            {...(tappable({
              onActivate: activate,
            }) ?? {})}
            onClickCapture={(event) => {
              // The click that ends a hold is swallowed, so entering selection
              // mode does not immediately toggle the row back out of it.
              if (consumeHeldClick()) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            data-testid="files.row-open"
            style={{ cursor: activate ? "pointer" : "default" }}
          >
            <div style={{ fontSize: "var(--m-text-secondary)", color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.filename}</div>
            <div style={{ fontSize: 12, color: "var(--fg-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {formatBytes(entry.size)}
            </div>
          </div>
        </div>
        <div data-testid={`files.row-actions.${entry.id}`} style={{ display: "flex", gap: 0, flexShrink: 0 }}>
          {selecting ? (
            <span
              aria-hidden
              style={{
                width: 28,
                height: 28,
                borderRadius: 999,
                border: "1px solid " + (selected ? "var(--accent)" : "var(--line-2)"),
                background: selected ? "var(--accent)" : "transparent",
                color: "#fff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {selected && <Icon name="check" size={16} color="#fff" />}
            </span>
          ) : (
            actions
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One folder in the grid. A card, not a row: a folder is a destination and holds
 * nothing of its own here, so its count is the subtree's and its second line says
 * so. A hold opens the folder's own sheet, the same gesture a file row uses to
 * enter selection, because the two things a folder has are both there.
 */
function FolderCard({
  node,
  onOpen,
  onHold,
  countLabel,
}: {
  node: AttachmentFolderNode;
  onOpen: () => void;
  onHold: () => void;
  countLabel: string;
}) {
  const { handlers, consumeHeldClick } = useHold(onHold);
  return (
    <button
      data-testid={`files.folder.${node.path}`}
      {...handlers}
      onClickCapture={(event) => {
        if (consumeHeldClick()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClick={onOpen}
      style={{ textAlign: "start", border: "1px solid var(--line-1)", borderRadius: "var(--radius-3)", background: "var(--bg-1)", padding: "var(--space-3)", display: "flex", alignItems: "center", gap: "var(--space-2)", cursor: "pointer", fontFamily: "var(--font-sans)", minWidth: 0 }}
    >
        <Icon name="folder" size={20} color="var(--accent)" />
        <span style={{ minWidth: 0, display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: "var(--m-text-secondary)", color: "var(--fg-1)", fontWeight: "var(--weight-semibold)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.name}</span>
          <span style={{ fontSize: 12, color: "var(--fg-3)" }}>{countLabel}</span>
        </span>
    </button>
  );
}

/**
 * The one folder-name sheet: creating a folder and renaming one are the same
 * prompt with different words, so they are one component. Three hand-written
 * copies of this shape is how the phone grew three sizes of the same field.
 */
function FolderPromptSheet({
  prompt,
  text,
  onChange,
  onConfirm,
  onCancel,
}: {
  prompt: { mode: "create" | "rename" };
  text: string;
  onChange: (next: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const title = prompt.mode === "create" ? t("common.newfolder") : t("attachments.folderRename");
  return (
    <Sheet onClose={onCancel}>
      {() => (
        <>
          <div style={SHEET_TITLE}>{title}</div>
          <input
            data-testid={prompt.mode === "create" ? "files.create-folder-input" : "files.folder-rename-input"}
            aria-label={title}
            value={text}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onConfirm();
            }}
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            style={SHEET_FIELD}
          />
          <div style={{ ...SHEET_ACTIONS, flexDirection: "row" }}>
            <Button
              variant="primary"
              data-testid={prompt.mode === "create" ? "files.create-folder-save" : "files.folder-rename-save"}
              onClick={onConfirm}
            >
              {title}
            </Button>
            <Button variant="secondary" onClick={onCancel}>
              {t("common.cancel")}
            </Button>
          </div>
        </>
      )}
    </Sheet>
  );
}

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
        fontSize: "var(--m-text-secondary)",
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
