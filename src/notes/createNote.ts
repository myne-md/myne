// IPC primitive + action helper for note creation.
//
// `noteCreate(plaintext)` is the thin wrapper over the `note_create`
// Tauri command (backend mints a UUIDv7, encrypts the plaintext, atomic-
// writes the `.myn` blob). `createNote()` is the canonical "+ New Note"
// action helper.
//
// # A new note carries its `title:` from create (myne-md/myne#653)
//
// It used to send EMPTY plaintext for a root note, deferring frontmatter to the
// autosave path, while a note created inside a FOLDER got create-time
// frontmatter via `buildInitialPlaintext`. Two paths, two answers, and the root
// one produced a note with nowhere to put its name: no frontmatter block, so no
// `title:` line to type into, on a client where the title is frontmatter-only
// (`decisions.md` 2026-05-28, no first-`# H1` fallback). Combined with the
// sidebar taking focus on create, a freshly made note could not be titled at
// all: not in the note, because there was no field, and not in the sidebar,
// because that input vanishes when it loses focus.
//
// So both paths now go through one serializer and both carry `title: ""`.
//
// **The title is patched here rather than inside `buildInitialPlaintext`**, and
// the layering is deliberate. That function is a `dialect/` primitive whose
// `buildInitialPlaintext(null) === ""` identity is load-bearing: `surgery.ts`'s
// state-D folder delete collapses an emptied block wholesale so the result is
// byte-identical to an FM-less root note, and cites that equality as the reason.
// Widening the primitive would break the symmetry for every caller to fix a
// question only the "+ New Note" ACTION asks. `patchTitleField` on top answers
// it at the right layer and reuses the one title writer for both shapes: state A
// when the base is empty, state B when a `folder:` block is already there.
//
// Plaintext lifetime is best-effort on the JS side — V8 strings are
// immutable and not zeroizable; the load-bearing zeroize is Rust-side
// via `Zeroizing<String>` (`src-tauri/AGENTS.md` "Plaintext IPC across
// the WebView boundary").

import { invoke } from "../platform/core";
import { buildInitialPlaintext, patchTitleField } from "../dialect";
import { normalizeFolderPath } from "../dialect/folderPath";
import { mutateDeliberateFolders } from "../lib/prefs";
import { reindexNoteFromBody } from "./vaultIndices";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface NoteCreateOptions {
  /** Wait for this note's vault-indices apply instead of firing it.
   *
   *  Off by default: see the fire-and-forget note at the call. On, a caller still
   *  owns the verification, because the apply swallows its own failure; the one
   *  caller today is `createTemplate`, through `awaitVaultIndexRecord`. */
  readonly awaitIndex?: boolean;
}

/**
 * Encrypt + atomically write a new `.myn` note, and register the folder it lands
 * in. Returns the canonical lowercase-hyphenated 36-char `NoteId`.
 *
 * Rejects with a `NoteCreateError` (see `src/types/note-create-error.ts`).
 *
 * **`folder` is required, and that is the fix rather than the signature**
 * (myne-md/myne#613). At-fill first landed at the four surfaces somebody thought
 * of, and the daily note, a note from a template, a folder note, a duplicate, a
 * drawing and every template instantiation registered nothing, while decision
 * 0541 claimed the rule for all of them. The unlock back-fill does not close it
 * either: it walks LIVE notes, so a daily folder emptied by trashing every daily
 * note stayed gone. A defaulted argument would have left the next create path
 * silently unregistered too; a required one makes the compiler name every
 * caller, which is `AGENTS.md`'s own "a default is the arm that never fires".
 *
 * Pass `null` for the vault root, and for a BULK caller that issues its own
 * single registration afterwards. Each prefs write re-encrypts the whole blob,
 * so a hundred notes must not cost a hundred writes; the importer and the
 * example-vault seeder pass `null` and say so at the call.
 *
 * The registration is fire-and-forget and ADD-only: it can never claim a
 * removal, so the worst a failure costs is that the folder is not remembered
 * yet, and never the note.
 */
export async function noteCreate(
  plaintext: string,
  folder: string | null,
  options: NoteCreateOptions = {},
): Promise<string> {
  const id = await invoke<string>("plugin:notes|note_create", { plaintext });
  // **Registered in the index HERE, because this is the one line every create
  // path crosses** (myne-md/myne#1037). `note_create` upserts the SEARCH index
  // and nothing else, so a note nobody opens had no property row until some
  // later reconcile, and the note that is never opened is exactly what the
  // calendar writes into: a cell click produced a note the grid could not see,
  // and it stayed invisible until the app was restarted. The three call sites
  // that did remember (`sidebarState`'s new note and its duplicate) were doing
  // this by hand, which is how the calendar's path came to miss it.
  //
  // The body is already in hand, so this takes the decrypt-free half of the
  // pair; the apply bumps the index nonce, which is what re-queries the readers
  // that were mounted while the note appeared.
  //
  // **Fire-and-forget by default, awaited on request** (ag10). The next autosave
  // heals a swallowed apply for an ordinary note, so waiting here would put an
  // index round trip on every create for no gain. A TEMPLATE note is never
  // edited again, so its one apply is all it gets, and `createTemplate` asks for
  // the await and then verifies the record (`vaultIndexReadiness.ts`). The
  // default is unchanged on purpose: this is one caller's need, not a new
  // contract for all of them.
  const reindex = reindexNoteFromBody(id, plaintext);
  if (options.awaitIndex === true) {
    await reindex;
  } else {
    void reindex;
  }
  const norm = normalizeFolderPath(folder);
  if (norm !== null) {
    void mutateDeliberateFolders({ add: [norm] }).catch(() => {});
  }
  return id;
}

/**
 * The plaintext a brand-new note is created with: a frontmatter block carrying
 * an empty `title:`, plus `folder:` when it is being created inside one.
 *
 * Exported so `tests/notes/createNotePlaintext.test.ts` can assert the bytes
 * without an IPC round trip, the shape is the whole point of myne#653, and a
 * test that could only observe it through `invoke` would be asserting the mock.
 */
export function initialNotePlaintext(
  folder: string | null,
  /**
   * The note's starting title, when the caller already has the words.
   *
   * The home surface's quick-capture field is that caller: a person types a line
   * and presses Enter, and a note titled with that line is what they expect to
   * exist. Defaulted so every other caller keeps the empty-title byte contract
   * down to the byte (`tests/notes/createNotePlaintext.test.ts`).
   */
  title: string = "",
): string {
  // `buildInitialPlaintext` supplies the `folder:` half (empty string at root,
  // per the state-D symmetry the header explains); the title patch supplies the
  // rest through the same writer every other `title:` write uses.
  const base = buildInitialPlaintext(normalizeFolderPath(folder));
  return utf8Decoder.decode(patchTitleField(utf8Encoder.encode(base), title));
}

/**
 * "+ New Note" action helper. Returns the new `NoteId` so the caller can select
 * the new row in the sidebar.
 *
 * `folder` is the a2 create-timing path (grill 2026-05-29 Q7): a note created
 * inside a folder gets its `folder:` frontmatter written **at create**, so it
 * appears in the right place before the first edit. Since myne#653 a root note
 * carries create-time frontmatter too, see the header for why the two paths
 * converged and why the title is patched at this layer. The Rust `note_create`
 * stays dialect-blind: it receives this as opaque plaintext.
 */
export async function createNote(
  folder: string | null = null,
  title: string = "",
): Promise<string> {
  // No local normalize: `initialNotePlaintext` normalizes for the frontmatter
  // and `noteCreate` normalizes for the prefs registration, so a third pass here
  // was the same function run three times on one value.
  return await noteCreate(initialNotePlaintext(folder, title), folder);
}
